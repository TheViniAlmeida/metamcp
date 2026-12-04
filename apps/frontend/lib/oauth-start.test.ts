/**
 * The start of the Inspector's upstream OAuth flow on /fe-oauth/start. The page
 * runs `auth()` only for the attempt this tab recorded in sessionStorage, takes
 * nothing from its URL, and spends the record on first read.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, created } = vi.hoisted(() => ({
  auth: vi.fn(),
  created: [] as Array<[string]>,
}));

vi.mock("@modelcontextprotocol/sdk/client/auth.js", () => ({ auth }));
vi.mock("./oauth-provider", () => ({
  createStrictOAuthProvider: (uuid: string) => {
    created.push([uuid]);
    return { uuid };
  },
}));
// The session and server check has its own tests (oauth-attempt-guard.test).
vi.mock("./oauth-attempt-guard", () => ({
  confirmOAuthAttemptAccess: async () => "allowed",
}));
vi.mock("./env", () => ({
  getAppUrl: () => "https://gateway.example.test",
}));

import {
  consumeAuthorizedReturn,
  OAUTH_START_PATH,
  runPendingOAuthStart,
  savePendingOAuthStart,
} from "./oauth-start";

const SERVER = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const MCP_URL = "https://mcp.example.test/mcp";
let store: Map<string, string>;

beforeEach(() => {
  auth.mockReset();
  created.length = 0;
  store = new Map();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});

describe("runPendingOAuthStart", () => {
  it("lives under /fe-oauth, the only documents allowed to reach the authorization server", () => {
    expect(OAUTH_START_PATH).toBe("/fe-oauth/start");
  });

  it("runs auth() for the recorded attempt with that server's strict provider", async () => {
    auth.mockResolvedValue("REDIRECT");
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/en/mcp-servers/x",
    });

    await expect(runPendingOAuthStart()).resolves.toEqual({
      kind: "redirected",
    });

    expect(created).toEqual([[SERVER]]);
    expect(auth).toHaveBeenCalledExactlyOnceWith(
      { uuid: SERVER },
      { serverUrl: MCP_URL },
    );
    // What the callback reads to find the attempt again.
    expect(store.get("mcp_server_url")).toBe(MCP_URL);
    expect(store.get("mcp_server_uuid")).toBe(SERVER);
    // One record, one attempt.
    expect(store.has("mcp_oauth_start")).toBe(false);
  });

  it("refuses with no recorded attempt and calls nothing", async () => {
    await expect(runPendingOAuthStart()).resolves.toEqual({
      kind: "refused",
      reason: "no-pending-attempt",
    });
    expect(auth).not.toHaveBeenCalled();
  });

  it.each([
    "not json",
    JSON.stringify({ serverUrl: "", mcpServerUuid: SERVER, returnTo: "/" }),
    JSON.stringify({ serverUrl: MCP_URL, returnTo: "/" }),
    JSON.stringify({ serverUrl: MCP_URL, mcpServerUuid: SERVER }),
  ])("refuses a malformed record %s", async (raw) => {
    store.set("mcp_oauth_start", raw);
    await expect(runPendingOAuthStart()).resolves.toMatchObject({
      kind: "refused",
    });
    expect(auth).not.toHaveBeenCalled();
    expect(store.has("mcp_oauth_start")).toBe(false);
  });

  it("does not run twice on one record", async () => {
    auth.mockResolvedValue("REDIRECT");
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/",
    });
    await runPendingOAuthStart();
    await expect(runPendingOAuthStart()).resolves.toMatchObject({
      kind: "refused",
    });
    expect(auth).toHaveBeenCalledOnce();
  });

  it("returns to a same-origin path when already authorized, and marks it once", async () => {
    auth.mockResolvedValue("AUTHORIZED");
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/en/mcp-inspector?server=x",
    });
    await expect(runPendingOAuthStart()).resolves.toEqual({
      kind: "authorized",
      returnTo: "/en/mcp-inspector?server=x",
    });
    expect(consumeAuthorizedReturn("other")).toBe(false);
    store.set("mcp_oauth_authorized_return", SERVER);
    expect(consumeAuthorizedReturn(SERVER)).toBe(true);
    expect(consumeAuthorizedReturn(SERVER)).toBe(false);
  });

  it.each(["//evil.example", "https://evil.example/x", "/.//evil.example"])(
    "never returns to %s",
    async (returnTo) => {
      auth.mockResolvedValue("AUTHORIZED");
      savePendingOAuthStart({
        serverUrl: MCP_URL,
        mcpServerUuid: SERVER,
        returnTo,
      });
      await expect(runPendingOAuthStart()).resolves.toEqual({
        kind: "authorized",
        returnTo: "/mcp-servers",
      });
    },
  );

  it("lets an SDK failure reach the page", async () => {
    auth.mockRejectedValue(new Error("discovery failed"));
    savePendingOAuthStart({
      serverUrl: MCP_URL,
      mcpServerUuid: SERVER,
      returnTo: "/",
    });
    await expect(runPendingOAuthStart()).rejects.toThrow("discovery failed");
  });
});
