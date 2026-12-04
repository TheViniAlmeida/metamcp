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
  it("an endpoint session pins an explicit endpoint marker", () => {
    expect(scopeToInitParams(undefined)).toEqual({
      scope: { v: 1, kind: "endpoint" },
    });
    expect(scopeFromInitParams(scopeToInitParams(undefined))).toEqual({
      ok: true,
      scope: undefined,
    });
  });

  it("round-trips an app scope", () => {
    const params = scopeToInitParams({ serverUuid: DESK });
    expect(params).toEqual({ scope: { v: 1, kind: "app", server: DESK } });
    expect(scopeFromInitParams(params)).toEqual({
      ok: true,
      scope: { serverUuid: DESK },
    });
  });

  it.each([{}, { presentation: { v: 1, lean: false, omit: true } }])(
    "reads a legacy object with no scope key, %j, as an endpoint session",
    (raw) => {
      expect(scopeFromInitParams(raw)).toEqual({ ok: true, scope: undefined });
    },
  );

  it.each([null, undefined, [], [{ scope: null }], "x", "{}", 0, true])(
    "fails closed on init_params that is not a plain object: %j",
    (raw) => {
      expect(scopeFromInitParams(raw)).toEqual({ ok: false });
    },
  );

  it.each([
    { scope: null },
    { scope: {} },
    { scope: { v: 1 } },
    { scope: { v: 1, server: DESK } },
    { scope: { v: 2, kind: "app", server: DESK } },
    { scope: { v: 1, kind: "app" } },
    { scope: { v: 1, kind: "app", server: "desk" } },
    { scope: { v: 1, kind: "app", server: DESK, extra: 1 } },
    { scope: { v: 1, kind: "endpoint", server: DESK } },
    { scope: { v: 1, kind: "other" } },
    { scope: DESK },
  ])("fails closed on an unreadable pin %j", (raw) => {
    expect(scopeFromInitParams(raw)).toEqual({ ok: false });
  });

  it("fails closed on an object with a foreign prototype, and never reads scope off one", () => {
    const raw = Object.create({ scope: { v: 1, kind: "app", server: DESK } });
    expect(scopeFromInitParams(raw)).toEqual({ ok: false });
  });
});
