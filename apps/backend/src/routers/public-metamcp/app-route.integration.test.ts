/**
 * The per-app route through the REAL chain against a real Postgres: the
 * production `lookupEndpoint`, `authenticateApiKey`, `rateLimitMiddleware` and
 * `resolveAppScope`, mounted as `streamable-http.ts` mounts them, over a
 * socket. Only the MCP server pool is stubbed, because no backend runs here.
 *
 *  - With a valid key, every `<app>` that does not resolve (unknown, mounted
 *    only in another namespace, INACTIVE mount, ambiguous name) gets one
 *    response, identical in status, body and headers.
 *  - An endpoint that does not exist gets, on the app route, exactly the
 *    response the endpoint's own route gives it today.
 *  - A key scoped to another endpoint is refused before any app lookup.
 *  - A valid server name of any length, with no alias, resolves.
 *
 * GATING: opt-in via TEST_DATABASE_URL (this suite writes and deletes rows).
 */

import type { Server as HttpServer } from "node:http";

import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { INTEGRATION_DB_LOCK_KEY } from "../../db/repositories/integration-db-lock";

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

const RUN = `apprt${Date.now().toString(36)}`;
const LONG_NAME = `L${"x".repeat(299)}`;

let httpServer: HttpServer;
let baseUrl = "";
let db: Awaited<typeof import("../../db/index")>["db"];
let pool: Awaited<typeof import("../../db/index")>["pool"];
let schema: typeof import("../../db/schema");

const ids = {
  nsA: "",
  nsB: "",
  epA: `${RUN}-a`,
  epB: `${RUN}-b`,
  keyA: "",
  keyB: "",
  servers: [] as string[],
};

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  // The router's import chain reaches better-auth, which refuses to load
  // without a secret; a throwaway one, as the other integration suites set.
  process.env.BETTER_AUTH_SECRET ??= `itest-throwaway-secret-${RUN}`;
  process.env.APP_URL ??= "http://localhost:12008";
  ({ db, pool } = await import("../../db/index"));
  schema = await import("../../db/schema");
  await db.execute(
    `SELECT pg_advisory_lock(${INTEGRATION_DB_LOCK_KEY})` as never,
  );
  getServer.mockRejectedValue(new Error("no backend in this suite"));

  const [nsA] = await db
    .insert(schema.namespacesTable)
    .values({ name: `${RUN}-ns-a` })
    .returning();
  const [nsB] = await db
    .insert(schema.namespacesTable)
    .values({ name: `${RUN}-ns-b` })
    .returning();
  ids.nsA = nsA.uuid;
  ids.nsB = nsB.uuid;

  const server = async (name: string) => {
    const [row] = await db
      .insert(schema.mcpServersTable)
      .values({ name, type: "STDIO", command: "true" })
      .returning();
    ids.servers.push(row.uuid);
    return row.uuid;
  };
  const desk = await server(`${RUN}-desk`);
  const off = await server(`${RUN}-off`);
  const far = await server(`${RUN}-far`);
  const twin = await server(`${RUN}-twin`);
  const long = await server(LONG_NAME);
  await db.insert(schema.namespaceServerMappingsTable).values([
    { namespace_uuid: ids.nsA, mcp_server_uuid: desk, status: "ACTIVE" },
    { namespace_uuid: ids.nsA, mcp_server_uuid: off, status: "INACTIVE" },
    { namespace_uuid: ids.nsB, mcp_server_uuid: far, status: "ACTIVE" },
    // `twin`'s alias equals desk's name: an ambiguous `<app>` (the writer
    // refuses this; a later rename can still produce it).
    {
      namespace_uuid: ids.nsA,
      mcp_server_uuid: twin,
      status: "ACTIVE",
      app_alias: null,
    },
    { namespace_uuid: ids.nsA, mcp_server_uuid: long, status: "ACTIVE" },
  ]);
  await db.execute(
    `UPDATE namespace_server_mappings SET app_alias = 'ambig' WHERE mcp_server_uuid = '${twin}'` as never,
  );
  await db.execute(
    `UPDATE mcp_servers SET name = 'ambig' WHERE uuid = '${desk}'` as never,
  );

  await db.insert(schema.endpointsTable).values([
    { name: ids.epA, namespace_uuid: ids.nsA, enable_api_key_auth: true },
    { name: ids.epB, namespace_uuid: ids.nsB, enable_api_key_auth: true },
  ]);
  const { endpointsRepository } = await import("../../db/repositories");
  const { ApiKeysRepository } = await import(
    "../../db/repositories/api-keys.repo"
  );
  const repo = new ApiKeysRepository();
  const epA = await endpointsRepository.findByName(ids.epA);
  const epB = await endpointsRepository.findByName(ids.epB);
  if (!epA || !epB) throw new Error("fixture endpoints were not created");
  ids.keyA = (
    await repo.create({
      name: `${RUN}-key-a`,
      user_id: null,
      endpoint_uuid: epA.uuid,
      is_active: true,
    })
  ).key;
  ids.keyB = (
    await repo.create({
      name: `${RUN}-key-b`,
      user_id: null,
      endpoint_uuid: epB.uuid,
      is_active: true,
    })
  ).key;

  const { default: streamableHttpRouter } = await import("./streamable-http");
  const app = express();
  app.use("/metamcp", streamableHttpRouter);
  await new Promise<void>((resolve) => {
    httpServer = app.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (typeof address === "object" && address) {
    baseUrl = `http://127.0.0.1:${address.port}`;
  }
});

