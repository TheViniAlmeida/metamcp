/**
 * `namespaces.setServerAppAlias`: ownership, the audit row and the fixed
 * refusals. The repository's own rules (uniqueness, name collision, locks)
 * are proven against Postgres in namespace-app-alias.integration.test.ts; the
 * admin gate and the operator scope in namespaces-curation-admin.test.ts,
 * admin-plane-scope.test.ts and admin-plane-classification.test.ts.
 *
 * A human actor (no admin_plane) takes `withAdminAudit`'s direct path: the
 * write, then `emitAdminEvent`, so both are observable without a database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// The `../db/repositories` barrel reaches db/index, which needs a live
// DATABASE_URL, so stub it and the unit test needs no postgres.
vi.mock("../db/repositories", () => ({
  mcpServersRepository: {},
  namespaceMappingsRepository: { setAppAlias: vi.fn() },
  namespacesRepository: { findByUuid: vi.fn() },
  toolsRepository: {},
}));

vi.mock("../lib/audit/admin-event", () => ({
  emitAdminEvent: vi.fn(),
}));

vi.mock("../lib/metamcp/metamcp-middleware/filter-tools.functional", () => ({
  clearFilterCache: vi.fn(),
}));

vi.mock("../lib/metamcp/metamcp-middleware/tool-overrides.functional", () => ({
  clearOverrideCache: vi.fn(),
  mapOverrideNameToOriginal: vi.fn(),
}));

vi.mock("../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {},
}));

import {
  namespaceMappingsRepository,
  namespacesRepository,
} from "../db/repositories";
import { emitAdminEvent } from "../lib/audit/admin-event";
import { namespacesImplementations } from "./namespaces.impl";

const NAMESPACE_UUID = "11111111-1111-4111-8111-111111111111";
const ACTOR = {
  actor_id: "admin-1",
  actor_label: "admin@example.invalid",
  actor_ip: null,
  actor_user_agent: null,
  request_id: null,
};

const SERVER_UUID = "33333333-3333-4333-8333-333333333333";

const dbNamespace = (overrides: Record<string, unknown> = {}) =>
  ({
    uuid: NAMESPACE_UUID,
    name: "universal",
    description: null,
    created_at: new Date("2026-10-01T00:00:00Z"),
    updated_at: new Date("2026-10-14T00:00:00Z"),
    user_id: null,
    tool_policy: "allow_all",
    ...overrides,
  }) as never;

const setAlias = (appAlias: string | null, userId = "admin-1") =>
  namespacesImplementations.setServerAppAlias(
    { namespaceUuid: NAMESPACE_UUID, serverUuid: SERVER_UUID, appAlias },
    userId,
    ACTOR,
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(namespacesRepository.findByUuid).mockResolvedValue(dbNamespace());
});

describe("namespaces.setServerAppAlias implementation", () => {
  it("sets the alias and audits it with the value it replaced", async () => {
    vi.mocked(namespaceMappingsRepository.setAppAlias).mockResolvedValue({
      ok: true,
      previous: "old",
      appAlias: "gw-1",
    });
    const result = await setAlias("gw-1");
    expect(result).toEqual({
      success: true,
      message: "App alias set",
      appAlias: "gw-1",
    });
    expect(namespaceMappingsRepository.setAppAlias).toHaveBeenCalledWith({
      namespaceUuid: NAMESPACE_UUID,
      serverUuid: SERVER_UUID,
      appAlias: "gw-1",
    });
    expect(emitAdminEvent).toHaveBeenCalledTimes(1);
    expect(emitAdminEvent).toHaveBeenCalledWith(ACTOR, {
      action: "namespace.app_alias",
      target_type: "namespace",
      target_id: NAMESPACE_UUID,
      detail: { server_uuid: SERVER_UUID, app_alias: "gw-1", previous: "old" },
    });
  });

  it("clears the alias", async () => {
    vi.mocked(namespaceMappingsRepository.setAppAlias).mockResolvedValue({
      ok: true,
      previous: "gw-1",
      appAlias: null,
    });
    const result = await setAlias(null);
    expect(result.message).toBe("App alias cleared");
    expect(vi.mocked(emitAdminEvent).mock.calls[0][1].detail).toEqual({
      server_uuid: SERVER_UUID,
      app_alias: null,
      previous: "gw-1",
    });
  });

  it("refuses a namespace another user owns, before writing", async () => {
    vi.mocked(namespacesRepository.findByUuid).mockResolvedValue(
      dbNamespace({ user_id: "someone-else" }),
    );
    const result = await setAlias("gw-1");
    expect(result.success).toBe(false);
    expect(namespaceMappingsRepository.setAppAlias).not.toHaveBeenCalled();
    expect(emitAdminEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["alias_taken", "CONFLICT", /already uses that app alias/],
    ["alias_is_server_name", "CONFLICT", /name of another server/],
    ["mount_not_found", "NOT_FOUND", /not mounted/],
    ["namespace_not_found", "NOT_FOUND", /Namespace not found/],
  ] as const)(
    "answers the repository's %s with a fixed %s and writes no audit row",
    async (refusal, code, message) => {
      vi.mocked(namespaceMappingsRepository.setAppAlias).mockResolvedValue({
        ok: false,
        refusal,
      });
      const error = await setAlias("gw-1").then(
        () => undefined,
        (e: unknown) => e as { code: string; message: string },
      );
      expect(error?.code).toBe(code);
      expect(error?.message).toMatch(message);
      expect(error?.message).not.toContain("gw-1");
      expect(emitAdminEvent).not.toHaveBeenCalled();
    },
  );

  it("maps a unique violation that raced the check to the same conflict", async () => {
    vi.mocked(namespaceMappingsRepository.setAppAlias).mockRejectedValue(
      Object.assign(new Error("duplicate key"), { cause: { code: "23505" } }),
    );
    await expect(setAlias("gw-1")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("answers any other failure with the generic message", async () => {
    vi.mocked(namespaceMappingsRepository.setAppAlias).mockRejectedValue(
      new Error("connection reset with secret detail"),
    );
    const result = await setAlias("gw-1");
    expect(result).toEqual({
      success: false,
      message: "Internal server error",
    });
  });
});

describe("the request schema", () => {
  it.each(["UPPER", "-x", "a_b", "a.b", "", "a".repeat(64)])(
    "refuses %j",
    async (value) => {
      const { SetNamespaceServerAppAliasRequestSchema } = await import(
        "@repo/zod-types"
      );
      expect(
        SetNamespaceServerAppAliasRequestSchema.safeParse({
          namespaceUuid: NAMESPACE_UUID,
          serverUuid: SERVER_UUID,
          appAlias: value,
        }).success,
      ).toBe(false);
    },
  );

  it.each(["gw-personal", "a", "0", "a".repeat(63), null])(
    "accepts %j",
    async (value) => {
      const { SetNamespaceServerAppAliasRequestSchema } = await import(
        "@repo/zod-types"
      );
      expect(
        SetNamespaceServerAppAliasRequestSchema.safeParse({
          namespaceUuid: NAMESPACE_UUID,
          serverUuid: SERVER_UUID,
          appAlias: value,
        }).success,
      ).toBe(true);
    },
  );
});
