import crypto from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { ChatStreamRequestSchema, type ChatStreamRequest } from "@one-connector/contracts";
import { GLOBAL_PROFILE_ID } from "@one-connector/provider-core";
import { AuthError, type AuthService, type AuthenticatedSource } from "../auth.ts";
import type { ConnectorDatabase } from "../db.ts";
import type { JobManager } from "../jobManager.ts";
import type { SecurityGuard } from "./securityGuard.ts";

export type TunnelVariables = {
  requestId: string;
  source: AuthenticatedSource;
  actorKey: string;
  parsedChatRequest: ChatStreamRequest;
};

export interface SecurityMiddlewareDeps {
  readonly auth: AuthService;
  readonly db: ConnectorDatabase;
  readonly jobManager: JobManager;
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
      return c.json(
        {
          type: "error",
          code: "CUTOFF",
          message: state.trippedReason
            ? `Tunnel traffic is currently cut off: ${state.trippedReason}`
            : "Tunnel traffic is currently cut off for safety review.",
        },
        503,
      );
    }

    await next();
  };
}

export function createAuthMiddleware(
  deps: Pick<SecurityMiddlewareDeps, "auth" | "securityGuard">,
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
      return c.json({ error: message }, statusCode);
    }
  };
}

export function createRequestGuardMiddleware(
  deps: Pick<SecurityMiddlewareDeps, "db" | "jobManager" | "securityGuard">,
): MiddlewareHandler<{ Variables: TunnelVariables }> {
  return async (c, next) => {
    const requestId = c.get("requestId");
    const source = c.get("source");
    const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || null;

    const actor = deps.securityGuard.resolveActor({
      sourceId: source.sourceId,
      endUserId: c.req.header("x-end-user-id"),
      endUserIp: c.req.header("x-end-user-ip"),
    });
    c.set("actorKey", actor.actorKey);

    // 1. Enforce per-actor (user IP / user ID) & global rate limits before parsing or spawning.
    const rateCheck = deps.securityGuard.checkRateLimit({
      sourceId: source.sourceId,
      actor,
      requestId,
    });

    if (!rateCheck.allowed) {
      const blockedRow = deps.db.insertRequestLog({
        id: requestId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceFeature,
        actorKey: actor.actorKey,
        profileId: GLOBAL_PROFILE_ID,
        providerInstanceId: "unknown",
        status: "blocked",
        durationMs: 0,
        errorMessage: rateCheck.reason ?? "Rate limit exceeded",
      });
      deps.jobManager.publishLogCreated(blockedRow);

      if (rateCheck.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(rateCheck.retryAfterSeconds));
      }

      return c.json(
        {
          type: "error",
          code: rateCheck.tripped ? "CUTOFF" : "RATE_LIMITED",
          message: rateCheck.reason ?? "Rate limit exceeded",
        },
        rateCheck.tripped ? 503 : 429,
      );
    }

    // 2. Parse & validate payload once so downstream handlers reuse the validated object.
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const parsed = ChatStreamRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: "Validation failed",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        400,
      );
    }

    // 3. Inspect prompt for high-confidence unsafe / attack patterns.
    const inspection = deps.securityGuard.inspectPrompt({
      userPrompt: parsed.data.userPrompt,
      sourceId: source.sourceId,
      actorKey: actor.actorKey,
      requestId,
    });

    if (!inspection.safe) {
      const blockedRow = deps.db.insertRequestLog({
        id: requestId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceFeature,
        actorKey: actor.actorKey,
        profileId: GLOBAL_PROFILE_ID,
        providerInstanceId: parsed.data.provider,
        sessionId: parsed.data.sessionId ?? null,
        status: "blocked",
        durationMs: 0,
        promptPreview: parsed.data.userPrompt.slice(0, 160),
        errorMessage: inspection.reason ?? "Blocked unsafe prompt",
      });
      deps.jobManager.publishLogCreated(blockedRow);

      return c.json(
        {
          type: "error",
          code: "UNSAFE_PROMPT",
          message: "Request rejected by connector safety policy.",
          cutoffTripped: Boolean(inspection.tripped),
        },
        403,
      );
    }

    c.set("parsedChatRequest", parsed.data);
    await next();
  };
}
