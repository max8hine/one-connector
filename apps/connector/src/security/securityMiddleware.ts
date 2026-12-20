import crypto from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { AuthError, type AuthService, type AuthenticatedSource } from "../auth.ts";
import { buildOpenAIErrorBody } from "../openaiCompat.ts";
import type { SecurityGuard } from "./securityGuard.ts";

export type TunnelVariables = {
  requestId: string;
  source: AuthenticatedSource;
};

export interface SecurityMiddlewareDeps {
  readonly auth: AuthService;
  readonly securityGuard: SecurityGuard;
}

function resolveRequestId(rawHeader: string | undefined): string {
  const trimmed = rawHeader?.trim();
  return trimmed && trimmed.length <= 128 ? trimmed : crypto.randomUUID();
}

export function createCutoffMiddleware(
  securityGuard: SecurityGuard,
): MiddlewareHandler<{ Variables: TunnelVariables }> {
  return async (c, next) => {
    const requestId = resolveRequestId(c.req.header("x-request-id"));
    c.set("requestId", requestId);
    c.header("X-Request-Id", requestId);

    if (securityGuard.isCutoffActive()) {
      const state = securityGuard.getState();
      const message = state.trippedReason
        ? `Tunnel traffic is currently cut off: ${state.trippedReason}`
        : "Tunnel traffic is currently cut off for safety review.";
      return c.json(
        buildOpenAIErrorBody({
          message,
          type: "server_error",
          code: "cutoff",
        }),
        503,
      );
    }

    await next();
  };
}

export function createAuthMiddleware(
  deps: SecurityMiddlewareDeps,
): MiddlewareHandler<{ Variables: TunnelVariables }> {
  return async (c, next) => {
    const requestId = c.get("requestId") ?? resolveRequestId(c.req.header("x-request-id"));
    try {
      const source = await deps.auth.authenticateRequest({
        accessJwt: c.req.header("cf-access-jwt-assertion"),
        authorization: c.req.header("authorization"),
      });
      c.set("source", source);
      await next();
    } catch (error) {
      const message = error instanceof AuthError ? error.message : "Authentication failed";
      const statusCode = error instanceof AuthError ? error.statusCode : 401;
      deps.securityGuard.recordAuthFailure({ requestId, detail: message });
      return c.json(
        buildOpenAIErrorBody({
          message,
          type: statusCode === 403 ? "permission_error" : "authentication_error",
          code: statusCode === 403 ? "forbidden" : "invalid_api_key",
        }),
        statusCode,
      );
    }
  };
}
