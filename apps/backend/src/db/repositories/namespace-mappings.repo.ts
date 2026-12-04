import {
  NamespaceServerStatusUpdate,
  NamespaceToolOverridesUpdate,
  NamespaceToolPolicy,
  NamespaceToolStatusUpdate,
} from "@repo/zod-types";
import { and, eq, ne, sql } from "drizzle-orm";

import { db } from "../index";
import {
  mcpServersTable,
  namespaceServerMappingsTable,
  namespacesTable,
  namespaceToolMappingsTable,
} from "../schema";
import type { DbExecutor } from "./db-executor";
import type { WriteCaller } from "./write-caller";

/** Why an app alias was refused; the implementation maps each to a sentence. */
export type AppAliasRefusal =
  | "namespace_not_found"
  | "mount_not_found"
  | "alias_taken"
  | "alias_is_server_name";

export type AppAliasWriteResult =
  | { ok: true; previous: string | null; appAlias: string | null }
  | { ok: false; refusal: AppAliasRefusal };

export class NamespaceMappingsRepository {
  /**
   * Set or clear one mount's app alias (migration 0049), judged on rows locked
   * in this transaction (a savepoint of the caller's when it holds one).
   *
   * Under the namespace row's lock (FOR UPDATE), so two writers of the same
   * namespace serialize and each sees the other's committed alias:
   *   - the mount must exist;
   *   - no OTHER mount of the namespace may carry the alias (the database's
   *     UNIQUE also holds this; checking first gives a fixed refusal instead
   *     of a constraint error);
   *   - no OTHER server mounted in the namespace may be NAMED the alias,
   *     compared exactly, as the route resolves it: an alias equal to another
   *     server's name would make `<app>` ambiguous, which the route answers
   *     with its not-found.
   * The format is checked by the request schema and by the database's CHECK.
   */
  async setAppAlias(
    input: {
      namespaceUuid: string;
      serverUuid: string;
      appAlias: string | null;
    },
    executor?: DbExecutor,
  ): Promise<AppAliasWriteResult> {
    return await (executor ?? db).transaction(async (tx) => {
      const [namespace] = await tx
        .select({ uuid: namespacesTable.uuid })
        .from(namespacesTable)
        .where(eq(namespacesTable.uuid, input.namespaceUuid))
        .for("update");
      if (!namespace) return { ok: false, refusal: "namespace_not_found" };

      const match = and(
        eq(namespaceServerMappingsTable.namespace_uuid, input.namespaceUuid),
        eq(namespaceServerMappingsTable.mcp_server_uuid, input.serverUuid),
      );
      const [mount] = await tx
        .select({ app_alias: namespaceServerMappingsTable.app_alias })
        .from(namespaceServerMappingsTable)
        .where(match)
        .for("update");
      if (!mount) return { ok: false, refusal: "mount_not_found" };

      if (input.appAlias !== null) {
        const [aliasOwner] = await tx
          .select({ uuid: namespaceServerMappingsTable.mcp_server_uuid })
          .from(namespaceServerMappingsTable)
          .where(
            and(
              eq(
                namespaceServerMappingsTable.namespace_uuid,
                input.namespaceUuid,
              ),
              eq(namespaceServerMappingsTable.app_alias, input.appAlias),
              ne(
                namespaceServerMappingsTable.mcp_server_uuid,
                input.serverUuid,
              ),
            ),
          );
        if (aliasOwner) return { ok: false, refusal: "alias_taken" };

        const [nameOwner] = await tx
          .select({ uuid: mcpServersTable.uuid })
          .from(mcpServersTable)
          .innerJoin(
            namespaceServerMappingsTable,
            eq(
              mcpServersTable.uuid,
              namespaceServerMappingsTable.mcp_server_uuid,
            ),
          )
          .where(
            and(
              eq(
                namespaceServerMappingsTable.namespace_uuid,
                input.namespaceUuid,
              ),
              eq(mcpServersTable.name, input.appAlias),
              ne(mcpServersTable.uuid, input.serverUuid),
            ),
          );
        if (nameOwner) return { ok: false, refusal: "alias_is_server_name" };
      }

      await tx
        .update(namespaceServerMappingsTable)
        .set({ app_alias: input.appAlias })
        .where(match);
      return { ok: true, previous: mount.app_alias, appAlias: input.appAlias };
    });
  }

