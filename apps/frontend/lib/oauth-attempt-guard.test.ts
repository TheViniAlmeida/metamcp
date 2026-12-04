/**
 * Neither /fe-oauth page is behind the middleware's session check, and the
 * provider falls back to this tab's stored credentials when its server lookup
 * fails. So both pages confirm a session and access to the server before the
 * SDK runs, and a failure refuses with no fallback.
 *
 * What is real: the SDK's `auth()`, the provider, lib/oauth-start and
 * lib/oauth-callback. Faked: better-auth's session lookup, the tRPC client,
 * `fetch` (records every request) and browser storage (records every read).
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  session: { user: { id: "u1", role: "admin" } } as unknown,
  sessionThrows: false,
  server: { success: true, data: { uuid: "", url: "" } } as unknown,
  serverThrows: false,
}));

vi.mock("./auth-client", () => ({
  authClient: {
    getSession: async () => {
      if (h.sessionThrows) throw new Error("network down");
      return { data: h.session };
    },
  },
}));

vi.mock("./trpc", () => ({
  vanillaTrpcClient: {
    frontend: {
      mcpServers: {
        get: {
          query: vi.fn(async () => {
            if (h.serverThrows) throw new Error("UNAUTHORIZED");
            return h.server;
          }),
        },
      },
      oauth: {
        get: { query: vi.fn(async () => ({ success: false })) },
        upsert: { mutate: vi.fn(async () => ({ success: true })) },
      },
    },
  },
}));

vi.mock("./env", () => ({
  getAppUrl: () => "https://gateway.example.test",
}));

import { getServerSpecificKey, SESSION_KEYS } from "./constants";
import { logOAuthFailure } from "./oauth-attempt-guard";
import { completeOAuthCallback } from "./oauth-callback";
import {
  createStrictOAuthProvider,
  OAUTH_STORE_UNAVAILABLE,
} from "./oauth-provider";
import { runPendingOAuthStart, savePendingOAuthStart } from "./oauth-start";
import { vanillaTrpcClient } from "./trpc";

const SERVER = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const MCP_URL = "https://mcp.example.test/mcp";
const MARKER = "SENSITIVE-MARKER-7f3a";

let store: Map<string, string>;
let reads: string[];
let fetched: string[];
let location: { href: string };
let logged: unknown[][];

const credentialKeys = () => [
  getServerSpecificKey(SESSION_KEYS.CLIENT_INFORMATION, MCP_URL),
  getServerSpecificKey(SESSION_KEYS.TOKENS, MCP_URL),
  getServerSpecificKey(SESSION_KEYS.CODE_VERIFIER, MCP_URL),
];

beforeEach(() => {
  vi.mocked(vanillaTrpcClient.frontend.mcpServers.get.query).mockClear();
  vi.mocked(vanillaTrpcClient.frontend.oauth.get.query).mockReset();
  vi.mocked(vanillaTrpcClient.frontend.oauth.get.query).mockResolvedValue({
    success: false,
    message: "OAuth session not found",
    code: "NOT_FOUND",
  } as never);
  vi.mocked(vanillaTrpcClient.frontend.oauth.upsert.mutate).mockReset();
  vi.mocked(vanillaTrpcClient.frontend.oauth.upsert.mutate).mockResolvedValue({
    success: true,
  } as never);
  h.session = { user: { id: "u1", role: "admin" } };
  h.sessionThrows = false;
  h.server = { success: true, data: { uuid: SERVER, url: MCP_URL } };
  h.serverThrows = false;
  store = new Map();
  reads = [];
  fetched = [];
  logged = [];
  location = { href: "https://gateway.example.test/fe-oauth/start" };
  vi.stubGlobal("window", { location });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => {
      reads.push(k);
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return new Response("not found", { status: 404 });
    }),
  );
  for (const level of ["error", "warn", "log", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args);
    });
  }
  // Credentials a signed-out tab could still hold for this server.
  store.set(
    credentialKeys()[0]!,
    JSON.stringify({
      client_id: "c",
      client_secret: "S",
      issuer: "https://as",
    }),
  );
  store.set(
    credentialKeys()[1]!,
    JSON.stringify({
      access_token: "A",
      token_type: "Bearer",
      refresh_token: "R",
      issuer: "https://as",
    }),
  );
  store.set(credentialKeys()[2]!, "verifier");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const refusals: Array<[string, () => void]> = [
  ["no session", () => (h.session = null)],
  ["a session lookup that fails", () => (h.sessionThrows = true)],
  [
    "a server the caller cannot read",
    () => (h.server = { success: false, message: "not found" }),
  ],
  ["a server lookup that fails", () => (h.serverThrows = true)],
  [
    "a reply for another server",
    () =>
      (h.server = {
        success: true,
        data: { uuid: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb" },
      }),
  ],
  [
    "a server whose URL is not the attempt's",
    () =>
      (h.server = {
        success: true,
        data: { uuid: SERVER, url: "https://other.example.test/mcp" },
      }),
  ],
];

function expectNothingReachedTheSdk() {
  expect(fetched).toEqual([]);
  for (const key of credentialKeys()) expect(reads).not.toContain(key);
  expect(vanillaTrpcClient.frontend.oauth.get.query).not.toHaveBeenCalled();
  expect(vanillaTrpcClient.frontend.oauth.upsert.mutate).not.toHaveBeenCalled();
  expect(location.href).toBe("https://gateway.example.test/fe-oauth/start");
}

describe("/fe-oauth/start", () => {
  it.each(refusals)("refuses on %s before any SDK call", async (_, arrange) => {
    arrange();
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/en/mcp-servers/x",
    });

    await expect(runPendingOAuthStart()).resolves.toEqual({
      kind: "refused",
      reason: "no-access",
    });

    expectNothingReachedTheSdk();
    // The record is spent either way.
    expect(store.has("mcp_oauth_start")).toBe(false);
  });

  it("reaches the SDK once the session and the server check out", async () => {
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/",
    });
    await runPendingOAuthStart().catch(() => undefined);
    expect(fetched.length).toBeGreaterThan(0);
  });
});

describe("an account that is not an administrator", () => {
  it("is refused early on /fe-oauth/start with its own reason, before any request", async () => {
    h.session = { user: { id: "u2", role: "member" } };
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/",
    });
    await expect(runPendingOAuthStart()).resolves.toEqual({
      kind: "refused",
      reason: "not-admin",
    });
    expect(
      vanillaTrpcClient.frontend.mcpServers.get.query,
    ).not.toHaveBeenCalled();
    expectNothingReachedTheSdk();
  });

  it("is refused on /fe-oauth/callback before any request", async () => {
    h.session = { user: { id: "u2" } };
    store.set(SESSION_KEYS.SERVER_URL, MCP_URL);
    store.set(SESSION_KEYS.MCP_SERVER_UUID, SERVER);
    reads = [];
    await expect(completeOAuthCallback("?code=CODE-1")).rejects.toThrow(
      "The OAuth attempt is not allowed for this session.",
    );
    expectNothingReachedTheSdk();
  });
});

describe("/fe-oauth/callback", () => {
  it.each(refusals)("refuses on %s before any SDK call", async (_, arrange) => {
    arrange();
    store.set(SESSION_KEYS.SERVER_URL, MCP_URL);
    store.set(SESSION_KEYS.MCP_SERVER_UUID, SERVER);
    reads = [];

    await expect(completeOAuthCallback("?code=CODE-1")).rejects.toThrow(
      "The OAuth attempt is not allowed for this session.",
    );

    expectNothingReachedTheSdk();
    expect([...store.keys()]).toEqual([]);
  });
});

describe("logOAuthFailure", () => {
  it("writes no text from an upstream error, from the start or the callback", async () => {
    // An authorization server whose answers carry the marker: an OAuth error
    // description on discovery, and a raw non-OAuth body.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("oauth-protected-resource")) {
          return Response.json({
            resource: MCP_URL,
            authorization_servers: ["https://as.example.test"],
          });
        }
        if (url.includes("as.example.test/.well-known")) {
          return Response.json({
            issuer: "https://as.example.test",
            authorization_endpoint: "https://as.example.test/authorize",
            token_endpoint: "https://as.example.test/token",
            registration_endpoint: "https://as.example.test/register",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url.endsWith("/register")) {
          return Response.json(
            { error: "invalid_client_metadata", error_description: MARKER },
            { status: 400 },
          );
        }
        if (url.endsWith("/token")) {
          return new Response(`<html>${MARKER}</html>`, { status: 500 });
        }
        return new Response("not found", { status: 404 });
      }),
    );
    store.delete(credentialKeys()[0]!);
    store.delete(credentialKeys()[1]!);

    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/",
    });
    const startError = await runPendingOAuthStart().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(String(startError)).toContain(MARKER);
    logOAuthFailure("start", startError);

    store.set(SESSION_KEYS.SERVER_URL, MCP_URL);
    store.set(SESSION_KEYS.MCP_SERVER_UUID, SERVER);
    vi.mocked(vanillaTrpcClient.frontend.oauth.get.query).mockResolvedValue({
      success: true,
      data: {
        client_information: {
          client_id: "c",
          issuer: "https://as.example.test",
        },
        code_verifier: "verifier",
      },
    } as never);
    const callbackError = await completeOAuthCallback("?code=C").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(String(callbackError)).toContain(MARKER);
    logOAuthFailure("callback", callbackError);

    const text = JSON.stringify(logged.map((args) => args.map(String)));
    expect(text).not.toContain(MARKER);
    expect(logged).toContainEqual([
      "OAuth start failed: InvalidClientMetadataError (invalid_client_metadata)",
    ]);
    expect(logged).toContainEqual([
      "OAuth callback failed: ServerError (server_error)",
    ]);
  });

  it("drops a name or code outside the expected alphabet", () => {
    const error = Object.assign(new Error(MARKER), {
      name: `Bad ${MARKER}`,
      errorCode: MARKER,
    });
    logOAuthFailure("start", error);
    logOAuthFailure("callback", MARKER);
    expect(logged).toEqual([
      ["OAuth start failed: unknown"],
      ["OAuth callback failed: unknown"],
    ]);
  });
});

// The two pages hand every failure to logOAuthFailure and log nothing else.
describe("the /fe-oauth pages", () => {
  it.each(["components/OAuthStart.tsx", "components/OAuthCallback.tsx"])(
    "%s logs only through logOAuthFailure",
    (file) => {
      const source = readFileSync(path.join(__dirname, "..", file), "utf8");
      expect(source).not.toMatch(/console\./);
      expect(source).toMatch(/logOAuthFailure\("(start|callback)", error\)/);
    },
  );
});

// The guard runs once, before the SDK. Access revoked while discovery is in
// flight must not let the provider fall back to this tab's credentials: bound
// to a registered server it reads only the database, and a refused read throws.
describe("access revoked while the SDK is discovering", () => {
  const AS = "https://as.example.test";

  function pausedDiscovery() {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atDiscovery = new Promise<void>((resolve) => (reached = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        fetched.push(url);
        if (url.includes("oauth-protected-resource")) {
          reached();
          await paused;
          return Response.json({
            resource: MCP_URL,
            authorization_servers: [AS],
          });
        }
        if (url.startsWith(`${AS}/.well-known`)) {
          return Response.json({
            issuer: AS,
            authorization_endpoint: `${AS}/authorize`,
            token_endpoint: `${AS}/token`,
            registration_endpoint: `${AS}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        return Response.json({ error: "unexpected" }, { status: 500 });
      }),
    );
    return { release, atDiscovery };
  }

  const revocations: Array<[string, () => void]> = [
    [
      "the store call is rejected",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.get.query)
          .mockRejectedValue(new Error("UNAUTHORIZED")),
    ],
    [
      "the store refuses the server",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.get.query)
          .mockResolvedValue({
            success: false,
            message:
              "Access denied: You can only use servers you own or public servers",
          } as never),
    ],
  ];

  function expectNoLocalFallback() {
    for (const key of credentialKeys()) expect(reads).not.toContain(key);
    const sdkRequests = fetched.filter((url) => !url.includes("/.well-known/"));
    // No registration, refresh or code exchange.
    expect(sdkRequests).toEqual([]);
    expect(
      vanillaTrpcClient.frontend.oauth.upsert.mutate,
    ).not.toHaveBeenCalled();
    expect(location.href).toBe("https://gateway.example.test/fe-oauth/start");
  }

  it.each(revocations)(
    "/fe-oauth/start throws the fixed error when %s",
    async (_, revoke) => {
      const { release, atDiscovery } = pausedDiscovery();
      savePendingOAuthStart({
        serverUrl: MCP_URL,
        mcpServerUuid: SERVER,
        returnTo: "/",
      });
      const running = runPendingOAuthStart();
      await atDiscovery;
      h.session = null;
      h.server = { success: false, message: "not found" };
      revoke();
      reads = [];
      release();

      const outcome = await running.then(
        () => undefined,
        (e: unknown) => e,
      );
      expectNoLocalFallback();
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(OAUTH_STORE_UNAVAILABLE);
    },
  );

  it.each(revocations)(
    "/fe-oauth/callback throws the fixed error when %s",
    async (_, revoke) => {
      const { release, atDiscovery } = pausedDiscovery();
      store.set(SESSION_KEYS.SERVER_URL, MCP_URL);
      store.set(SESSION_KEYS.MCP_SERVER_UUID, SERVER);
      const running = completeOAuthCallback("?code=CODE-1");
      await atDiscovery;
      h.session = null;
      h.server = { success: false, message: "not found" };
      revoke();
      reads = [];
      release();

      const outcome = await running.then(
        () => undefined,
        (e: unknown) => e,
      );
      expectNoLocalFallback();
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(OAUTH_STORE_UNAVAILABLE);
    },
  );
});

describe("the strict provider", () => {
  const refusedReads: Array<[string, () => void]> = [
    [
      "rejects",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.get.query)
          .mockRejectedValue(new Error("UNAUTHORIZED")),
    ],
    [
      "answers without success",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.get.query)
          .mockResolvedValue({ success: false, message: "x" } as never),
    ],
  ];

  it.each(refusedReads)(
    "throws on every read when oauth.get %s, and never reads session storage",
    async (_, refuse) => {
      refuse();
      const provider = createStrictOAuthProvider(SERVER);
      reads = [];
      for (const read of [
        () => provider.clientInformation(),
        () => provider.tokens(),
        () => provider.codeVerifier(),
      ]) {
        await expect(read()).rejects.toThrow(OAUTH_STORE_UNAVAILABLE);
      }
      for (const key of credentialKeys()) expect(reads).not.toContain(key);
    },
  );

  it("treats only code NOT_FOUND as nothing stored, not the message text", async () => {
    vi.mocked(vanillaTrpcClient.frontend.oauth.get.query).mockResolvedValue({
      success: false,
      message: "OAuth session not found",
    } as never);
    await expect(
      createStrictOAuthProvider(SERVER).clientInformation(),
    ).rejects.toThrow(OAUTH_STORE_UNAVAILABLE);
  });

  it("refuses to be built without a server uuid", () => {
    expect(() => createStrictOAuthProvider("")).toThrow(
      OAUTH_STORE_UNAVAILABLE,
    );
  });

  it("reads nothing back when no session is stored yet (code NOT_FOUND)", async () => {
    const provider = createStrictOAuthProvider(SERVER);
    await expect(provider.clientInformation()).resolves.toBeUndefined();
    await expect(provider.tokens()).resolves.toBeUndefined();
  });

  it.each([
    [
      "rejects",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.upsert.mutate)
          .mockRejectedValueOnce(new Error("UNAUTHORIZED"))
          .mockRejectedValueOnce(new Error("UNAUTHORIZED"))
          .mockRejectedValueOnce(new Error("UNAUTHORIZED")),
    ],
    [
      "answers without success",
      () =>
        vi
          .mocked(vanillaTrpcClient.frontend.oauth.upsert.mutate)
          .mockResolvedValue({ success: false, error: "x" } as never),
    ],
  ] as Array<[string, () => void]>)(
    "throws on every write when oauth.upsert %s, and keeps no local copy",
    async (_, refuse) => {
      refuse();
      store.clear();
      const provider = createStrictOAuthProvider(SERVER);
      await expect(
        provider.saveClientInformation!({ client_id: "c" }),
      ).rejects.toThrow(OAUTH_STORE_UNAVAILABLE);
      await expect(
        provider.saveTokens({ access_token: "A", token_type: "Bearer" }),
      ).rejects.toThrow(OAUTH_STORE_UNAVAILABLE);
      await expect(provider.saveCodeVerifier("v")).rejects.toThrow(
        OAUTH_STORE_UNAVAILABLE,
      );
      for (const key of credentialKeys()) expect(store.has(key)).toBe(false);
      vi.mocked(vanillaTrpcClient.frontend.oauth.upsert.mutate).mockReset();
      vi.mocked(
        vanillaTrpcClient.frontend.oauth.upsert.mutate,
      ).mockResolvedValue({ success: true } as never);
    },
  );
});
