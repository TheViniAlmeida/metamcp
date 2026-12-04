/**
 * The connection provider (createAuthProvider) is what every Inspector
 * connection uses: useConnection asks it for an access token before it
 * connects, for any target. It must keep working for a member (the stored
 * session procedures are admin-only), for a STDIO server, and for a namespace
 * or endpoint target whose uuid is a namespace's, not a server's. The strict
 * provider is for the /fe-oauth pages only and is never used here.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  serverReply: { success: true, data: { uuid: "" } } as unknown,
  serverThrows: false,
}));

vi.mock("./trpc", () => ({
  vanillaTrpcClient: {
    frontend: {
      mcpServers: {
        get: {
          query: vi.fn(async () => {
            if (h.serverThrows) throw new Error("not found");
            return h.serverReply;
          }),
        },
      },
      oauth: {
        // A member calling an adminProcedure.
        get: {
          query: vi.fn(async () => {
            throw new TRPCClientError("FORBIDDEN");
          }),
        },
        upsert: {
          mutate: vi.fn(async () => {
            throw new TRPCClientError("FORBIDDEN");
          }),
        },
      },
    },
  },
}));
vi.mock("./env", () => ({ getAppUrl: () => "https://gateway.example.test" }));

import { createAuthProvider } from "./oauth-provider";

const SERVER = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const NAMESPACE = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

beforeEach(() => {
  h.serverReply = { success: true, data: { uuid: SERVER } };
  h.serverThrows = false;
  const store = new Map<string, string>();
  vi.stubGlobal("window", {});
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("the connection provider", () => {
  it.each([
    ["a member's STDIO server", SERVER, ""],
    [
      "a member's Streamable HTTP server",
      SERVER,
      "https://mcp.example.test/mcp",
    ],
  ])(
    "yields no token, without throwing, for %s the stored-session procedures refuse",
    async (_, uuid, url) => {
      await expect(createAuthProvider(uuid, url).tokens()).resolves.toBe(
        undefined,
      );
    },
  );

  it("yields no token, without throwing, for a namespace target", async () => {
    h.serverThrows = true;
    await expect(
      createAuthProvider(
        NAMESPACE,
        `/mcp-proxy/metamcp/${NAMESPACE}/sse`,
      ).tokens(),
    ).resolves.toBe(undefined);
  });
});

describe("useConnection", () => {
  it("connects with the connection provider and never the strict one", () => {
    const source = readFileSync(
      path.join(__dirname, "..", "hooks", "useConnection.ts"),
      "utf8",
    );
    expect(source).toContain("createAuthProvider(mcpServerUuid, url)");
    expect(source).not.toContain("createStrictOAuthProvider");
  });
});