  async updateServerStatus(input: NamespaceServerStatusUpdate) {
    const [updatedMapping] = await db
      .update(namespaceServerMappingsTable)
      .set({
        status: input.status,
      })
      .where(
        and(
          eq(namespaceServerMappingsTable.namespace_uuid, input.namespaceUuid),
          eq(namespaceServerMappingsTable.mcp_server_uuid, input.serverUuid),
        ),
      )
      .returning();

    return updatedMapping;
  }

  async updateToolStatus(
    input: NamespaceToolStatusUpdate,
    // The caller's transaction when it holds one (an admin-plane write records
    // its audit row in the same transaction). Omitted, the pool is used.
    executor?: DbExecutor,
  ) {
    return (await this.updateToolStatusReportingPrevious(input, executor))
      ?.mapping;
  }

  /**
   * Set a tool's status and report the status it had, read FOR UPDATE in the
   * same transaction (a savepoint of the caller's when it holds one), so an
   * audit row can carry the before-state of exactly the write it describes.
   */
  async updateToolStatusReportingPrevious(
    input: NamespaceToolStatusUpdate,
    executor?: DbExecutor,
  ) {
    return await (executor ?? db).transaction(async (tx) => {
      const match = and(
        eq(namespaceToolMappingsTable.namespace_uuid, input.namespaceUuid),
        eq(namespaceToolMappingsTable.tool_uuid, input.toolUuid),
        eq(namespaceToolMappingsTable.mcp_server_uuid, input.serverUuid),
      );
      const [previous] = await tx
        .select({ status: namespaceToolMappingsTable.status })
        .from(namespaceToolMappingsTable)
        .where(match)
        .for("update");
      if (!previous) return undefined;
      const [mapping] = await tx
        .update(namespaceToolMappingsTable)
        .set({ status: input.status })
        .where(match)
        .returning();
      return mapping
        ? { mapping, previousStatus: previous.status as string }
        : undefined;
    });
  }

  async updateToolOverrides(input: NamespaceToolOverridesUpdate) {
    const [updatedMapping] = await db
      .update(namespaceToolMappingsTable)
      .set({
        override_name: input.overrideName,
        override_title: input.overrideTitle,
        override_description: input.overrideDescription,
        override_annotations: input.overrideAnnotations,
      })
      .where(
        and(
          eq(namespaceToolMappingsTable.namespace_uuid, input.namespaceUuid),
          eq(namespaceToolMappingsTable.tool_uuid, input.toolUuid),
          eq(namespaceToolMappingsTable.mcp_server_uuid, input.serverUuid),
        ),
      )
      .returning();

    return updatedMapping;
  }

  async findServerMapping(namespaceUuid: string, serverUuid: string) {
    const [mapping] = await db
      .select()
      .from(namespaceServerMappingsTable)
      .where(
        and(
          eq(namespaceServerMappingsTable.namespace_uuid, namespaceUuid),
          eq(namespaceServerMappingsTable.mcp_server_uuid, serverUuid),
        ),
      );

    return mapping;
  }

  /**
   * Find all namespace UUIDs that use a specific MCP server
   */
  async findNamespacesByServerUuid(serverUuid: string): Promise<string[]> {
    const mappings = await db
      .select({
        namespace_uuid: namespaceServerMappingsTable.namespace_uuid,
      })
      .from(namespaceServerMappingsTable)
      .where(eq(namespaceServerMappingsTable.mcp_server_uuid, serverUuid));

    return mappings.map((mapping) => mapping.namespace_uuid);
  }

  /**
   * Get all existing tool mappings for a namespace
   */
  async findToolMappingsByNamespace(namespaceUuid: string) {
    const mappings = await db
      .select()
      .from(namespaceToolMappingsTable)
      .where(eq(namespaceToolMappingsTable.namespace_uuid, namespaceUuid));

    return mappings;
  }

  async findToolMapping(
    namespaceUuid: string,
    toolUuid: string,
    serverUuid: string,
  ) {
    const [mapping] = await db
      .select()
      .from(namespaceToolMappingsTable)
      .where(
        and(
          eq(namespaceToolMappingsTable.namespace_uuid, namespaceUuid),
          eq(namespaceToolMappingsTable.tool_uuid, toolUuid),
          eq(namespaceToolMappingsTable.mcp_server_uuid, serverUuid),
        ),
      );

    return mapping;
  }

