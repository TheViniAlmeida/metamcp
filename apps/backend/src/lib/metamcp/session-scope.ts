import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  effectivePresentation,
  type SessionPresentation,
} from "./endpoint-presentation";

/**
 * Per-app sessions, the pure half: a session opened on
 * `/metamcp/<endpoint>/app/<app>/mcp` is SCOPED to one server of the
 * endpoint's namespace, and everything here says what that changes.
 *
 * Pure and database-free on purpose, like `endpoint-presentation.ts`:
 * `metamcp-proxy.ts` imports it and the proxy's suites mock no database. The
 * name-to-server resolution lives in
 * `metamcp-middleware/namespace-server-lookup.ts`.
 *
 * NO SCOPE MEANS TODAY'S BEHAVIOUR, exactly. Every function maps `undefined`
 * to the unscoped answer, so a session on the endpoint's own `/mcp` route takes
 * the code path it took before this module existed.
 */

/** The one server a scoped session serves. */
export interface SessionScope {
  readonly serverUuid: string;
}

/**
 * Whether two scopes are the same: both absent, or both naming the same
 * server. A session opened on the aggregate route is never served on an app
 * route, a session opened for one app is never served on another, and the
 * reverse of each.
 */
export function scopesMatch(
  a: SessionScope | undefined,
  b: SessionScope | undefined,
): boolean {
  return (a?.serverUuid ?? null) === (b?.serverUuid ?? null);
}

/**
 * The presentation a scoped session is served. A lean listing is served as
 * the full listing: the lean meta tools speak in the aggregate's
 * `<server>__<tool>` names, which a scoped session does not show (see
 * `scopedToolName`), and the catalog of one server is what the lean listing
 * exists to avoid only at namespace scale. Title, instructions and the
 * output-schema trim are unaffected. Unscoped: the input, unchanged.
 */
export function presentationForScope(
  presentation: SessionPresentation | undefined,
  scope: SessionScope | undefined,
): SessionPresentation | undefined {
  if (scope === undefined || presentation?.toolListing !== "lean") {
    return presentation;
  }
  return effectivePresentation({ ...presentation, toolListing: "full" });
}

/**
 * The name a scoped session lists a tool under: the aggregate name without
 * its `<server>__` prefix. Every tool of a scoped listing comes from the one
 * server, so the prefix carries nothing, and a client already groups the
 * tools under the name the user gave the connection. Everything up to the
 * FIRST `__` is the prefix, as in `parseToolName`: a backend tool whose own
 * name contains `__` keeps it.
 */
export function scopedToolName(aggregateName: string): string {
  const separator = aggregateName.indexOf("__");
  return separator === -1 ? aggregateName : aggregateName.slice(separator + 2);
}

/** A listed tool under its scoped name; the argument is not modified. */
export function withScopedName(tool: Tool): Tool {
  return { ...tool, name: scopedToolName(tool.name) };
}

/**
 * The aggregate name a scoped call is routed and judged under:
 * `<prefix>__<name>`, where `prefix` is the sanitized name of the scoped
 * server as it is now. Always prepended, never guessed: a name the client
 * sends already prefixed is a different tool name (a backend tool may itself
 * start with `<server>__`), so it is routed as written after the prefix and
 * normally answers Unknown tool.
 */
export function aggregateToolName(prefix: string, scopedName: string): string {
  return `${prefix}__${scopedName}`;
}

/**
 * What a session persists in `mcp_sessions.init_params` so lazy recovery
 * restores its scope, merged beside the presentation pin. Every session this
 * build creates carries an explicit marker:
 *   - `{ scope: { v: 1, kind: "endpoint" } }` for a session on the endpoint's
 *     own route;
 *   - `{ scope: { v: 1, kind: "app", server } }` for a per-app session.
 * The marker is what lets recovery tell a session that was opened on the
 * endpoint's route from a per-app row whose pin is missing or damaged. A row
 * with no `scope` key at all is a row written before this module existed,
 * and every such row was an endpoint session.
 */
export function scopeToInitParams(
  scope: SessionScope | undefined,
): Record<string, unknown> {
  if (scope === undefined) return { scope: { v: 1, kind: "endpoint" } };
  return { scope: { v: 1, kind: "app", server: scope.serverUuid } };
}

const ScopePinSchema = z.discriminatedUnion("kind", [
  z.strictObject({ v: z.literal(1), kind: z.literal("endpoint") }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("app"),
    server: z.string().uuid(),
  }),
]);

/**
 * The scope a persisted session pinned.
 *
 * FAILS CLOSED, unlike the presentation pin. A presentation pin that cannot be
 * read recovers the session as the default listing, which is the safe
 * direction for a presentation. Read the same way, an unreadable scope pin
 * would recover a session opened for ONE server as the whole namespace. So:
 *   - `init_params` that is not a plain JSON object (`null`, an array, a
 *     string, a number): `{ ok: false }`. The column is written only as an
 *     object, so anything else is damage, and damage is never read as "no
 *     scope";
 *   - an object with no own `scope` key: `{ ok: true, scope: undefined }`, a
 *     legacy endpoint session (written before the marker existed);
 *   - an exact version 1 `endpoint` marker: `{ ok: true, scope: undefined }`;
 *   - an exact version 1 `app` pin: `{ ok: true, scope }`;
 *   - anything else under `scope`: `{ ok: false }`.
 * The caller refuses to recover on `{ ok: false }`, on every route, and the
 * client re-initializes.
 */
export function scopeFromInitParams(
  raw: unknown,
): { ok: true; scope: SessionScope | undefined } | { ok: false } {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    return { ok: false };
  }
  // Own property only: `scope` must not be read off a prototype.
  if (!Object.prototype.hasOwnProperty.call(raw, "scope")) {
    return { ok: true, scope: undefined };
  }
  const pin = ScopePinSchema.safeParse((raw as Record<string, unknown>).scope);
  if (!pin.success) return { ok: false };
  if (pin.data.kind === "endpoint") return { ok: true, scope: undefined };
  return { ok: true, scope: { serverUuid: pin.data.server.toLowerCase() } };
}
