import { describe, expect, it } from "vitest";

import {
  aggregateToolName,
  presentationForScope,
  scopedToolName,
  scopeFromInitParams,
  scopesMatch,
  scopeToInitParams,
} from "./session-scope";

const DESK = "6a1b2c3d-0000-4000-8000-00000000d35c";

describe("scopedToolName / aggregateToolName", () => {
  it("drops everything up to the first `__`, as parseToolName splits", () => {
    expect(scopedToolName("desk__read")).toBe("read");
    expect(scopedToolName("desk__ns__tool")).toBe("ns__tool");
    expect(scopedToolName("plain")).toBe("plain");
  });

  it("always prepends the prefix, so a scoped name round-trips", () => {
    for (const name of ["read", "ns__tool", "desk__read"]) {
      expect(scopedToolName(aggregateToolName("desk", name))).toBe(name);
    }
  });
});

describe("presentationForScope", () => {
  it("leaves an unscoped presentation alone, lean included", () => {
    const lean = { toolListing: "lean" as const, omitOutputSchemas: false };
    expect(presentationForScope(lean, undefined)).toBe(lean);
  });

  it("serves a lean scoped session as full, and keeps its other settings", () => {
    expect(
      presentationForScope(
        { title: "T", toolListing: "lean", omitOutputSchemas: true },
        { serverUuid: DESK },
      ),
    ).toEqual({ title: "T", toolListing: "full", omitOutputSchemas: true });
    expect(
      presentationForScope(
        { toolListing: "lean", omitOutputSchemas: false },
        { serverUuid: DESK },
      ),
    ).toBeUndefined();
  });
});

describe("scopesMatch", () => {
  it("matches absent with absent and a server with itself only", () => {
    expect(scopesMatch(undefined, undefined)).toBe(true);
    expect(scopesMatch({ serverUuid: DESK }, { serverUuid: DESK })).toBe(true);
    expect(scopesMatch({ serverUuid: DESK }, undefined)).toBe(false);
    expect(scopesMatch(undefined, { serverUuid: DESK })).toBe(false);
    expect(
      scopesMatch({ serverUuid: DESK }, { serverUuid: DESK.replace("d", "e") }),
    ).toBe(false);
  });
});

describe("the scope pin", () => {
  it("an unscoped session pins nothing", () => {
    expect(scopeToInitParams(undefined)).toEqual({});
  });

  it("round-trips a scope", () => {
    const params = scopeToInitParams({ serverUuid: DESK });
    expect(params).toEqual({ scope: { v: 1, server: DESK } });
    expect(scopeFromInitParams(params)).toEqual({
      ok: true,
      scope: { serverUuid: DESK },
    });
  });

  it.each([{}, null, [], "x", { presentation: { v: 1 } }])(
    "reads %j, with no scope key, as an unscoped session",
    (raw) => {
      expect(scopeFromInitParams(raw)).toEqual({ ok: true, scope: undefined });
    },
  );

  it.each([
    { scope: null },
    { scope: { v: 2, server: DESK } },
    { scope: { v: 1, server: "desk" } },
    { scope: { v: 1, server: DESK, extra: 1 } },
    { scope: DESK },
  ])("fails closed on an unreadable pin %j", (raw) => {
    expect(scopeFromInitParams(raw)).toEqual({ ok: false });
  });

  it("does not read a scope off the prototype", () => {
    const raw = Object.create({ scope: { v: 1, server: DESK } });
    expect(scopeFromInitParams(raw)).toEqual({ ok: true, scope: undefined });
  });
});