  /**
   * Bulk upsert namespace tool mappings for a namespace
   * Used when refreshing tools from MetaMCP connection
   *
   * What a write may do depends on the namespace's tool policy (migration
   * 0040), because the caller (refreshTools) sends every tool it saw as ACTIVE:
   *
   *   allow_all   unchanged: a new row takes the requested status (ACTIVE by
   *               default) and an existing row is set to it, so a refresh
   *               still switches an INACTIVE row back on. Kept as it was so
   *               the policy's arrival changes nothing for existing
   *               namespaces; a tool with no row is served there anyway.
   *   allowlist   a new row is created INACTIVE whatever status was asked
   *               for, and an existing row keeps its status. A refresh only
   *               records which tools exist; it never decides which are
   *               served. Without this, the provisioning refresh the
   *               platform's admin CLI runs would allowlist every tool it was
   *               sent, which is the default-allow behaviour the policy exists
   *               to remove. A tool joins the allowlist through
   *               updateToolStatus, an admin-gated, audited act.
   *
   * The policy is read FOR SHARE inside the same transaction as the write, and
   * setToolPolicy's UPDATE conflicts with that lock, so a flip and a refresh
   * serialize: the write never applies one policy's rule after the other
   * policy has taken effect.
   *
   * `caller` is who the refresh is made for. For an admin-plane key the policy
   * table above is cut down to its second half under BOTH policies: a row that
   * already exists is never touched (each keeps its status, however the
   * refresh was asked), and only rows that did not exist are
   * inserted, with the status the policy gives a new row. The result then
   * holds exactly the rows this call created. For a person nothing changes.
   *
   * @returns the written rows (a person: every upserted row; an admin-plane
   *   key: only the rows it inserted) and the policy the write followed
   *   (undefined when nothing was written)
   */
  async bulkUpsertNamespaceToolMappings(
    input: {
      namespaceUuid: string;
      toolMappings: Array<{
        toolUuid: string;
        serverUuid: string;
        status?: "ACTIVE" | "INACTIVE";
      }>;
    },
    caller: WriteCaller,
    // The caller's transaction when it holds one; the inner transaction is then
    // a savepoint of it and the share lock on the namespace row is held until
    // the outer transaction ends.
    executor?: DbExecutor,
  ): Promise<{
    mappings: Array<typeof namespaceToolMappingsTable.$inferSelect>;
    toolPolicy: NamespaceToolPolicy | undefined;
  }> {
    if (!input.toolMappings || input.toolMappings.length === 0) {
      return { mappings: [], toolPolicy: undefined };
    }

    return await (executor ?? db).transaction(async (tx) => {
      const [namespace] = await tx
        .select({ tool_policy: namespacesTable.tool_policy })
        .from(namespacesTable)
        .where(eq(namespacesTable.uuid, input.namespaceUuid))
        .for("share");

      if (!namespace) {
        throw new Error(`Namespace ${input.namespaceUuid} not found`);
      }

      // Anything other than 'allow_all' is treated as an allowlist, the
      // stricter reading, matching the filter middleware.
      const allowAll = namespace.tool_policy === "allow_all";

      const mappingsToInsert = input.toolMappings.map((mapping) => ({
        namespace_uuid: input.namespaceUuid,
        tool_uuid: mapping.toolUuid,
        mcp_server_uuid: mapping.serverUuid,
        status: allowAll
          ? ((mapping.status || "ACTIVE") as "ACTIVE" | "INACTIVE")
          : ("INACTIVE" as const),
      }));

      const target = [
        namespaceToolMappingsTable.namespace_uuid,
        namespaceToolMappingsTable.tool_uuid,
      ];
      const insert = tx
        .insert(namespaceToolMappingsTable)
        .values(mappingsToInsert);

      // An admin-plane key only inserts rows that are not there; a person's
      // refresh upserts: insert new ones and, on an existing row, update the
      // status only under allow_all (see the policy table above).
      const mappings =
        caller === "admin_plane"
          ? await insert.onConflictDoNothing({ target }).returning()
          : await insert
              .onConflictDoUpdate({
                target,
                set: allowAll
                  ? {
                      status: sql`excluded.status`,
                      mcp_server_uuid: sql`excluded.mcp_server_uuid`,
                    }
                  : { mcp_server_uuid: sql`excluded.mcp_server_uuid` },
              })
              .returning();

      return { mappings, toolPolicy: namespace.tool_policy };
    });
  }
}

export const namespaceMappingsRepository = new NamespaceMappingsRepository();
