import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HealthResponse } from "@one-connector/contracts";
import type { AuthService } from "./auth.ts";
import {
  handleOpenAIConversationCreate,
  handleOpenAIConversationDelete,
  handleOpenAIConversationGet,
  handleOpenAIConversationItemsList,
  handleOpenAIConversationList,
} from "./conversationsCompat.ts";
import { handleOpenAIImageGenerations } from "./imageExecution.ts";
import {
  buildOpenAIErrorBody,
  handleOpenAIChatCompletions,
  handleOpenAIModelById,
  handleOpenAIModels,
} from "./openaiCompat.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import {
  createAuthMiddleware,
  createCutoffMiddleware,
  type TunnelVariables,
} from "./security/securityMiddleware.ts";
import { resolveMaxRequestBodyBytes } from "./sourcePolicy.ts";
import type { StreamDeps } from "./streamExecution.ts";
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
    console.error("[one-connector] Unhandled tunnel error:", err);
    return c.json(
      buildOpenAIErrorBody({
        message: "Internal server error",
        type: "server_error",
        code: "internal_error",
      }),
      500,
    );
  });

  const maxRequestBodyBytes = resolveMaxRequestBodyBytes(deps.config);
  const maxRequestBodyKb = Math.round(maxRequestBodyBytes / 1024);

  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: maxRequestBodyBytes,
      onError: (c) =>
        c.json(
          buildOpenAIErrorBody({
            message: `Request body exceeds ${maxRequestBodyKb} KB limit`,
            type: "invalid_request_error",
            code: "request_too_large",
          }),
          413,
        ),
    }),
  );

  app.use(
    "/v1/images/generations",
    bodyLimit({
      maxSize: MAX_IMAGE_REQUEST_BODY_BYTES,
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

  app.get("/v1/models", (c) => handleOpenAIModels(c, deps));
  app.get("/v1/models/:model", (c) => handleOpenAIModelById(c, deps));

  app.post("/v1/chat/completions", (c) => handleOpenAIChatCompletions(c, deps));

  app.post("/v1/images/generations", (c) => handleOpenAIImageGenerations(c, deps));

  app.post("/v1/audio/speech", (c) =>
    handleOpenAISpeechRequest(c, { ...deps, ttsConcurrencyPool }),
  );

  app.post("/v1/conversations", (c) => handleOpenAIConversationCreate(c, deps));
  app.get("/v1/conversations", (c) => handleOpenAIConversationList(c, deps));
  app.get("/v1/conversations/:conversation_id", (c) => handleOpenAIConversationGet(c, deps));
  app.get("/v1/conversations/:conversation_id/items", (c) =>
    handleOpenAIConversationItemsList(c, deps),
  );
  app.delete("/v1/conversations/:conversation_id", (c) => handleOpenAIConversationDelete(c, deps));

  return app;
}
