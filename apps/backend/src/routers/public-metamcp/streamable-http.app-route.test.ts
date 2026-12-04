/**
 * The per-app route `/metamcp/<endpoint>/app/<app>/mcp`, driven through the
 * real streamable-HTTP router over a socket:
 *  - it runs behind the SAME lookup, authentication and rate-limit chain as
 *    `/metamcp/<endpoint>/mcp`, and resolves `<app>` only after them;
 *  - every `<app>` that does not resolve gets the endpoint not-found;
 *  - the resolved scope reaches the pool and is pinned in init_params;
 *  - a session is served only on the route that created it, both from memory
 *    and through lazy recovery, and an unreadable scope pin never recovers.
 *
 * Mocked seams: the three middlewares (so the chain's ORDER is observable),
 * the session repository, the server pool and the app lookup.
 */
import type { Server as HttpServer } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import express from "express";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const h = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    record: vi.fn(),
    getServer: vi.fn(),
    cleanupSession: vi.fn(),
    persist: vi.fn(async (row: { session_id: string }) => {
      rows.set(row.session_id, {
        ...row,
        created_at: new Date(),
        last_seen_at: new Date(),
      });
    }),
    findById: vi.fn(async (sessionId: string) => rows.get(sessionId) ?? null),
    deleteRow: vi.fn(async (sessionId: string) => {
      rows.delete(sessionId);
    }),
    // The endpoint-presentation repository: one stored row per endpoint uuid.
    presentationRows: new Map<string, Record<string, unknown>>(),
    findPresentation: vi.fn(),
    resolveApp: vi.fn(),
    authCalls: [] as string[],
  };
});

vi.mock("@/utils/logger", () => ({ default: h.logger }));

vi.mock("../../lib/health-upstream", () => ({
  isAdminHealthRequest: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/db", () => ({ db: {}, pool: { on: vi.fn() } }));

vi.mock("@/middleware/api-key-oauth.middleware", () => ({
  authenticateApiKey: vi.fn(),
}));
vi.mock("@/middleware/lookup-endpoint-middleware", () => ({
  lookupEndpoint: vi.fn(),
}));
vi.mock("@/middleware/rate-limit.middleware", () => ({
  rateLimitMiddleware: vi.fn(),
}));

vi.mock("@/db/repositories/mcp-sessions.repo", () => ({
  mcpSessionsRepository: {
    persist: h.persist,
    findById: h.findById,
    touch: vi.fn().mockResolvedValue(undefined),
    delete: h.deleteRow,
    pruneOlderThan: vi.fn().mockResolvedValue(0),
  },
}));

// The resolver imports this lazily; the mock stands in at the database
// boundary, so the real resolver, its kill switch and its fail-open path run.
vi.mock("../../db/repositories/endpoint-presentation.repo", () => ({
  endpointPresentationRepository: {
    findByEndpointUuid: h.findPresentation,
  },
}));

vi.mock("../../lib/metamcp/consumer-identity-resolver", () => ({
  resolveClientIdentity: vi.fn().mockResolvedValue({ name: "test-consumer" }),
}));

vi.mock("../../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    getServer: h.getServer,
    getServerInstance: vi.fn(),
    cleanupSession: h.cleanupSession,
    getMcpServerPoolStatus: vi.fn().mockReturnValue({ idle: 0, active: 0 }),
    getPoolStatus: vi.fn().mockReturnValue({ idle: 0, active: 0 }),
  },
}));

// The per-app lookup, stood in at its module boundary; the real
// `resolveAppScope` middleware runs.
vi.mock("../../lib/metamcp/metamcp-middleware/namespace-server-lookup", () => ({
  resolveNamespaceApp: h.resolveApp,
}));

vi.mock("../../lib/metamcp/log-store", () => ({
  metamcpLogStore: { record: h.record },
}));

import type { ApiKeyAuthenticatedRequest } from "@/middleware/api-key-oauth.middleware";
import { authenticateApiKey } from "@/middleware/api-key-oauth.middleware";
import { lookupEndpoint } from "@/middleware/lookup-endpoint-middleware";
import { rateLimitMiddleware } from "@/middleware/rate-limit.middleware";

