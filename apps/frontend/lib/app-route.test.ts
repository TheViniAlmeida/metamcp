import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { appRouteUrl, appSegmentFor, parseAppAliasInput } from "./app-route";

describe("appRouteUrl", () => {
  it("builds /metamcp/<endpoint>/app/<app>/mcp under the app URL", () => {
    expect(appRouteUrl("https://gw.example.com/", "ep", "gw-1")).toBe(
      "https://gw.example.com/metamcp/ep/app/gw-1/mcp",
    );
  });

  it("escapes a server name used as the app segment", () => {
    expect(appRouteUrl("https://gw.example.com", "ep", "My Server")).toBe(
      "https://gw.example.com/metamcp/ep/app/My%20Server/mcp",
    );
  });
});

describe("appSegmentFor", () => {
  it("builds the address of a long valid server name with no alias, unshortened", () => {
    // Server names have no length limit (`^[a-zA-Z0-9_-]+$`); nothing in the
    // address truncates one, and the gateway resolves it at any length.
    const name = `Long_Server-${"x".repeat(988)}`;
    const segment = appSegmentFor({ name, app_alias: null });
    expect(segment).toBe(name);
    expect(appRouteUrl("https://gw.example.test/", "ep", segment)).toBe(
      `https://gw.example.test/metamcp/ep/app/${name}/mcp`,
    );
  });

  it("prefers the alias and falls back to the name", () => {
    expect(appSegmentFor({ name: "Server", app_alias: "srv" })).toBe("srv");
    expect(appSegmentFor({ name: "Server", app_alias: null })).toBe("Server");
    expect(appSegmentFor({ name: "Server" })).toBe("Server");
  });
});

describe("parseAppAliasInput", () => {
  it("clears on an empty field and trims", () => {
    expect(parseAppAliasInput("   ", [])).toEqual({ ok: true, value: null });
    expect(parseAppAliasInput(" gw-1 ", [])).toEqual({
      ok: true,
      value: "gw-1",
    });
  });

  it.each(["Upper", "-x", "a_b", "a.b", "a".repeat(64)])(
    "refuses %j as invalid",
    (raw) => {
      expect(parseAppAliasInput(raw, [])).toEqual({
        ok: false,
        reason: "invalid",
      });
    },
  );

  it("refuses the name of another server of the namespace", () => {
    expect(parseAppAliasInput("mail", ["mail"])).toEqual({
      ok: false,
      reason: "server_name",
    });
  });
});

describe("locales", () => {
  const FRONTEND = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const KEYS = [
    "appAlias",
    "appAliasEdit",
    "appAliasPlaceholder",
    "appAliasHelp",
    "appAliasInvalid",
    "appAliasIsServerName",
    "appAliasSaved",
    "appAliasSaveFailed",
    "appAliasNoEndpoint",
    "appAddress",
    "copyAppAddress",
  ];
  it.each(["en", "ko", "zh"])("%s has every per-app key", (locale) => {
    const json = JSON.parse(
      readFileSync(
        path.join(FRONTEND, `public/locales/${locale}/namespaces.json`),
        "utf8",
      ),
    ) as { serversTable: Record<string, string> };
    for (const key of KEYS) {
      expect(typeof json.serversTable[key]).toBe("string");
    }
  });
});
