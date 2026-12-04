/**
 * A REAL MCP SDK OAuth client (`Client` + `StreamableHTTPClientTransport` with
 * an `authProvider`, SDK 1.32) against the per-app address, end to end on one
 * Express app holding the gateway's own OAuth router (RFC 9728 and RFC 8414
 * discovery, registration, authorize, consent decision, token) and its own
 * public MCP router, over a real socket and a real Postgres.
 *
 * What it proves:
 *  - discovery from a per-app URL passes the SDK's `selectResourceURL`
 *    (the advertised resource must be a prefix of the URL connected to);
 *  - the authorization runs on the gateway's own authorization server, with a
 *    signed-in user approving the consent screen as the browser does;
 *  - the token obtained through the APP URL connects to the ENDPOINT URL, and
 *    a token obtained through the ENDPOINT URL connects to the APP URL: the
 *    authorization boundary is the endpoint.
 *
 * Only the MCP server pool is replaced: no backend runs here, so the session
 * is a bare SDK `Server` that answers `initialize`.
 *
 * GATING: opt-in via TEST_DATABASE_URL (this suite writes and deletes rows).
 */

import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import express from "express";
import { Client as PgClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { INTEGRATION_DB_LOCK_KEY } from "../../db/repositories/integration-db-lock";
import { openSignupForFixtures } from "../../db/repositories/integration-open-signup";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = describe.skipIf(!TEST_DATABASE_URL);

const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
vi.mock("@/utils/logger", () => ({ default: quiet }));

const getServer = vi.fn();
vi.mock("../../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    getServer,
    getServerInstance: vi.fn(),
    cleanupSession: vi.fn().mockResolvedValue(undefined),
    getMcpServerPoolStatus: vi.fn().mockReturnValue({ idle: 0, active: 0 }),
    getPoolStatus: vi.fn().mockReturnValue({ idle: 0, active: 0 }),
  },
}));

const RUN = `aoauth${Date.now().toString(36)}`;
const EMAIL = `itest-${RUN}@example.test`;
const PASSWORD = `itest-throwaway-password-${RUN}`;
const REDIRECT = "http://localhost:53682/callback";
const ENDPOINT = `${RUN}-ep`;
const SERVER_NAME = `${RUN}-desk`;
const ALIAS = "desk";

let httpServer: HttpServer;
let base = "";
let sessionCookie = "";
let suiteLock: PgClient;
let db: typeof import("../../db/index").db;
let schema: typeof import("../../db/schema");
let eq: typeof import("drizzle-orm").eq;
let oauthRepository: typeof import("../../db/repositories").oauthRepository;
const ids = { ns: "", server: "", ep: "" };
const createdClients = new Set<string>();

const cookiesOf = (res: Response) =>
  (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]);

/**
 * An in-memory OAuth client provider whose `redirectToAuthorization` does
 * what a person does in the browser: follow the authorize URL with the
 * signed-in user's cookie, approve on the consent screen, and keep the code
 * the redirect carries. The self-registration it makes is approved the way
 * an administrator approves one (dcr-approval covers the wait itself).
 */
class BrowserlessProvider implements OAuthClientProvider {
  clientInfo?: OAuthClientInformationMixed;
  savedTokens?: OAuthTokens;
  verifier = "";
  code = "";
  /** The `resource` parameter the SDK put on the authorize request. */
  requestedResource: string | null = null;

  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `itest ${RUN}`,
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.clientInfo;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) {
    this.clientInfo = info;
    createdClients.add(info.client_id);
    await oauthRepository.approvePendingDcrClient(
      info.client_id,
      [REDIRECT],
      "itest-admin",
    );
  }
  tokens() {
    return this.savedTokens;
  }
  saveTokens(tokens: OAuthTokens) {
    this.savedTokens = tokens;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
  async redirectToAuthorization(authorizationUrl: URL) {
    this.requestedResource = authorizationUrl.searchParams.get("resource");
    const authorize = await fetch(authorizationUrl, {
      redirect: "manual",
      headers: { cookie: sessionCookie },
    });
    expect(authorize.status).toBe(302);
    const areq = new URL(
      authorize.headers.get("location") as string,
    ).searchParams.get("areq") as string;
    const decision = await fetch(`${base}/oauth/authorize/decision`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: [sessionCookie, ...cookiesOf(authorize)].join("; "),
      },
      body: new URLSearchParams({ areq, decision: "approve" }).toString(),
    });
    // A loopback redirect shows the code on a page (the headless login);
    // anything else redirects with it.
    if (decision.status === 302) {
      this.code = new URL(
        decision.headers.get("location") as string,
      ).searchParams.get("code") as string;
    } else {
      const html = await decision.text();
      this.code =
        /<code>(mcp_code_[A-Za-z0-9_-]+)<\/code>/.exec(html)?.[1] ?? "";
    }
    expect(this.code).toMatch(/^mcp_code_/);
  }
}

/** Connect a real SDK client; returns it, or the error it ended with. */
async function connect(url: string, provider: BrowserlessProvider) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: provider,
  });
  const client = new McpClient({ name: "itest", version: "0.0.0" });
  try {
    await client.connect(transport);
    return { client, transport };
  } catch (error) {
    await transport.close().catch(() => undefined);
    return { error: error as Error, transport };
  }
}

/** The full OAuth dance a real client does on its first connect. */
async function authorizeThrough(url: string) {
  const provider = new BrowserlessProvider();
  const first = await connect(url, provider);
  if (first.client) {
    throw new Error("connected without authorizing; the endpoint is not OAuth");
  }
  if (!(first.error instanceof UnauthorizedError)) {
    throw first.error;
  }
  await first.transport.finishAuth(provider.code);
  const second = await connect(url, provider);
  if (second.error) throw second.error;
  await second.client.close();
  return provider;
}

