/**
 * The proxy half of the per-app route (`/metamcp/<endpoint>/app/<app>/mcp`):
 * a session created with a `SessionScope` lists, and reaches, ONE server of
 * its namespace, under tool names without the `<server>__` prefix, and every
 * check the aggregate route applies (tool status, mount status) still applies.
 *
 * The real `createServer` and middleware chain, over an in-memory transport,
 * against the same fake database the presentation suite uses; two backends.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectedClient } from "./client";
import type { SessionPresentation } from "./endpoint-presentation";
import type {
  FakeQuery,
  FakeToolMappingState,
} from "./metamcp-middleware/tool-mapping-db.fixtures";

const { state, queries, getSessionMock, findServersMock, warmupMock, pool } =
  vi.hoisted(() => ({
    state: {
      servers: [],
      mappings: [],
      mounts: [],
      namespaces: [],
    } as FakeToolMappingState,
    queries: [] as FakeQuery[],
    getSessionMock: vi.fn(),
    findServersMock: vi.fn(),
    warmupMock: vi.fn(),
    pool: {
      invalidateServerConnection: vi.fn(),
      cleanupSession: vi.fn(),
      isPooledClient: vi.fn(),
    },
  }));

vi.mock("@/utils/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  ...(await import("./metamcp-middleware/tool-mapping-db.fixtures"))
    .drizzleConditionStubs,
}));
vi.mock(
  "../../db/schema",
  async () =>
    (await import("./metamcp-middleware/tool-mapping-db.fixtures"))
      .toolMappingSchemaStub,
);
vi.mock("../../db", async () => ({
  db: (
    await import("./metamcp-middleware/tool-mapping-db.fixtures")
  ).createToolMappingDb(state, queries),
}));
vi.mock("../../db/repositories/namespaces.repo", () => ({
  namespacesRepository: { findServersForNamespaceToolName: findServersMock },
}));
vi.mock("../../db/repositories/oauth-sessions.repo", () => ({
  oauthSessionsRepository: {},
}));
vi.mock("../../trpc/tools.impl", () => ({
  toolsImplementations: {
    sync: vi.fn().mockResolvedValue(undefined),
    syncFromListing: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../config.service", () => ({
  configService: {
    getMcpResetTimeoutOnProgress: async () => false,
    getMcpTimeout: async () => 5_000,
    getMcpMaxTotalTimeout: async () => 60_000,
    getMcpToolCallReconnectWarmupTimeout: async () => 0,
  },
}));

vi.mock("./fetch-metamcp", () => {
  const mountedHere = (namespaceUuid: string, includeInactive: boolean) =>
    state.mounts.filter(
      (mount) =>
        mount.namespaceUuid === namespaceUuid &&
        (includeInactive || (mount.status ?? "ACTIVE") === "ACTIVE"),
    );
  const paramsFor = (serverUuid: string) => {
    const server = state.servers.find((s) => s.uuid === serverUuid);
    return { uuid: serverUuid, name: server?.name ?? "", type: "STDIO" };
  };
  const getMcpServers = vi.fn(
    async (namespaceUuid: string, includeInactive = false) =>
      Object.fromEntries(
        mountedHere(namespaceUuid, includeInactive).map((mount) => [
          mount.serverUuid,
          paramsFor(mount.serverUuid),
        ]),
      ),
  );
  return {
    getMcpServers,
    getNamespaceListingServers: vi.fn(
      async (namespaceUuid: string, includeInactive = false) => ({
        routable: await getMcpServers(namespaceUuid, includeInactive),
        errorGated: {},
      }),
    ),
    getNamespaceServerStates: vi.fn(async (namespaceUuid: string) =>
      state.mounts
        .filter((mount) => mount.namespaceUuid === namespaceUuid)
        .map((mount) => ({
          uuid: mount.serverUuid,
          name: paramsFor(mount.serverUuid).name,
          mountStatus: mount.status ?? "ACTIVE",
          errorStatus: "NONE",
        })),
    ),
  };
});

vi.mock("./mcp-server-pool", () => ({
  mcpServerPool: {
    getSession: getSessionMock,
    invalidateServerConnection: pool.invalidateServerConnection,
    cleanupSession: pool.cleanupSession,
    isPooledClient: pool.isPooledClient,
    // tools/list only: a warm pool, so it does not try to warm one up.
    getPoolStatus: () => ({ idle: 1, active: 1 }),
  },
}));
vi.mock("./cold-connect-broker-fallback", () => ({
  resolveColdConnectBrokerFallback: () => undefined,
}));
vi.mock("./tool-call-warmup", () => ({
  acquireSessionWithBoundedWarmup: warmupMock,
}));

import { clearFilterCache } from "./metamcp-middleware/filter-tools.functional";
import { clearOverrideCache } from "./metamcp-middleware/tool-overrides.functional";
import { createServer } from "./metamcp-proxy";
import { notifyNamespaceMountChange } from "./namespace-mount-events";
import type { SessionScope } from "./session-scope";

/** The audit row the recorder receives (the recorder type is not exported). */

