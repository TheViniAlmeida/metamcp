import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import { getServerSpecificKey, SESSION_KEYS } from "./constants";
import { confirmOAuthAttemptAccess } from "./oauth-attempt-guard";
import { createStrictOAuthProvider } from "./oauth-provider";

/**
 * The /fe-oauth/callback flow: exchange the authorization code, then persist
 * the OAuth session the Inspector started for an upstream MCP server. Nothing
 * reaches the SDK until the tab is confirmed to hold a session and access to
 * that server (lib/oauth-attempt-guard).
 *
 * It lives here rather than in components/OAuthCallback so a test can drive
 * the real code. `auth()` here talks to an authorization server from the
 * browser: it is where a stored client_secret would have been sent to a changed
 * authorization server (GHSA-6qxp-vccf-f47h), and the issuer binding has to
 * hold here. The page used to be served with no Content-Security-Policy; the
 * middleware now gives it the same nonce policy as every other page
 * (middleware.ts, lib/middleware-bypass CSP_ONLY_PREFIXES), widened only by
 * `connect-src https:` so this exchange can reach the authorization server;
 * the flow starts the same way on /fe-oauth/start (lib/oauth-start). The
 * issuer binding does not rely on it.
 *
 * Resolves to the path to navigate to. Throws when the exchange fails,
 * including when the stored client information is bound to a different
 * authorization server than the one the MCP server now advertises (the SDK
 * refuses to exchange the code rather than send it there), and when the
 * session could not be saved; the caller logs that and falls back to the
 * server list.
 *
 * Success is declared only after `oauth.upsert` answers `success: true` for
 * the new tokens. The tRPC procedure reports its own failures as a RESOLVED
 * `{ success: false }` reply, not a rejection; the strict provider turns that
 * reply into a thrown error inside the SDK's own `saveTokens` call, before the
 * SDK reports AUTHORIZED. (A failed save used to be followed by a redirect to
 * the server's detail page as if it had worked.) On any terminal failure the tab's
 * attempt data (the code verifier, the registration and the tokens it holds
 * for this flow) is cleared, since the authorization code is spent or refused
 * and that data is not usable for a retry.
 */
export async function completeOAuthCallback(search: string): Promise<string> {
  const params = new URLSearchParams(search);
  const code = params.get("code");
  const serverUrl = sessionStorage.getItem(SESSION_KEYS.SERVER_URL);
  const mcpServerUuid = sessionStorage.getItem(SESSION_KEYS.MCP_SERVER_UUID);

  if (!code || !serverUrl || !mcpServerUuid) {
    console.error("Missing required OAuth parameters");
    clearAttemptData(serverUrl);
    return "/mcp-servers";
  }

  try {
    // Before the SDK: no session or no access to this server refuses the code
    // outright, with no fallback to this tab's stored registration (see
    // lib/oauth-attempt-guard).
    if (
      (await confirmOAuthAttemptAccess(mcpServerUuid, serverUrl)) !== "allowed"
    ) {
      throw new Error("The OAuth attempt is not allowed for this session.");
    }
    return await exchangeAndSave(code, serverUrl, mcpServerUuid);
  } catch (error) {
    clearAttemptData(serverUrl);
    throw error;
  }
}

/** Remove what this tab holds for the OAuth attempt, keyed by server URL. */
function clearAttemptData(serverUrl: string | null): void {
  if (serverUrl) {
    for (const base of [
      SESSION_KEYS.CLIENT_INFORMATION,
      SESSION_KEYS.TOKENS,
      SESSION_KEYS.CODE_VERIFIER,
    ]) {
      sessionStorage.removeItem(getServerSpecificKey(base, serverUrl));
    }
  }
  sessionStorage.removeItem(SESSION_KEYS.SERVER_URL);
  sessionStorage.removeItem(SESSION_KEYS.MCP_SERVER_UUID);
}

async function exchangeAndSave(
  code: string,
  serverUrl: string,
  mcpServerUuid: string,
): Promise<string> {
  // The strict provider reads the registration and the verifier from the
  // database and writes the new tokens there itself, throwing if any of that
  // is refused (lib/oauth-provider createStrictOAuthProvider). The SDK returns
  // AUTHORIZED from a code exchange only after that write, so success means the
  // tokens are stored. Nothing is read back from sessionStorage and nothing
  // else is written afterwards: the stored client information is never
  // overwritten by a tab's older copy.
  const result = await auth(createStrictOAuthProvider(mcpServerUuid), {
    serverUrl,
    authorizationCode: code,
  });

  if (result !== "AUTHORIZED") {
    throw new Error(
      `Expected to be authorized after providing auth code, got: ${result}`,
    );
  }

  // Saved: clean up session storage
  clearAttemptData(serverUrl);

  // Redirect back to the MCP server detail page
  return `/mcp-servers/${mcpServerUuid}`;
}
