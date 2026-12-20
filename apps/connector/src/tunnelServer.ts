import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { SessionIdSchema, type HealthResponse } from "@one-connector/contracts";
import type { AuthService } from "./auth.ts";
import { SessionNotFoundError, SessionScopeMismatchError } from "./db.ts";
import {
  buildImageErrorBody,
  handleImageGenerateRequest,
  isImageGenPath,
} from "./imageExecution.ts";
import {
  buildOpenAIErrorBody,
  handleOpenAIChatCompletions,
  handleOpenAIModels,
  isOpenAICompatPath,
} from "./openaiCompat.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import {
  createAuthMiddleware,
  createCutoffMiddleware,
  createRequestGuardMiddleware,
  type TunnelVariables,
} from "./security/securityMiddleware.ts";
import { attachLiveTurnState, deleteProviderConversations } from "./sessionHelpers.ts";
import { resolveMaxRequestBodyBytes, resolveSourceRateLimits } from "./sourcePolicy.ts";
import { handleChatStreamRequest, type StreamDeps } from "./streamExecution.ts";
import { handleOpenAISpeechRequest, TtsConcurrencyPool } from "./ttsExecution.ts";

const MAX_IMAGE_REQUEST_BODY_BYTES = 16 * 1024;
const MAX_TTS_REQUEST_BODY_BYTES = 16 * 1024;

export interface TunnelServerDeps extends StreamDeps {
  readonly auth: AuthService;
  readonly securityGuard: SecurityGuard;
  readonly ttsConcurrencyPool?: TtsConcurrencyPool;
  readonly startedAtMs: number;
}