afterAll(async () => {
  if (!TEST_DATABASE_URL || !db) return;
  if (httpServer) {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
  await db.execute(`DELETE FROM api_keys WHERE name LIKE '${RUN}-%'` as never);
  await db.execute(`DELETE FROM endpoints WHERE name LIKE '${RUN}-%'` as never);
  await db.execute(
    `DELETE FROM namespaces WHERE name LIKE '${RUN}-%'` as never,
  );
  for (const uuid of ids.servers) {
    await db.execute(`DELETE FROM mcp_servers WHERE uuid = '${uuid}'` as never);
  }
  await db.execute(
    `SELECT pg_advisory_unlock(${INTEGRATION_DB_LOCK_KEY})` as never,
  );
  await pool.end();
});

// Each request comes from its own address, so the per-IP failed-attempt
// limiters never carry one test's traffic into another's.
let ipCounter = 0;

async function initialize(path: string, key?: string) {
  ipCounter += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-forwarded-for": `198.51.100.${ipCounter}`,
  };
  if (key !== undefined) headers["x-api-key"] = key;
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "app-route-integration", version: "0.0.0" },
      },
    }),
  });
  const body = await response.text();
  // Everything a caller can compare, minus what differs per response by
  // construction: `date`, the connection headers, and the body's clock
  // reading together with the `etag` Express derives from that body.
  const headersOut: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (
      !["date", "connection", "keep-alive", "x-request-id", "etag"].includes(
        name,
      )
    ) {
      headersOut[name] = value;
    }
  });
  return {
    status: response.status,
    etag: response.headers.get("etag"),
    headers: headersOut,
    body: body.replace(/"timestamp":"[^"]*"/, '"timestamp":"T"'),
  };
}

const appPath = (endpoint: string, app: string) =>
  `/metamcp/${endpoint}/app/${encodeURIComponent(app)}/mcp`;

describeIfDb("the per-app route through the real chain", () => {
  it("answers every unresolved app with one identical 404, etag included", async () => {
    const cases = [
      ["unknown", appPath(ids.epA, "nope")],
      ["mounted only in another namespace", appPath(ids.epA, `${RUN}-far`)],
      ["INACTIVE mount", appPath(ids.epA, `${RUN}-off`)],
      ["ambiguous (alias of one, name of another)", appPath(ids.epA, "ambig")],
    ] as const;
    const answers = [];
    for (const [, path] of cases)
      answers.push(await initialize(path, ids.keyA));
    expect(answers[0].status).toBe(404);
    expect(JSON.parse(answers[0].body)).toEqual({
      error: "not_found",
      message: "No such app on this endpoint.",
    });
    // The 404 body carries no clock, so even its etag is the same.
    for (const answer of answers.slice(1)) expect(answer).toEqual(answers[0]);
    expect(getServer).not.toHaveBeenCalled();
  });

  it("answers an endpoint that does not exist as the endpoint's own route does, naming its own URL as the resource", async () => {
    // The only difference allowed is the resource the challenge names: each
    // address names itself (public-mcp-resource.ts), so a standard client
    // accepts it. Status, body shape and every other header are the same.
    const missing = `${RUN}-missing`;
    const sameExceptResource = (
      onApp: Awaited<ReturnType<typeof initialize>>,
      onEndpoint: Awaited<ReturnType<typeof initialize>>,
    ) => {
      const appResource = `/metamcp/${missing}/app/anything/mcp`;
      const endpointResource = `/metamcp/${missing}/mcp`;
      expect(onApp.body).toContain(appResource);
      expect(onApp.headers["www-authenticate"] ?? "").toContain(
        onEndpoint.headers["www-authenticate"] === undefined ? "" : appResource,
      );
      // content-length follows the longer path, so it is compared through
      // the body it measures.
      const normalize = (answer: typeof onApp) => {
        const { "content-length": _length, ...headers } = answer.headers;
        return JSON.parse(
          JSON.stringify({ ...answer, headers, etag: null })
            .split(appResource)
            .join(endpointResource),
        );
      };
      expect(normalize(onApp)).toEqual(normalize(onEndpoint));
    };

    const onApp = await initialize(appPath(missing, "anything"), ids.keyA);
    const onEndpoint = await initialize(`/metamcp/${missing}/mcp`, ids.keyA);
    expect(onApp.status).toBe(401);
    sameExceptResource(onApp, onEndpoint);

    sameExceptResource(
      await initialize(appPath(missing, "anything")),
      await initialize(`/metamcp/${missing}/mcp`),
    );
  });

  it("refuses a key scoped to another endpoint before any app lookup, as the endpoint route does", async () => {
    const onApp = await initialize(appPath(ids.epA, "nope"), ids.keyB);
    const onEndpoint = await initialize(`/metamcp/${ids.epA}/mcp`, ids.keyB);
    expect(onApp.status).toBe(403);
    expect({ ...onApp, etag: null }).toEqual({ ...onEndpoint, etag: null });
  });

  it("resolves a long valid server name with no alias (it reaches the pool)", async () => {
    getServer.mockClear();
    const answer = await initialize(appPath(ids.epA, LONG_NAME), ids.keyA);
    expect(answer.status).not.toBe(404);
    expect(getServer).toHaveBeenCalledTimes(1);
    expect(getServer.mock.calls[0]?.[4]).toEqual({
      serverUuid: ids.servers[4],
    });
  });
});