/** A client that presents an existing token and never re-authorizes. */
function holding(tokens: OAuthTokens): BrowserlessProvider {
  const provider = new BrowserlessProvider();
  provider.savedTokens = tokens;
  provider.redirectToAuthorization = async () => {
    throw new Error("re-authorization was attempted; the token was refused");
  };
  return provider;
}

const endpointUrl = () => `${base}/metamcp/${ENDPOINT}/mcp`;
const appUrl = (app: string) => `${base}/metamcp/${ENDPOINT}/app/${app}/mcp`;

describeIfDb("a real SDK OAuth client on the per-app address", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.BETTER_AUTH_SECRET = `itest-throwaway-secret-${RUN}`;
    suiteLock = new PgClient({ connectionString: TEST_DATABASE_URL });
    await suiteLock.connect();
    await suiteLock.query(
      `SELECT pg_advisory_lock(${INTEGRATION_DB_LOCK_KEY})`,
    );

    // The listener's port is APP_URL, so it is bound before anything that
    // reads APP_URL is imported.
    const app = express();
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    process.env.APP_URL = base;

    ({ db } = await import("../../db/index"));
    await openSignupForFixtures(db);
    schema = await import("../../db/schema");
    ({ eq } = await import("drizzle-orm"));
    ({ oauthRepository } = await import("../../db/repositories"));
    const { auth } = await import("../../auth");
    const { default: oauthRouter } = await import("../oauth");
    const { default: streamableHttpRouter } = await import("./streamable-http");
    app.use(oauthRouter);
    app.use("/metamcp", streamableHttpRouter);

    getServer.mockImplementation(async () => ({
      server: new Server(
        { name: "app-route-oauth-gateway", version: "0.0.0" },
        { capabilities: { tools: {} } },
      ),
      cleanup: vi.fn().mockResolvedValue(undefined),
      handlerContext: {},
    }));

    await db
      .delete(schema.usersTable)
      .where(eq(schema.usersTable.email, EMAIL));
    const signup = await auth.handler(
      new Request(`${base}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD, name: RUN }),
      }),
    );
    expect(signup.status).toBe(200);
    sessionCookie = cookiesOf(signup).join("; ");

    const [ns] = await db
      .insert(schema.namespacesTable)
      .values({ name: `${RUN}-ns` })
      .returning();
    ids.ns = ns.uuid;
    const [server] = await db
      .insert(schema.mcpServersTable)
      .values({ name: SERVER_NAME, type: "STDIO", command: "true" })
      .returning();
    ids.server = server.uuid;
    await db.insert(schema.namespaceServerMappingsTable).values({
      namespace_uuid: ids.ns,
      mcp_server_uuid: ids.server,
      status: "ACTIVE",
      app_alias: ALIAS,
    });
    const [ep] = await db
      .insert(schema.endpointsTable)
      .values({
        name: ENDPOINT,
        namespace_uuid: ids.ns,
        enable_api_key_auth: false,
        enable_oauth: true,
      })
      .returning();
    ids.ep = ep.uuid;
  }, 120_000);

  afterAll(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    if (db) {
      await db
        .delete(schema.mcpSessionsTable)
        .where(eq(schema.mcpSessionsTable.endpoint_name, ENDPOINT));
      await db
        .delete(schema.endpointsTable)
        .where(eq(schema.endpointsTable.uuid, ids.ep));
      await db
        .delete(schema.namespacesTable)
        .where(eq(schema.namespacesTable.uuid, ids.ns));
      await db
        .delete(schema.mcpServersTable)
        .where(eq(schema.mcpServersTable.uuid, ids.server));
      for (const id of createdClients) {
        await db
          .delete(schema.oauthClientsTable)
          .where(eq(schema.oauthClientsTable.client_id, id));
      }
      await db
        .delete(schema.usersTable)
        .where(eq(schema.usersTable.email, EMAIL));
      const { pool } = await import("../../db/index");
      await pool.end();
    }
    await suiteLock?.query(
      `SELECT pg_advisory_unlock(${INTEGRATION_DB_LOCK_KEY})`,
    );
    await suiteLock?.end();
  });

  it("discovers, authorizes and connects through the app URL, and that token works on the endpoint URL", async () => {
    const provider = await authorizeThrough(appUrl(ALIAS));
    // The SDK accepted the advertised resource and asked for the app URL.
    expect(provider.requestedResource).toBe(appUrl(ALIAS));
    expect(provider.savedTokens?.access_token).toMatch(/^mcp_token_/);

    const tokens = provider.savedTokens as OAuthTokens;
    const onEndpoint = await connect(endpointUrl(), holding(tokens));
    expect(onEndpoint.error).toBeUndefined();
    await onEndpoint.client?.close();

    // The same token reaches the app by its server name as well.
    const byName = await connect(appUrl(SERVER_NAME), holding(tokens));
    expect(byName.error).toBeUndefined();
    await byName.client?.close();
  }, 120_000);

  it("a token authorized through the endpoint URL works on the app URL", async () => {
    const provider = await authorizeThrough(endpointUrl());
    expect(provider.requestedResource).toBe(endpointUrl());
    const onApp = await connect(
      appUrl(ALIAS),
      holding(provider.savedTokens as OAuthTokens),
    );
    expect(onApp.error).toBeUndefined();
    await onApp.client?.close();
  }, 120_000);

  it("a token never reaches an app the endpoint does not have", async () => {
    const provider = await authorizeThrough(endpointUrl());
    const missing = await connect(
      appUrl("nope"),
      holding(provider.savedTokens as OAuthTokens),
    );
    expect(missing.error).toBeDefined();
    expect(String(missing.error)).toContain("No such app on this endpoint.");
  }, 120_000);
});
