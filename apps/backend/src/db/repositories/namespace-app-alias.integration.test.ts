/**
 * The per-app route's two SQL halves against a real Postgres migrated from
 * zero: `resolveNamespaceApp` (which server `<app>` names) and
 * `namespaceMappingsRepository.setAppAlias` (the alias writer's rules).
 *
 * GATING: opt-in via TEST_DATABASE_URL, never DATABASE_URL, because this suite
 * TRUNCATEs. See namespace-app-alias-migration.integration.test.ts for the
 * commands.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { INTEGRATION_DB_LOCK_KEY } from "./integration-db-lock";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = describe.skipIf(!TEST_DATABASE_URL);

type Db = Awaited<typeof import("../index")>["db"];
type Pool = Awaited<typeof import("../index")>["pool"];

let db: Db;
let pool: Pool;
let resolveNamespaceApp: (typeof import("../../lib/metamcp/metamcp-middleware/namespace-server-lookup"))["resolveNamespaceApp"];
let repo: (typeof import("./namespace-mappings.repo"))["namespaceMappingsRepository"];

const NS_A = "72000000-0000-4000-8000-00000000000a";
const NS_B = "72000000-0000-4000-8000-00000000000b";
const GW = "82000000-0000-4000-8000-000000000001";
const MAIL = "82000000-0000-4000-8000-000000000002";
const FAR = "82000000-0000-4000-8000-000000000003";
const OFF = "82000000-0000-4000-8000-000000000004";

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  ({ db, pool } = await import("../index"));
  ({ resolveNamespaceApp } = await import(
    "../../lib/metamcp/metamcp-middleware/namespace-server-lookup"
  ));
  ({ namespaceMappingsRepository: repo } = await import(
    "./namespace-mappings.repo"
  ));
  await db.execute(
    `SELECT pg_advisory_lock(${INTEGRATION_DB_LOCK_KEY})` as never,
  );
});

afterAll(async () => {
  if (!TEST_DATABASE_URL || !db) return;
  await truncate();
  await db.execute(
    `SELECT pg_advisory_unlock(${INTEGRATION_DB_LOCK_KEY})` as never,
  );
  await pool.end();
});

async function truncate() {
  await db.execute(
    `TRUNCATE TABLE namespace_tool_mappings, namespace_server_mappings, tools, namespaces, mcp_servers RESTART IDENTITY CASCADE` as never,
  );
}

const exec = (sql: string) => db.execute(sql as never);

beforeEach(async () => {
  if (!TEST_DATABASE_URL) return;
  await truncate();
  await exec(
    `INSERT INTO namespaces (uuid, name) VALUES ('${NS_A}', 'app-ns-a'), ('${NS_B}', 'app-ns-b')`,
  );
  await exec(
    `INSERT INTO mcp_servers (uuid, name, type, command) VALUES
      ('${GW}', 'Workspace-Personal', 'STDIO', 'true'),
      ('${MAIL}', 'Mail', 'STDIO', 'true'),
      ('${FAR}', 'Far', 'STDIO', 'true'),
      ('${OFF}', 'Off', 'STDIO', 'true')`,
  );
  await exec(
    `INSERT INTO namespace_server_mappings (namespace_uuid, mcp_server_uuid, status) VALUES
      ('${NS_A}', '${GW}', 'ACTIVE'),
      ('${NS_A}', '${MAIL}', 'ACTIVE'),
      ('${NS_A}', '${OFF}', 'INACTIVE'),
      ('${NS_B}', '${FAR}', 'ACTIVE'),
      ('${NS_B}', '${GW}', 'ACTIVE')`,
  );
});

describeIfDb("resolveNamespaceApp", () => {
  it("resolves by alias and by exact server name to the same server", async () => {
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "gw-personal",
      }),
    ).toMatchObject({ ok: true });
    expect(await resolveNamespaceApp(NS_A, "gw-personal")).toBe(GW);
    expect(await resolveNamespaceApp(NS_A, "Workspace-Personal")).toBe(GW);
  });

  it("compares names exactly", async () => {
    expect(
      await resolveNamespaceApp(NS_A, "workspace-personal"),
    ).toBeUndefined();
    expect(await resolveNamespaceApp(NS_A, "Mail ")).toBeUndefined();
  });

  it("answers nothing for an unknown app, an INACTIVE mount, or a server of another namespace", async () => {
    expect(await resolveNamespaceApp(NS_A, "nope")).toBeUndefined();
    expect(await resolveNamespaceApp(NS_A, "Off")).toBeUndefined();
    expect(await resolveNamespaceApp(NS_A, "Far")).toBeUndefined();
  });

  it("an alias set in one namespace means nothing in another", async () => {
    await repo.setAppAlias({
      namespaceUuid: NS_A,
      serverUuid: GW,
      appAlias: "gw-personal",
    });
    expect(await resolveNamespaceApp(NS_B, "gw-personal")).toBeUndefined();
    expect(await resolveNamespaceApp(NS_B, "Workspace-Personal")).toBe(GW);
  });

  it("an alias of an INACTIVE mount resolves to nothing", async () => {
    await repo.setAppAlias({
      namespaceUuid: NS_A,
      serverUuid: OFF,
      appAlias: "off-alias",
    });
    expect(await resolveNamespaceApp(NS_A, "off-alias")).toBeUndefined();
  });

  it("fails closed when an alias and another server's name collide (set by a later rename)", async () => {
    await repo.setAppAlias({
      namespaceUuid: NS_A,
      serverUuid: GW,
      appAlias: "mail-two",
    });
    await exec(
      `UPDATE mcp_servers SET name = 'mail-two' WHERE uuid = '${MAIL}'`,
    );
    expect(await resolveNamespaceApp(NS_A, "mail-two")).toBeUndefined();
  });
});

describeIfDb("setAppAlias", () => {
  it("sets, reports the previous value, and clears", async () => {
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "one",
      }),
    ).toEqual({ ok: true, previous: null, appAlias: "one" });
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: null,
      }),
    ).toEqual({ ok: true, previous: "one", appAlias: null });
    expect(await resolveNamespaceApp(NS_A, "one")).toBeUndefined();
  });

  it("refuses an alias another mount of the namespace holds", async () => {
    await repo.setAppAlias({
      namespaceUuid: NS_A,
      serverUuid: GW,
      appAlias: "shared",
    });
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: MAIL,
        appAlias: "shared",
      }),
    ).toEqual({ ok: false, refusal: "alias_taken" });
  });

  it("allows the same alias for the same server in another namespace", async () => {
    await repo.setAppAlias({
      namespaceUuid: NS_A,
      serverUuid: GW,
      appAlias: "shared",
    });
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_B,
        serverUuid: GW,
        appAlias: "shared",
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses an alias equal to the name of another server in the namespace", async () => {
    await exec(`UPDATE mcp_servers SET name = 'mail' WHERE uuid = '${MAIL}'`);
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "mail",
      }),
    ).toEqual({ ok: false, refusal: "alias_is_server_name" });
  });

  it("allows an alias equal to the server's OWN name, and a name of a server only in another namespace", async () => {
    await exec(`UPDATE mcp_servers SET name = 'gw' WHERE uuid = '${GW}'`);
    await exec(`UPDATE mcp_servers SET name = 'far' WHERE uuid = '${FAR}'`);
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "gw",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: MAIL,
        appAlias: "far",
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a missing namespace and a server not mounted there", async () => {
    expect(
      await repo.setAppAlias({
        namespaceUuid: "72000000-0000-4000-8000-0000000000ff",
        serverUuid: GW,
        appAlias: "x",
      }),
    ).toEqual({ ok: false, refusal: "namespace_not_found" });
    expect(
      await repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: FAR,
        appAlias: "x",
      }),
    ).toEqual({ ok: false, refusal: "mount_not_found" });
  });

  it("the database's CHECK refuses a malformed alias that skipped the schema", async () => {
    await expect(
      repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "Bad_Alias",
      }),
    ).rejects.toThrow();
  });

  it("serializes concurrent writers of one alias: exactly one wins", async () => {
    const results = await Promise.allSettled([
      repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: GW,
        appAlias: "race",
      }),
      repo.setAppAlias({
        namespaceUuid: NS_A,
        serverUuid: MAIL,
        appAlias: "race",
      }),
    ]);
    const ok = results.filter(
      (r) => r.status === "fulfilled" && r.value.ok,
    ).length;
    expect(ok).toBe(1);
  });
});
