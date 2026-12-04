import { APP_ALIAS_PATTERN } from "@repo/zod-types";

/**
 * The per-app route `/metamcp/<endpoint>/app/<app>/mcp`: one server of the
 * endpoint's namespace, reached by the mount's app alias or by the server's
 * own name, with the endpoint's own credentials.
 */

/** The URL a client connects to for one server of one endpoint. */
export function appRouteUrl(
  appUrl: string,
  endpointName: string,
  app: string,
): string {
  const base = appUrl.replace(/\/+$/, "");
  return `${base}/metamcp/${encodeURIComponent(endpointName)}/app/${encodeURIComponent(app)}/mcp`;
}

/** The segment a server is best reached by: its alias, else its name. */
export function appSegmentFor(server: {
  name: string;
  app_alias?: string | null;
}): string {
  return server.app_alias ? server.app_alias : server.name;
}

export type AppAliasInput =
  | { ok: true; value: string | null }
  | { ok: false; reason: "invalid" | "server_name" };

/**
 * Normalize what an administrator typed in the alias field: surrounding
 * whitespace is dropped, an empty field clears the alias, anything else must
 * match the stored format, and an alias equal to the name of ANOTHER server of
 * the namespace is refused up front. The backend applies the same rules (and
 * the database the format); this only spares a round trip.
 */
export function parseAppAliasInput(
  raw: string,
  otherServerNames: readonly string[],
): AppAliasInput {
  const value = raw.trim();
  if (value === "") return { ok: true, value: null };
  if (!APP_ALIAS_PATTERN.test(value)) return { ok: false, reason: "invalid" };
  if (otherServerNames.includes(value)) {
    return { ok: false, reason: "server_name" };
  }
  return { ok: true, value };
}