import {
  GATEWAY_BOOT_ID,
  GATEWAY_CAPABILITY_HASH,
} from "../../lib/metamcp/gateway-boot-id";
import { hashAuthPrincipal } from "../../lib/metamcp/session-auth";
import streamableHttpRouter, {
  publicSessionSweeper,
  recoverPersistedSession,
} from "./streamable-http";

const PROTOCOL_VERSION = "2025-06-18";
const DESK_UUID = "6a1b2c3d-0000-4000-8000-00000000d35c";
const MAIL_UUID = "6a1b2c3d-0000-4000-8000-0000000003a1";

let keyCounter = 0;
let rawKey = "";
let httpServer: HttpServer;
let baseUrl = "";

function makeServerInstance() {
  return {
    server: new Server(
      { name: "app-route-test-gateway", version: "0.0.0" },
      { capabilities: {} },
    ),
    cleanup: vi.fn().mockResolvedValue(undefined),
    handlerContext: {} as Record<string, unknown>,
  };
}

const appPath = (endpoint: string, app: string) =>
  `/metamcp/${endpoint}/app/${app}/mcp`;

function initialize(path: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-api-key": rawKey,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "app-route-test-client", version: "0.0.0" },
      },
    }),
  });
}

async function openSession(path: string): Promise<string> {
  const response = await initialize(path);
  expect(response.status).toBe(200);
  await response.text();
  const sessionId = response.headers.get("mcp-session-id");
  if (!sessionId) throw new Error("initialize returned no Mcp-Session-Id");
  return sessionId;
}

let pingId = 0;
function ping(path: string, sessionId: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-api-key": rawKey,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": PROTOCOL_VERSION,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: (pingId += 1), method: "ping" }),
  });
}

const persistedFor = (sessionId: string) =>
  h.persist.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .find((row) => row.session_id === sessionId);

