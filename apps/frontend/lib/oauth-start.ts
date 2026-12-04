import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import { SESSION_KEYS } from "./constants";
import { confirmOAuthAttemptAccess } from "./oauth-attempt-guard";
import { createStrictOAuthProvider } from "./oauth-provider";
import { toSafeInternalPath } from "./safe-redirect";

/**
 * The start of the Inspector's browser OAuth flow against an upstream MCP
 * server, on its own document.
 *
 * WHY A SEPARATE DOCUMENT. Before it redirects, the SDK's `auth()` fetches the
 * upstream's protected-resource metadata and its authorization server's
 * metadata and registers a client (DCR), all from the browser and all on
 * another origin. The app-wide policy is `connect-src 'self'`
 * (lib/security-headers); only the /fe-oauth documents add `https:`
 * (lib/middleware-bypass CSP_ONLY_PREFIXES). A Content-Security-Policy belongs
 * to the document that was loaded, and the server and Inspector pages are
 * usually reached by client-side navigation, so widening their policy by route
 * would not hold. hooks/useConnection therefore records the attempt here and
 * does a full document load of OAUTH_START_PATH, whose page calls
 * runPendingOAuthStart; the existing /fe-oauth/callback finishes the flow.
 *
 * The start page takes no URL parameter. The server it authorizes against
 * comes only from this tab's sessionStorage, written by the page that hit the
 * 401, so a crafted link cannot make it start a flow against a server of the
 * linker's choosing. The record is removed as soon as it is read: one record,
 * one attempt. Before the SDK is called at all, the tab must still have an
 * administrator session and access to that server (lib/oauth-attempt-guard),
 * and the SDK then runs with the strict provider (lib/oauth-provider
 * createStrictOAuthProvider), which keeps every credential in the database and
 * fails closed if access is lost mid-flow.
 */
export const OAUTH_START_PATH = "/fe-oauth/start";

const PENDING_KEY = "mcp_oauth_start";
const AUTHORIZED_RETURN_KEY = "mcp_oauth_authorized_return";

export interface PendingOAuthStart {
  serverUrl: string;
  mcpServerUuid: string;
  /** Same-origin path of the page that hit the 401. */
  returnTo: string;
}

export function savePendingOAuthStart(pending: PendingOAuthStart): void {
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
}

function takePendingOAuthStart(): PendingOAuthStart | null {
  const raw = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingOAuthStart>;
    if (
      typeof value.serverUrl !== "string" ||
      !value.serverUrl ||
      typeof value.mcpServerUuid !== "string" ||
      !value.mcpServerUuid ||
      typeof value.returnTo !== "string"
    ) {
      return null;
    }
    return value as PendingOAuthStart;
  } catch {
    return null;
  }
}

/**
 * True once, after runPendingOAuthStart came back AUTHORIZED for this server
 * (stored tokens were enough, no redirect). The page it returned to uses it to
 * stop a second trip to the start page when the upstream still refuses.
 */
export function consumeAuthorizedReturn(mcpServerUuid: string): boolean {
  if (typeof sessionStorage === "undefined") return false;
  const marked = sessionStorage.getItem(AUTHORIZED_RETURN_KEY);
  sessionStorage.removeItem(AUTHORIZED_RETURN_KEY);
  return marked === mcpServerUuid;
}

export type OAuthStartOutcome =
  | { kind: "redirected" }
  | { kind: "authorized"; returnTo: string }
  | {
      kind: "refused";
      reason: "no-pending-attempt" | "not-admin" | "no-access";
    };

/**
 * Run `auth()` for the attempt this tab recorded. Throws when the SDK does
 * (discovery, registration or the authorization server's metadata failed);
 * the page shows an error and a link back.
 */
export async function runPendingOAuthStart(): Promise<OAuthStartOutcome> {
  const pending = takePendingOAuthStart();
  if (!pending) {
    return { kind: "refused", reason: "no-pending-attempt" };
  }
  const access = await confirmOAuthAttemptAccess(
    pending.mcpServerUuid,
    pending.serverUrl,
  );
  if (access !== "allowed") {
    return { kind: "refused", reason: access };
  }
  // The callback reads these two to find the attempt again.
  sessionStorage.setItem(SESSION_KEYS.SERVER_URL, pending.serverUrl);
  sessionStorage.setItem(SESSION_KEYS.MCP_SERVER_UUID, pending.mcpServerUuid);

  const result = await auth(createStrictOAuthProvider(pending.mcpServerUuid), {
    serverUrl: pending.serverUrl,
  });
  const returnTo = toSafeInternalPath(pending.returnTo, "/mcp-servers");
  if (result === "AUTHORIZED") {
    sessionStorage.setItem(AUTHORIZED_RETURN_KEY, pending.mcpServerUuid);
    return { kind: "authorized", returnTo };
  }
  return { kind: "redirected" };
}
