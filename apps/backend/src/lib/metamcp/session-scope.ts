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
 * Longest `<app>` segment the route resolves. Server names have no length
 * limit in the schema; this only bounds the lookup a request can ask for. A
 * longer segment is answered with the same not-found as a miss.
 */
export const APP_SEGMENT_MAX_LENGTH = 200;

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
 * restores its scope. `{}` for an unscoped session, exactly what it persisted
 * before this module existed. Merged beside the presentation pin.
 */
export function scopeToInitParams(
  scope: SessionScope | undefined,
): Record<string, unknown> {
  if (scope === undefined) return {};
  return { scope: { v: 1, server: scope.serverUuid } };
}

const ScopePinSchema = z.strictObject({
  v: z.literal(1),
  server: z.string().uuid(),
});

/**
 * The scope a persisted session pinned.
 *
 * FAILS CLOSED, unlike the presentation pin. A presentation pin that cannot be
 * read recovers the session as the default listing, which is the safe
 * direction for a presentation. Read the same way, an unreadable scope pin
 * would recover a session opened for ONE server as the whole namespace. So:
 *   - no `scope` key at all: `{ ok: true, scope: undefined }` (an unscoped
 *     session, every row written before this module existed);
 *   - a `scope` key that is exactly a version 1 pin: `{ ok: true, scope }`;
 *   - anything else under `scope`: `{ ok: false }`, and the caller refuses to
 *     recover the session (the client re-initializes).
 */
export function scopeFromInitParams(
  raw: unknown,
): { ok: true; scope: SessionScope | undefined } | { ok: false } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: true, scope: undefined };
  }
  // Own property only: `scope` must not be read off a prototype.
  if (!Object.prototype.hasOwnProperty.call(raw, "scope")) {
    return { ok: true, scope: undefined };
  }
  const pin = ScopePinSchema.safeParse((raw as Record<string, unknown>).scope);
  if (!pin.success) return { ok: false };
  return { ok: true, scope: { serverUuid: pin.data.server.toLowerCase() } };
}