beforeAll(async () => {
  vi.mocked(lookupEndpoint).mockImplementation(((
    req: express.Request,
    _res: express.Response,
    next: () => void,
  ) => {
    h.authCalls.push("lookup");
    const endpoint = String(req.params.endpoint_name);
    Object.assign(req, {
      namespaceUuid: `ns-${endpoint}`,
      endpointName: endpoint,
      endpoint: { uuid: `uuid-${endpoint}`, name: endpoint },
      authMethod: "api_key",
      apiKeyUuid: `3f7f8a1e-0000-4000-8000-${String(keyCounter).padStart(12, "0")}`,
      auditRequestId: "req-app-route",
      auditClientIp: "203.0.113.31",
    });
    next();
  }) as never);
  vi.mocked(authenticateApiKey).mockImplementation(((
    req: express.Request,
    res: express.Response,
    next: () => void,
  ) => {
    h.authCalls.push("auth");
    // A key presented on an endpoint it is not scoped to is refused here,
    // as the real middleware does, before anything route-specific runs.
    if (req.headers["x-api-key"] === "key-of-another-endpoint") {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    next();
  }) as never);
  vi.mocked(rateLimitMiddleware).mockImplementation(((
    _req: express.Request,
    _res: express.Response,
    next: () => void,
  ) => {
    h.authCalls.push("rate");
    next();
  }) as never);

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
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  h.rows.clear();
  h.presentationRows.clear();
  h.authCalls.length = 0;
  keyCounter += 1;
  rawKey = `app-route-test-key-${keyCounter}`;
  h.getServer.mockImplementation(async () => makeServerInstance());
  h.cleanupSession.mockResolvedValue(undefined);
  h.findPresentation.mockResolvedValue(undefined);
  // `desk` (alias) and `Desk-Server` (name) both resolve to the desk server
  // of ns-ep-1; `mail` to the mail server; anything else to nothing.
  h.resolveApp.mockImplementation(
    async (namespaceUuid: string, app: string) => {
      if (namespaceUuid !== "ns-ep-1") return undefined;
      if (app === "desk" || app === "Desk-Server") return DESK_UUID;
      if (app === "mail") return MAIL_UUID;
      return undefined;
    },
  );
});

describe("the per-app route runs behind the endpoint's own chain", () => {
  it("runs lookup, authentication and rate limit before resolving the app", async () => {
    h.resolveApp.mockImplementation(async () => {
      h.authCalls.push("resolve");
      return DESK_UUID;
    });
    await openSession(appPath("ep-1", "desk"));
    expect(h.authCalls).toEqual(["lookup", "auth", "rate", "resolve"]);
  });

  it("a key of another endpoint is refused with 403 and the app is never resolved", async () => {
    rawKey = "key-of-another-endpoint";
    const response = await initialize(appPath("ep-1", "desk"));
    expect(response.status).toBe(403);
    expect(h.resolveApp).not.toHaveBeenCalled();
    expect(h.getServer).not.toHaveBeenCalled();
  });

  it("pin: the endpoint's own route is untouched (no scope, no app lookup)", async () => {
    const sessionId = await openSession("/metamcp/ep-1/mcp");
    expect(h.resolveApp).not.toHaveBeenCalled();
    expect(h.getServer.mock.calls[0]).toEqual([sessionId, "ns-ep-1"]);
    expect(persistedFor(sessionId)?.init_params).toEqual({
      scope: { v: 1, kind: "endpoint" },
    });
  });
});

describe("resolution", () => {
  it.each(["desk", "Desk-Server"])(
    "%s resolves to the desk server, handed to the pool and pinned",
    async (app) => {
      const sessionId = await openSession(appPath("ep-1", app));
      expect(h.resolveApp).toHaveBeenCalledWith("ns-ep-1", app);
      expect(h.getServer).toHaveBeenCalledWith(
        sessionId,
        "ns-ep-1",
        false,
        undefined,
        { serverUuid: DESK_UUID },
      );
      expect(persistedFor(sessionId)?.init_params).toEqual({
        scope: { v: 1, kind: "app", server: DESK_UUID },
      });
    },
  );

  it("every app that does not resolve gets one constant 404, echoing nothing", async () => {
    const answers = [];
    for (const [endpoint, app] of [
      ["ep-1", "nope"],
      ["ep-1", "mail-in-other-ns"],
      ["ep-2", "desk"],
    ]) {
      const response = await initialize(appPath(endpoint, app));
      answers.push({
        status: response.status,
        body: await response.text(),
      });
    }
    expect(answers[0]).toEqual({
      status: 404,
      body: JSON.stringify({
        error: "not_found",
        message: "No such app on this endpoint.",
      }),
    });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(h.getServer).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it("has no length limit of its own: a long valid server name is looked up", async () => {
    const long = "S".repeat(1000);
    h.resolveApp.mockImplementation(async (_ns: string, app: string) =>
      app === long ? DESK_UUID : undefined,
    );
    const sessionId = await openSession(appPath("ep-1", long));
    expect(h.resolveApp).toHaveBeenCalledWith("ns-ep-1", long);
    expect(h.getServer.mock.calls[0]?.[4]).toEqual({ serverUuid: DESK_UUID });
    expect(sessionId).toBeTruthy();
  });

  it("a lookup failure is a 500, never a not-found", async () => {
    h.resolveApp.mockRejectedValue(new Error("db down"));
    const response = await initialize(appPath("ep-1", "desk"));
    expect(response.status).toBe(500);
    expect(h.getServer).not.toHaveBeenCalled();
  });
});

describe("a session is served only on the route that created it", () => {
  it("an app session answers on its own route", async () => {
    const path = appPath("ep-1", "desk");
    const sessionId = await openSession(path);
    expect((await ping(path, sessionId)).status).toBe(200);
  });

  it("the same app by its other name is the same scope", async () => {
    const sessionId = await openSession(appPath("ep-1", "desk"));
    expect((await ping(appPath("ep-1", "Desk-Server"), sessionId)).status).toBe(
      200,
    );
  });

  it("an app session is refused on the aggregate route and on another app", async () => {
    const sessionId = await openSession(appPath("ep-1", "desk"));
    expect((await ping("/metamcp/ep-1/mcp", sessionId)).status).toBe(404);
    expect((await ping(appPath("ep-1", "mail"), sessionId)).status).toBe(404);
  });

  it("an aggregate session is refused on an app route", async () => {
    const sessionId = await openSession("/metamcp/ep-1/mcp");
    expect((await ping(appPath("ep-1", "desk"), sessionId)).status).toBe(404);
  });
});

describe("lazy recovery", () => {
  let recoveryCounter = 0;
  let sessionId = "";
  beforeEach(() => {
    recoveryCounter += 1;
    sessionId = `sess-app-recovery-${recoveryCounter}`;
  });
  afterEach(() => {
    publicSessionSweeper.forget(sessionId);
  });

  // The REAL principal of the presenting key, so the scope is the only thing
  // that can refuse a row: a "recovered" in the positive cases proves the
  // rest of the comparison passes.
  function storeRow(initParams: unknown) {
    h.rows.set(sessionId, {
      session_id: sessionId,
      namespace_uuid: "ns-ep-1",
      endpoint_name: "ep-1",
      auth_principal: hashAuthPrincipal(rawKey, "api_key"),
      auth_method: "api_key",
      init_params: initParams,
      created_at: new Date(),
      last_seen_at: new Date(),
      gateway_boot_id: GATEWAY_BOOT_ID,
      capability_hash: GATEWAY_CAPABILITY_HASH,
    });
  }

  const recover = (scope?: { serverUuid: string }) =>
    recoverPersistedSession(sessionId, {
      headers: { "x-api-key": rawKey },
      query: {},
      namespaceUuid: "ns-ep-1",
      endpointName: "ep-1",
      endpoint: { uuid: "uuid-ep-1", name: "ep-1" },
      authMethod: "api_key",
      ...(scope !== undefined ? { appScope: scope } : {}),
    } as unknown as ApiKeyAuthenticatedRequest);

  const APP_PIN = { scope: { v: 1, kind: "app", server: DESK_UUID } };

  it("an app row recovers on its own app route, with its scope", async () => {
    storeRow(APP_PIN);
    expect((await recover({ serverUuid: DESK_UUID })).status).toBe("recovered");
    expect(h.getServer.mock.calls[0]?.[4]).toEqual({ serverUuid: DESK_UUID });
  });

  it.each([
    ["a legacy row (object, no scope key)", {}],
    [
      "a legacy row with a presentation pin",
      { presentation: { v: 1, lean: false, omit: false } },
    ],
    ["a row with the endpoint marker", { scope: { v: 1, kind: "endpoint" } }],
  ])("%s recovers on the endpoint route, unscoped", async (_label, params) => {
    storeRow(params);
    expect((await recover()).status).toBe("recovered");
    expect(h.getServer.mock.calls[0]?.[4]).toBeUndefined();
  });

  it("an app row is not recovered on the aggregate route", async () => {
    storeRow(APP_PIN);
    expect((await recover()).status).toBe("not_found");
    expect(h.getServer).not.toHaveBeenCalled();
  });

  it.each([
    ["a legacy row", {}],
    ["an endpoint-marked row", { scope: { v: 1, kind: "endpoint" } }],
  ])("%s is not recovered on an app route", async (_label, params) => {
    storeRow(params);
    expect((await recover({ serverUuid: DESK_UUID })).status).toBe("not_found");
  });

  it("an app row is not recovered on another app's route", async () => {
    storeRow(APP_PIN);
    expect((await recover({ serverUuid: MAIL_UUID })).status).toBe("not_found");
  });

  it.each([
    ["init_params JSON null", null],
    ["init_params an array", [APP_PIN]],
    ["init_params an empty array", []],
    ["init_params a string", JSON.stringify(APP_PIN)],
    ["init_params a number", 7],
    ["scope null", { scope: null }],
    [
      "scope without kind (the earlier pin shape)",
      { scope: { v: 1, server: DESK_UUID } },
    ],
    ["unknown version", { scope: { v: 2, kind: "app", server: DESK_UUID } }],
    ["server not a uuid", { scope: { v: 1, kind: "app", server: "desk" } }],
    ["extra field", { scope: { ...APP_PIN.scope, extra: true } }],
    ["app pin without server", { scope: { v: 1, kind: "app" } }],
    ["scope a string", { scope: "desk" }],
  ])(
    "an app session whose init_params became %s recovers on no route at all",
    async (_label, params) => {
      storeRow(params);
      expect((await recover()).status).toBe("not_found");
      expect((await recover({ serverUuid: DESK_UUID })).status).toBe(
        "not_found",
      );
      expect(h.getServer).not.toHaveBeenCalled();
    },
  );
});
