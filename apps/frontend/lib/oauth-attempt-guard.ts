import { authClient } from "./auth-client";
import { vanillaTrpcClient } from "./trpc";

/**
 * Whether this tab may run the Inspector's upstream OAuth flow for a server,
 * checked on /fe-oauth/start and /fe-oauth/callback BEFORE anything reaches the
 * SDK, so a refusal costs no network request to the upstream.
 *
 * Neither page is behind the middleware's session check (they read their state
 * from sessionStorage and must not be locale-redirected). Every check must pass
 * and any failure refuses:
 *  - a current session (better-auth `get-session` returns a user);
 *  - the administrator role. The flow stores the upstream credentials through
 *    `oauth.get` / `oauth.upsert`, which are admin-only (a server-config
 *    surface), so for anyone else it could only fail later; it is refused here
 *    with its own message instead;
 *  - the server row read through `mcpServers.get`, answering `success` for this
 *    exact uuid, and for this URL when the reply carries it.
 *
 * Access lost after this point is handled by the strict provider, which fails
 * closed on any refused read or write.
 */
export type OAuthAttemptAccess = "allowed" | "not-admin" | "no-access";

export async function confirmOAuthAttemptAccess(
  mcpServerUuid: string,
  serverUrl: string,
): Promise<OAuthAttemptAccess> {
  try {
    const session = await authClient.getSession();
    const user = session?.data?.user as
      | { id?: unknown; role?: unknown }
      | undefined;
    if (typeof user?.id !== "string" || !user.id) return "no-access";
    if (user.role !== "admin") return "not-admin";

    const reply = await vanillaTrpcClient.frontend.mcpServers.get.query({
      uuid: mcpServerUuid,
    });
    if (!reply?.success || reply.data?.uuid !== mcpServerUuid) {
      return "no-access";
    }
    const url = (reply.data as { url?: unknown }).url;
    if (typeof url === "string" && url !== serverUrl) return "no-access";
    return "allowed";
  } catch {
    return "no-access";
  }
}

/**
 * Log an OAuth page failure without its text. An SDK error can carry the
 * upstream authorization server's `error_description` or a raw HTTP body
 * (`parseErrorResponse` in sdk/client/auth.js), so only a fixed message, the
 * error's class name and an OAuth error code (both checked against a tight
 * alphabet) are written.
 */
export function logOAuthFailure(stage: "start" | "callback", error: unknown) {
  const name =
    error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name)
      ? error.name
      : "unknown";
  const rawCode = (error as { errorCode?: unknown } | null)?.errorCode;
  const code =
    typeof rawCode === "string" && /^[a-z_]{1,40}$/.test(rawCode)
      ? ` (${rawCode})`
      : "";
  console.error(`OAuth ${stage} failed: ${name}${code}`);
}
