import type express from "express";

/**
 * The not-found an AUTHENTICATED caller gets for an endpoint name that does not
 * exist. Shared with the per-app route (`routers/public-metamcp/app-scope.ts`),
 * which answers every `<app>` that does not resolve with exactly this response
 * for the endpoint it was asked on, so an unknown app, an inactive one and one
 * mounted elsewhere read the same as an endpoint that is not there.
 */
export function sendEndpointNotFound(
  res: express.Response,
  endpointName: string,
): express.Response {
  return res.status(404).json({
    error: "Endpoint not found",
    message: `No endpoint found with name: ${endpointName}`,
    timestamp: new Date().toISOString(),
  });
}
