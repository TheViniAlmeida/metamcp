/**
 * Migration 0049, `namespace_server_mappings.app_alias`, proven two ways.
 *
 * Layer 1 (always runs): the migration SQL, the drizzle journal and the
 * schema.ts mirror. A journal entry whose `when` does not out-rank the
 * previous maximum is SILENTLY SKIPPED by drizzle, so the ordering is a test.
 *
 * Layer 2 (opt-in via TEST_DATABASE_URL): what the DATABASE refuses, against a
 * real Postgres migrated from zero:
 *   - every existing and new row reads NULL (the deploy is inert);
 *   - the CHECK refuses anything outside `^[a-z0-9][a-z0-9-]{0,62}$`;
 *   - one alias per namespace, any number of NULLs, and the same alias in two
 *     namespaces.
 *
 * GATING: opt-in via TEST_DATABASE_URL, never DATABASE_URL, because this suite
 * TRUNCATEs. Run it against a throwaway database:
 *
 *   cd apps/backend
 *   DATABASE_URL=postgres://.../metamcp_test npx drizzle-kit migrate
 *   TEST_DATABASE_URL=postgres://.../metamcp_test \
 *     npx vitest run src/db/repositories/namespace-app-alias-migration.integration.test.ts
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { INTEGRATION_DB_LOCK_KEY } from "./integration-db-lock";

const MIGRATION_TAG = "0049_namespace_server_app_alias";
const MIGRATION_PATH = path.resolve(
  __dirname,
  `../../../drizzle/${MIGRATION_TAG}.sql`,
);
const JOURNAL_PATH = path.resolve(
  __dirname,
  "../../../drizzle/meta/_journal.json",
);
const SCHEMA_PATH = path.resolve(__dirname, "../schema.ts");

/** 0048's journal `when`; 0049 must be strictly above it. */
const PRIOR_MAX_WHEN = 1788566400000;