const NS = "ns-scope";
const OTHER_NS = "ns-scope-other";
const DESK = { uuid: "server-desk", name: "desk" };
const MAIL = { uuid: "server-mail", name: "mail" };
const SCOPE_DESK: SessionScope = { serverUuid: DESK.uuid };

const calls: Array<{ server: string; tool: string }> = [];

async function backend(
  serverName: string,
  toolNames: string[],
): Promise<ConnectedClient> {
  const server = new Server(
    { name: serverName, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolNames.map((name) => ({
      name,
      description: `${serverName} ${name}`,
      inputSchema: { type: "object" as const, properties: {} },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    calls.push({ server: serverName, tool: request.params.name });
    return {
      content: [{ type: "text", text: `${serverName}:${request.params.name}` }],
    };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "metamcp", version: "1.0.0" });
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  return {
    client,
    cleanup: () => client.close(),
    listChangedSubscribers: new Set(),
  } as unknown as ConnectedClient;
}

const cleanups: Array<() => Promise<unknown>> = [];
const backends: Record<string, ConnectedClient> = {};

async function connect(
  sessionId: string,
  scope?: SessionScope,
  presentation?: SessionPresentation,
): Promise<Client> {
  const { server, cleanup } =
    scope === undefined
      ? await createServer(NS, sessionId)
      : await createServer(NS, sessionId, false, presentation, scope);
  const [consumerSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await server.connect(gatewaySide);
  const consumer = new Client({ name: "consumer", version: "1.0.0" });
  await consumer.connect(consumerSide);
  cleanups.push(async () => {
    await consumer.close();
    await cleanup();
  });
  return consumer;
}

const textOf = (result: unknown): string =>
  (result as { content: Array<{ text: string }> }).content
    .map((c) => c.text)
    .join("");

/** A call's outcome: the text, or the error message the client received. */
async function call(client: Client, name: string): Promise<string> {
  try {
    const result = await client.callTool({ name, arguments: {} });
    return `${result.isError ? "isError:" : ""}${textOf(result)}`;
  } catch (error) {
    return `thrown:${(error as Error).message}`;
  }
}

beforeEach(async () => {
  clearFilterCache();
  clearOverrideCache();
  delete process.env.MCP_ENDPOINT_PRESENTATION;
  delete process.env.MCP_LEAN_LISTING;
  calls.length = 0;
  state.servers = [DESK, MAIL];
  state.mounts = [
    { namespaceUuid: NS, serverUuid: DESK.uuid, status: "ACTIVE" },
    { namespaceUuid: NS, serverUuid: MAIL.uuid, status: "ACTIVE" },
  ];
  state.namespaces = [{ uuid: NS, toolPolicy: "allow_all" }];
  state.mappings = [];
  state.failOn = undefined;
  queries.length = 0;
  const desk = await backend("desk", ["read", "write"]);
  const mail = await backend("mail", ["send"]);
  backends.desk = desk;
  backends.mail = mail;
  getSessionMock.mockReset();
  getSessionMock.mockImplementation(async (_sid: string, uuid: string) =>
    uuid === DESK.uuid ? desk : uuid === MAIL.uuid ? mail : undefined,
  );
  pool.invalidateServerConnection.mockReset();
  pool.cleanupSession.mockReset();
  pool.cleanupSession.mockResolvedValue(undefined);
  pool.isPooledClient.mockReset();
  findServersMock.mockReset();
  findServersMock.mockResolvedValue([]);
  warmupMock.mockReset();
  warmupMock.mockResolvedValue(undefined);
});

afterEach(async () => {
  clearFilterCache();
  clearOverrideCache();
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

describe("tools/list", () => {
  it("pin: an unscoped session lists every server's tools, prefixed", async () => {
    const client = await connect("unscoped");
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["desk__read", "desk__write", "mail__send"]);
  });

  it("a scoped session lists only its server's tools, without the prefix", async () => {
    const client = await connect("scoped", SCOPE_DESK);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["read", "write"]);
    // The other server is never even asked for its listing.
    expect(
      getSessionMock.mock.calls.some(([, uuid]) => uuid === MAIL.uuid),
    ).toBe(false);
  });

  it("a tool switched INACTIVE in the namespace is absent from a scoped listing", async () => {
    state.mappings = [
      {
        namespaceUuid: NS,
        serverUuid: DESK.uuid,
        toolName: "write",
        status: "INACTIVE",
      },
    ];
    const client = await connect("scoped-inactive-tool", SCOPE_DESK);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["read"]);
  });

  it("an allowlist namespace lists only the scoped server's ACTIVE rows", async () => {
    state.namespaces = [{ uuid: NS, toolPolicy: "allowlist" }];
    state.mappings = [
      {
        namespaceUuid: NS,
        serverUuid: DESK.uuid,
        toolName: "read",
        status: "ACTIVE",
      },
      {
        namespaceUuid: NS,
        serverUuid: MAIL.uuid,
        toolName: "send",
        status: "ACTIVE",
      },
    ];
    const client = await connect("scoped-allowlist", SCOPE_DESK);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(["read"]);
  });

  it("a lean presentation is served as the full listing in a scoped session", async () => {
    const client = await connect("scoped-lean", SCOPE_DESK, {
      toolListing: "lean",
      omitOutputSchemas: false,
    });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["read", "write"]);
  });
});

describe("tools/call", () => {
  it("a scoped call by the listed name reaches the scoped server", async () => {
    const client = await connect("scoped-call", SCOPE_DESK);
    await client.listTools();
    expect(await call(client, "read")).toBe("desk:read");
    expect(calls).toEqual([{ server: "desk", tool: "read" }]);
  });

  it("works without a prior tools/list", async () => {
    const client = await connect("scoped-cold", SCOPE_DESK);
    expect(await call(client, "write")).toBe("desk:write");
  });

  it("a tool of another server is refused and never reaches it, bare or prefixed", async () => {
    const client = await connect("scoped-escape", SCOPE_DESK);
    await client.listTools();
    for (const name of ["send", "mail__send", "desk__read"]) {
      const outcome = await call(client, name);
      expect(outcome).not.toMatch(/^(desk|mail):/);
    }
    expect(calls).toEqual([]);
  });

  it("a tool switched INACTIVE is refused as on the aggregate route", async () => {
    state.mappings = [
      {
        namespaceUuid: NS,
        serverUuid: DESK.uuid,
        toolName: "write",
        status: "INACTIVE",
      },
    ];
    const client = await connect("scoped-call-inactive", SCOPE_DESK);
    const outcome = await call(client, "write");
    expect(outcome).toMatch(/inactive|disallowed/i);
    expect(calls).toEqual([]);
  });

  it("a mount switched INACTIVE after the session opened answers Unknown tool", async () => {
    const client = await connect("scoped-mount-off", SCOPE_DESK);
    await client.listTools();
    state.mounts = state.mounts.map((m) =>
      m.serverUuid === DESK.uuid ? { ...m, status: "INACTIVE" as const } : m,
    );
    const outcome = await call(client, "read");
    expect(outcome).toMatch(/Unknown tool|inactive|disallowed/i);
    expect(calls).toEqual([]);
  });

  it("with a same-named sibling mounted too, a cold scoped call still reaches only the scoped server", async () => {
    // Two mounted servers can share a name (a public one and the owner's
    // own); the prefix then matches both, so only the scope picks the server.
    const twin = { uuid: "server-desk-twin", name: "desk" };
    // The twin is mounted FIRST, so an unscoped prefix match would try it
    // before the scoped server.
    state.servers = [twin, ...state.servers];
    state.mounts = [
      { namespaceUuid: NS, serverUuid: twin.uuid, status: "ACTIVE" },
      ...state.mounts,
    ];
    const twinBackend = await backend("desk-twin", ["read"]);
    const original = getSessionMock.getMockImplementation();
    getSessionMock.mockImplementation(async (sid: string, uuid: string) =>
      uuid === twin.uuid ? twinBackend : original?.(sid, uuid),
    );
    for (const sessionId of ["twin-a", "twin-b", "twin-c"]) {
      const client = await connect(sessionId, SCOPE_DESK);
      expect(await call(client, "read")).toBe("desk:read");
    }
    expect(calls.every((c) => c.server === "desk")).toBe(true);
    expect(
      getSessionMock.mock.calls.some(([, uuid]) => uuid === twin.uuid),
    ).toBe(false);
  });

  it("a scope naming a server mounted only in another namespace serves nothing", async () => {
    state.servers = [...state.servers, { uuid: "server-far", name: "far" }];
    state.mounts = [
      ...state.mounts,
      { namespaceUuid: OTHER_NS, serverUuid: "server-far", status: "ACTIVE" },
    ];
    const client = await connect("scoped-far", { serverUuid: "server-far" });
    expect((await client.listTools()).tools).toEqual([]);
    expect(await call(client, "read")).toMatch(/^thrown:.*Unknown tool/);
    expect(calls).toEqual([]);
  });
});

describe("notifications/tools/list_changed", () => {
  /** A consumer that counts the list_changed notifications it receives. */
  async function listening(sessionId: string, scope?: SessionScope) {
    const client = await connect(sessionId, scope);
    const seen = { count: 0 };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      seen.count += 1;
    });
    // A listing attaches the backend subscribers, as a real client's does.
    await client.listTools();
    return seen;
  }

  // Lets queued notifications cross both in-memory links.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  const SCOPE_MAIL: SessionScope = { serverUuid: MAIL.uuid };

  it("a mount change of one server reaches its own app session and the aggregate, not another app's", async () => {
    const appDesk = await listening("lc-mount-desk", SCOPE_DESK);
    const appMail = await listening("lc-mount-mail", SCOPE_MAIL);
    const aggregate = await listening("lc-mount-agg");

    notifyNamespaceMountChange(NS, MAIL.uuid);
    await settle();

    expect(appMail.count).toBe(1);
    expect(aggregate.count).toBe(1);
    expect(appDesk.count).toBe(0);
  });

  it("a backend's own list_changed reaches its app session and the aggregate, not another app's", async () => {
    const appDesk = await listening("lc-backend-desk", SCOPE_DESK);
    const appMail = await listening("lc-backend-mail", SCOPE_MAIL);
    const aggregate = await listening("lc-backend-agg");

    // The pooled client's fan-out (client.ts), as the backend's notification
    // drives it. Each session that ever routed to mail attached a subscriber.
    for (const subscriber of backends.mail.listChangedSubscribers) {
      await subscriber();
    }
    await settle();

    expect(appMail.count).toBe(1);
    expect(aggregate.count).toBe(1);
    expect(appDesk.count).toBe(0);
  });
});
