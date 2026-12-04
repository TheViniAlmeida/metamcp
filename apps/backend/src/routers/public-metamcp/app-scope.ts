import express from "express";

import { describeDbError } from "@/lib/db-error-summary";
import type { ApiKeyAuthenticatedRequest } from "@/middleware/api-key-oauth.middleware";
import { sendEndpointNotFound } from "@/middleware/endpoint-not-found";
import logger from "@/utils/logger";

import { resolveNamespaceApp } from "../../lib/metamcp/metamcp-middleware/namespace-server-lookup";
import {
  APP_SEGMENT_MAX_LENGTH,
  type SessionScope,
} from "../../lib/metamcp/session-scope";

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
 * The one answer for every `<app>` that does not resolve to a single ACTIVE
 * mount of this endpoint's namespace: unknown, a server mounted only in
 * another namespace, an INACTIVE mount, an ambiguous name, a segment that is
 * too long. It is the not-found an authenticated caller gets for an endpoint
 * that does not exist (`sendEndpointNotFound`), for the endpoint in the URL,
 * and it echoes nothing of `<app>`, so the cases cannot be told apart.
 */
export function sendAppNotFound(
  req: express.Request,
  res: express.Response,
): void {
  sendEndpointNotFound(res, String(req.params.endpoint_name ?? ""));
}

export function createResolveAppScope(
  resolve: typeof resolveNamespaceApp = resolveNamespaceApp,
): express.RequestHandler {
  return async (req, res, next) => {
    const appName = req.params.app_name;
    if (appName === undefined) return next();
    const authReq = req as AppScopedRequest;
    if (typeof appName !== "string" || appName.length === 0) {
      return sendAppNotFound(req, res);
    }
    if (appName.length > APP_SEGMENT_MAX_LENGTH) {
      return sendAppNotFound(req, res);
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
      return sendAppNotFound(req, res);
    }
    authReq.appScope = { serverUuid };
    next();
  };
}

export const resolveAppScope = createResolveAppScope();