describe("migration 0049: the DDL that adds the app alias", () => {
  const raw = readFileSync(MIGRATION_PATH, "utf8");
  const sql = raw
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

  it("adds a nullable column idempotently (deploy is inert)", () => {
    expect(sql).toContain(
      `ALTER TABLE "namespace_server_mappings" ADD COLUMN IF NOT EXISTS "app_alias" text;`,
    );
    expect(sql).not.toMatch(/app_alias" text NOT NULL/);
  });

  it("guards the format CHECK and the per-namespace UNIQUE with DO blocks", () => {
    expect(sql).toContain(
      "conname = 'namespace_server_mappings_app_alias_format_check'",
    );
    expect(sql).toContain(
      `CHECK ("app_alias" IS NULL OR "app_alias" ~ '^[a-z0-9][a-z0-9-]{0,62}$')`,
    );
    expect(sql).toContain(
      "conname = 'namespace_server_mappings_app_alias_unique_idx'",
    );
    expect(sql).toContain(`UNIQUE ("namespace_uuid", "app_alias")`);
    expect((sql.match(/DO \$\$/g) ?? []).length).toBe(2);
  });
});

describe("drizzle journal ordering for 0049", () => {
  const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as {
    entries: { idx: number; when: number; tag: string }[];
  };

  it("registers 0049 as idx 49 with the migration's file name as its tag", () => {
    const entry = journal.entries.find((e) => e.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    expect(entry?.idx).toBe(49);
  });

  it("has a `when` STRICTLY GREATER than every earlier entry", () => {
    const entry = journal.entries.find((e) => e.tag === MIGRATION_TAG);
    const when = entry?.when ?? Number.NEGATIVE_INFINITY;
    const earlier = journal.entries.filter(
      (e) => entry !== undefined && e.idx < entry.idx,
    );
    expect(when).toBeGreaterThan(Math.max(...earlier.map((e) => e.when)));
    expect(when).toBeGreaterThan(PRIOR_MAX_WHEN);
  });
});

describe("schema.ts mirror, so `drizzle-kit generate` re-adds nothing", () => {
  const schema = readFileSync(SCHEMA_PATH, "utf8");

  it("declares the nullable column and mirrors both constraints by name", () => {
    expect(schema).toContain('app_alias: text("app_alias"),');
    expect(schema).toContain(
      '"namespace_server_mappings_app_alias_unique_idx"',
    );
    expect(schema).toContain(
      '"namespace_server_mappings_app_alias_format_check"',
    );
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = describe.skipIf(!TEST_DATABASE_URL);

type Db = Awaited<typeof import("../index")>["db"];
type Pool = Awaited<typeof import("../index")>["pool"];

let db: Db;
let pool: Pool;

const NS_A = "71000000-0000-4000-8000-00000000000a";
const NS_B = "71000000-0000-4000-8000-00000000000b";
const SRV_1 = "81000000-0000-4000-8000-000000000001";
const SRV_2 = "81000000-0000-4000-8000-000000000002";

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  ({ db, pool } = await import("../index"));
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

async function seed() {
  await truncate();
  await db.execute(
    `INSERT INTO namespaces (uuid, name) VALUES ('${NS_A}', 'alias-ns-a'), ('${NS_B}', 'alias-ns-b')` as never,
  );
  await db.execute(
    `INSERT INTO mcp_servers (uuid, name, type, command) VALUES ('${SRV_1}', 'Alias-One', 'STDIO', 'true'), ('${SRV_2}', 'Alias-Two', 'STDIO', 'true')` as never,
  );
  await db.execute(
    `INSERT INTO namespace_server_mappings (namespace_uuid, mcp_server_uuid) VALUES ('${NS_A}', '${SRV_1}'), ('${NS_A}', '${SRV_2}'), ('${NS_B}', '${SRV_1}')` as never,
  );
}

async function setAlias(
  ns: string,
  server: string,
  alias: string | null,
): Promise<void> {
  await db.execute(
    (alias === null
      ? `UPDATE namespace_server_mappings SET app_alias = NULL WHERE namespace_uuid = '${ns}' AND mcp_server_uuid = '${server}'`
      : `UPDATE namespace_server_mappings SET app_alias = '${alias}' WHERE namespace_uuid = '${ns}' AND mcp_server_uuid = '${server}'`) as never,
  );
}

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const cause = (error as { cause?: { code?: string }; code?: string }).cause;
    return cause?.code ?? (error as { code?: string }).code ?? "unknown";
  }
}

describeIfDb("migration 0049 on a real database", () => {
  beforeEach(seed);

  it("reads NULL on every row it did not write", async () => {
    const result = await db.execute(
      `SELECT count(*)::int AS n FROM namespace_server_mappings WHERE app_alias IS NOT NULL` as never,
    );
    expect((result.rows[0] as { n: number }).n).toBe(0);
  });

  it.each([
    "UPPER",
    "-leading-hyphen",
    "has_underscore",
    "has.dot",
    "has space",
    "",
    "a".repeat(64),
    "ünicode",
  ])("the CHECK refuses %j (23514)", async (value) => {
    expect(await sqlState(() => setAlias(NS_A, SRV_1, value))).toBe("23514");
  });

  it.each(["a", "gw-personal", "0x", "a".repeat(63), "trailing-"])(
    "the CHECK accepts %j",
    async (value) => {
      expect(await sqlState(() => setAlias(NS_A, SRV_1, value))).toBeNull();
    },
  );

  it("refuses a second server with the same alias in one namespace (23505)", async () => {
    await setAlias(NS_A, SRV_1, "shared");
    expect(await sqlState(() => setAlias(NS_A, SRV_2, "shared"))).toBe("23505");
  });

  it("allows the same alias in two namespaces and any number of NULLs", async () => {
    await setAlias(NS_A, SRV_1, "shared");
    expect(await sqlState(() => setAlias(NS_B, SRV_1, "shared"))).toBeNull();
    await setAlias(NS_A, SRV_1, null);
    await setAlias(NS_A, SRV_2, null);
    const result = await db.execute(
      `SELECT count(*)::int AS n FROM namespace_server_mappings WHERE namespace_uuid = '${NS_A}' AND app_alias IS NULL` as never,
    );
    expect((result.rows[0] as { n: number }).n).toBe(2);
  });
});
