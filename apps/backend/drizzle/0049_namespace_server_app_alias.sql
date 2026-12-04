-- namespace_server_mappings.app_alias: an optional, URL-safe name for one
-- mounted server, used by the per-app Streamable HTTP route
-- `/metamcp/<endpoint>/app/<app>/mcp`.
--
-- WHAT THE ROUTE DOES. It serves ONE server of the endpoint's namespace,
-- through the same authentication, rate limit and tool filter as the
-- endpoint's own `/mcp` route. `<app>` resolves, inside the namespace only, to
-- the server whose mapping row carries that alias, or else to the server with
-- that exact name. The alias exists because a server name can be long or
-- carry characters a person would rather not put in a client's URL; it is
-- optional, and a server with no alias is still reachable by its name.
--
-- WHY ON THE MAPPING ROW. The same server can be mounted in several
-- namespaces, and each namespace's administrator names it for that namespace:
-- the alias belongs to the (namespace, server) pair, not to the server.
--
-- WHAT THE DATABASE ENFORCES:
--   - the format, `^[a-z0-9][a-z0-9-]{0,62}$`: lowercase letters, digits and
--     hyphens, starting with a letter or digit, at most 63 characters. Every
--     value is a single URL path segment that needs no escaping, cannot be a
--     dot segment, and reads the same in any case-insensitive client;
--   - uniqueness within a namespace (NULLs are distinct, so any number of
--     servers may have no alias).
-- WHAT THE APPLICATION ENFORCES, under the namespace row's lock: an alias may
-- not equal the name of ANOTHER server mounted in the same namespace. That is
-- a cross-table rule a constraint cannot hold, and a later rename or mount can
-- still produce it, so the route treats an alias and a name that point at two
-- different servers as ambiguous and answers its uniform 404 (fail closed).
--
-- Rollback. Additive and harmless to leave applied: every existing row reads
-- NULL (no alias, today's behaviour), and an image from before this migration
-- neither reads nor writes the column.

ALTER TABLE "namespace_server_mappings" ADD COLUMN IF NOT EXISTS "app_alias" text;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'namespace_server_mappings_app_alias_format_check'
      AND conrelid = '"namespace_server_mappings"'::regclass
  ) THEN
    ALTER TABLE "namespace_server_mappings"
      ADD CONSTRAINT "namespace_server_mappings_app_alias_format_check"
      CHECK ("app_alias" IS NULL OR "app_alias" ~ '^[a-z0-9][a-z0-9-]{0,62}$');
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'namespace_server_mappings_app_alias_unique_idx'
      AND conrelid = '"namespace_server_mappings"'::regclass
  ) THEN
    ALTER TABLE "namespace_server_mappings"
      ADD CONSTRAINT "namespace_server_mappings_app_alias_unique_idx"
      UNIQUE ("namespace_uuid", "app_alias");
  END IF;
END $$;