export function createTunnelApp(deps: TunnelServerDeps): Hono<{
  Variables: TunnelVariables;
}> {
  const app = new Hono<{ Variables: TunnelVariables }>();
  const ttsConcurrencyPool =
    deps.ttsConcurrencyPool ?? new TtsConcurrencyPool(deps.config.ttsMaxConcurrentJobs);

  deps.jobManager.subscribe((event) => {
    if (event.type === "security.updated" && event.state.status === "cutoff") {
      ttsConcurrencyPool.cancelTunnelJobs();
    }
  });

  // Strictly passive health endpoint: never spawns a provider turn or login flow.
  app.get("/health", (c) => {
    const providers = deps.registry.getCachedSnapshots();
    const anyUnavailable = providers.some((p) => p.status === "unavailable");

    const response: HealthResponse = {
      status: anyUnavailable ? "degraded" : "ok",
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - deps.startedAtMs) / 1_000)),
      activeJobs: deps.jobManager.activeCount,
      maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
      providers,
    };
    return c.json(response);
  });

  app.use("/v1/*", createCutoffMiddleware(deps.securityGuard));

  app.onError((err, c) => {
    if (isImageGenPath(c.req.path)) {
      return c.json(buildImageErrorBody("PROVIDER_ERROR", "Internal server error"), 500);
    }
    if (isOpenAICompatPath(c.req.path)) {
      return c.json(
        buildOpenAIErrorBody({
          message: "Internal server error",
          type: "server_error",
          code: "internal_error",
        }),
        500,
      );
    }
    console.error("[one-connector] Unhandled tunnel error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  const maxRequestBodyBytes = resolveMaxRequestBodyBytes(deps.config);
  const maxRequestBodyKb = Math.round(maxRequestBodyBytes / 1024);

  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: maxRequestBodyBytes,
      onError: (c) => {
        if (isImageGenPath(c.req.path)) {
          return c.json(
            buildImageErrorBody("PAYLOAD_TOO_LARGE", "Request body exceeds 16 KB limit"),
            413,
          );
        }
        if (isOpenAICompatPath(c.req.path)) {
          return c.json(
            buildOpenAIErrorBody({
              message: `Request body exceeds ${maxRequestBodyKb} KB limit`,
              type: "invalid_request_error",
              code: "request_too_large",
            }),
            413,
          );
        }
        return c.json({ error: `Request body exceeds ${maxRequestBodyKb} KB limit` }, 413);
      },
    }),
  );

  app.use(
    "/v1/images/generate",
    bodyLimit({
      maxSize: MAX_IMAGE_REQUEST_BODY_BYTES,
      onError: (c) =>
        c.json(buildImageErrorBody("PAYLOAD_TOO_LARGE", "Request body exceeds 16 KB limit"), 413),
    }),
  );

  app.use(
    "/v1/audio/speech",
    bodyLimit({
      maxSize: MAX_TTS_REQUEST_BODY_BYTES,
      onError: (c) =>
        c.json(
          buildOpenAIErrorBody({
            message: "Request body exceeds 16 KB limit",
            type: "invalid_request_error",
            code: "request_too_large",
          }),
          413,
        ),
    }),
  );

  app.use("/v1/*", createAuthMiddleware({ auth: deps.auth, securityGuard: deps.securityGuard }));

  app.use(
    "/v1/chat/stream",
    createRequestGuardMiddleware({
      config: deps.config,
      db: deps.db,
      jobManager: deps.jobManager,
      securityGuard: deps.securityGuard,
    }),
  );

  app.post("/v1/chat/stream", (c) => {
    const source = c.get("source");
    return handleChatStreamRequest(c, deps, {
      ...source,
      requestId: c.get("requestId"),
      actorKey: c.get("actorKey"),
      parsedRequest: c.get("parsedChatRequest"),
    });
  });

  app.post("/v1/images/generate", (c) => handleImageGenerateRequest(c, deps));

  app.get("/v1/models", (c) => handleOpenAIModels(c, deps));

  app.post("/v1/chat/completions", (c) => handleOpenAIChatCompletions(c, deps));

  app.post("/v1/audio/speech", (c) =>
    handleOpenAISpeechRequest(c, { ...deps, ttsConcurrencyPool }),
  );

  const resolveActorAndCheckRateLimit = (c: Context<{ Variables: TunnelVariables }>) => {
    const requestId = c.get("requestId");
    const source = c.get("source");
    const sourceRateLimits = resolveSourceRateLimits(deps.config, source.sourceId);
    const actor = deps.securityGuard.resolveActor({
      sourceId: source.sourceId,
      endUserId: c.req.header("x-end-user-id"),
      endUserIp: c.req.header("x-end-user-ip"),
      userRateLimitMaxOverride: sourceRateLimits.userRateLimitMax,
      sourceFallbackRateLimitMaxOverride: sourceRateLimits.sourceFallbackRateLimitMax,
    });

    const rateCheck = deps.securityGuard.checkRateLimit({
      sourceId: source.sourceId,
      actor,
      requestId,
    });
    if (!rateCheck.allowed) {
      if (rateCheck.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(rateCheck.retryAfterSeconds));
      }
      return {
        ok: false as const,
        response: c.json(
          {
            type: "error",
            code: rateCheck.tripped ? "CUTOFF" : "RATE_LIMITED",
            message: rateCheck.reason ?? "Rate limit exceeded",
          },
          rateCheck.tripped ? 503 : 429,
        ),
      };
    }

    return { ok: true as const, requestId, source, actor };
  };

  const runSessionRoute = (
    c: Context<{ Variables: TunnelVariables }>,
    handler: (ctx: { sessionId: string; sourceId: string; actorKey: string }) => Response,
  ): Response => {
    const gate = resolveActorAndCheckRateLimit(c);
    if (!gate.ok) return gate.response;
    const { requestId, source, actor } = gate;

    const parsedId = SessionIdSchema.safeParse(c.req.param("sessionId"));
    if (!parsedId.success) {
      return c.json({ error: "Invalid sessionId: must be a valid UUID" }, 400);
    }

    try {
      return handler({
        sessionId: parsedId.data,
        sourceId: source.sourceId,
        actorKey: actor.actorKey,
      });
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        return c.json(
          {
            type: "error",
            code: "SESSION_NOT_FOUND",
            message: error.message,
          },
          404,
        );
      }
      if (error instanceof SessionScopeMismatchError) {
        if (source.sourceType === "tunnel") {
          deps.securityGuard.recordSessionHijack({
            sourceId: source.sourceId,
            actorKey: actor.actorKey,
            requestId,
            sessionId: parsedId.data,
          });
        }
        return c.json({ error: error.message }, 403);
      }
      throw error;
    }
  };

  app.get("/v1/sessions", (c) => {
    const gate = resolveActorAndCheckRateLimit(c);
    if (!gate.ok) return gate.response;

    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(c.req.query("limit") ?? "20", 10) || 20),
    );
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    const sessions = deps.db
      .listSessionsForActor({
        sourceId: gate.source.sourceId,
        actorKey: gate.actor.actorKey,
        limit,
        offset,
      })
      .map((item) => ({
        ...item,
        inProgress: deps.jobManager.hasActiveJobForSession(item.sessionId),
      }));

    return c.json({ sessions, limit, offset });
  });

  app.get("/v1/sessions/:sessionId", (c) =>
    runSessionRoute(c, ({ sessionId, sourceId, actorKey }) => {
      const detail = deps.db.getSessionDetail({ sessionId, sourceId, actorKey });
      return c.json(attachLiveTurnState(detail, deps.jobManager));
    }),
  );

  app.delete("/v1/sessions/:sessionId", (c) =>
    runSessionRoute(c, ({ sessionId, sourceId, actorKey }) => {
      const deleted = deps.db.deleteSession({ sessionId, sourceId, actorKey });
      deps.jobManager.cancelBySession(sessionId);
      void deleteProviderConversations(deps.registry, [deleted]);
      return c.json({ ok: true, sessionId: deleted.sessionId });
    }),
  );

  return app;
}
