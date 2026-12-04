import express from "express";

import { describeDbError } from "@/lib/db-error-summary";
import type { ApiKeyAuthenticatedRequest } from "@/middleware/api-key-oauth.middleware";
import logger from "@/utils/logger";

import { resolveNamespaceApp } from "../../lib/metamcp/metamcp-middleware/namespace-server-lookup";
import type { SessionScope } from "../../lib/metamcp/session-scope";

/**
 * The per-app route: `/metamcp/<endpoint>/app/<app>/mcp`.
 *
 * Same handlers as `/metamcp/<endpoint>/mcp`, behind the same
 * `lookupEndpoint` -> `authenticateApiKey` -> `rateLimitMiddleware` chain, plus
 * this middleware LAST: it runs only for a request that has already proved a
 * credential this endpoint accepts (key scope, OAuth owner or group, IP
 * policy), so an unauthenticated caller can never use it to ask which apps an
 * endpoint has. On the endpoint's own route it does nothing.
 */
export const APP_ROUTE_PATH = "/:endpoint_name/app/:app_name/mcp";

/** A request on the per-app route, after `resolveAppScope`. */
export interface AppScopedRequest extends ApiKeyAuthenticatedRequest {
  appScope?: SessionScope;
}

/**
 * The ONE answer, once the caller has authenticated, for every `<app>` that
 * does not resolve to a single ACTIVE mount of this endpoint's namespace:
 * unknown, mounted only in another namespace, an INACTIVE mount, an
 * ambiguous name. Constant: fixed status and body, no timestamp, nothing of
 * the request echoed, so those cases are byte-identical to each other.
 *
 * An endpoint that does not exist never reaches this: `lookupEndpoint` and
 * `authenticateApiKey` answer it exactly as they do on the endpoint's own
 * route (the anti-enumeration 401), because the per-app route runs the same
 * chain unchanged.
 */
export const APP_NOT_FOUND_BODY = Object.freeze({
  error: "not_found",
  message: "No such app on this endpoint.",
});

export function sendAppNotFound(res: express.Response): void {
  res.status(404).json(APP_NOT_FOUND_BODY);
}

export function createResolveAppScope(
  resolve: typeof resolveNamespaceApp = resolveNamespaceApp,
): express.RequestHandler {
  return async (req, res, next) => {
    const appName = req.params.app_name;
    if (appName === undefined) return next();
    const authReq = req as AppScopedRequest;
    // No length limit of its own: server names have none in the schema
    // (`^[a-zA-Z0-9_-]+$`, any length), and Node's request-header limit
    // (16 KiB by default, request line included) already bounds the segment.
    if (typeof appName !== "string" || appName.length === 0) {
      return sendAppNotFound(res);
    }
    let serverUuid: string | undefined;
    try {
      serverUuid = await resolve(authReq.namespaceUuid, appName);
    } catch (error) {
      logger.error(
        "Could not resolve the app of a per-app MCP request:",
        describeDbError(error),
      );
      return next(error);
    }
    if (serverUuid === undefined) {
      // The name stays out of this line: it is caller-chosen text.
      logger.info(
        `Per-app request on endpoint ${authReq.endpointName} named no single active server; answering not found.`,
      );
      return sendAppNotFound(res);
    }
    authReq.appScope = { serverUuid };
    next();
  };
}

export const resolveAppScope = createResolveAppScope();
