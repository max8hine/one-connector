import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  MAX_IMAGE_BYTES,
  OpenAIImageGenerationRequestSchema,
  type ImageAspectRatio,
  type ImageGenerateErrorCode,
  type OpenAIErrorType,
  type OpenAIImageGenerationResponse,
  type RequestStatus,
  type Usage,
} from "@one-connector/contracts";
import { ProfileNotFoundError, sniffImageContentType } from "@one-connector/provider-core";
import { DEFAULT_IMAGE_GEN_TIMEOUT_MS } from "./config.ts";
import { buildOpenAIErrorBody } from "./openaiCompat.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import type { TunnelVariables } from "./security/securityMiddleware.ts";
import {
  resolveSourcePinnedModel,
  resolveSourcePolicy,
  resolveSourceRateLimits,
} from "./sourcePolicy.ts";
import {
  PROMPT_PREVIEW_MAX_CHARS,
  resolveEffectiveAntigravityModel,
  type StreamDeps,
} from "./streamExecution.ts";

export interface ImageExecutionDeps extends StreamDeps {
  readonly securityGuard: SecurityGuard;
}

const SIZE_TO_ASPECT_RATIO: Readonly<Record<string, ImageAspectRatio>> = {
  auto: "1:1",
  "256x256": "1:1",
  "512x512": "1:1",
  "1024x1024": "1:1",
  "1024x768": "4:3",
  "1280x960": "4:3",
  "1280x720": "16:9",
  "1536x1024": "16:9",
  "1792x1024": "16:9",
};

export function mapOpenAISizeToAspectRatio(size: string | undefined): ImageAspectRatio | null {
  if (!size) return "1:1";
  const normalized = size.trim().toLowerCase();
  if (Object.hasOwn(SIZE_TO_ASPECT_RATIO, normalized)) {
    return SIZE_TO_ASPECT_RATIO[normalized]!;
  }
  return null;
}

function respondOpenAIError(
  c: Context,
  status: ContentfulStatusCode,
  input: {
    readonly message: string;
    readonly type: OpenAIErrorType;
    readonly param?: string | null;
    readonly code?: string | null;
  },
): Response {
  return c.json(buildOpenAIErrorBody(input), status);
}

function mapImageError(code: ImageGenerateErrorCode): {
  readonly status: ContentfulStatusCode;
  readonly type: OpenAIErrorType;
  readonly openaiCode: string;
  readonly param?: string | null;
} {
  switch (code) {
    case "NO_IMAGE_GENERATED":
      return { status: 422, type: "invalid_request_error", openaiCode: "no_image_generated" };
    case "TIMEOUT":
      return { status: 504, type: "server_error", openaiCode: "timeout" };
    case "CANCELLED":
      return { status: 503, type: "server_error", openaiCode: "cancelled" };
    case "IMAGE_TOO_LARGE":
      return { status: 502, type: "server_error", openaiCode: "image_too_large" };
    case "BUSY":
      return { status: 429, type: "rate_limit_error", openaiCode: "busy" };
    case "RATE_LIMITED":
      return { status: 429, type: "rate_limit_error", openaiCode: "rate_limit_exceeded" };
    case "CUTOFF":
      return { status: 503, type: "server_error", openaiCode: "cutoff" };
    case "UNAUTHORIZED":
      return { status: 401, type: "authentication_error", openaiCode: "invalid_api_key" };
    case "FORBIDDEN":
      return { status: 403, type: "permission_error", openaiCode: "forbidden" };
    case "UNSAFE_PROMPT":
      return {
        status: 403,
        type: "permission_error",
        openaiCode: "unsafe_prompt",
        param: "prompt",
      };
    case "UNKNOWN_PROVIDER":
      return {
        status: 404,
        type: "invalid_request_error",
        openaiCode: "model_not_found",
        param: "model",
      };
    case "PAYLOAD_TOO_LARGE":
      return { status: 413, type: "invalid_request_error", openaiCode: "request_too_large" };
    case "IMAGE_GEN_UNSUPPORTED":
      return {
        status: 400,
        type: "invalid_request_error",
        openaiCode: "image_gen_unsupported",
        param: "model",
      };
    case "INVALID_REQUEST":
      return { status: 400, type: "invalid_request_error", openaiCode: "invalid_request" };
    default:
      return { status: 502, type: "server_error", openaiCode: "provider_error" };
  }
}

function resolveOpenAIImageInstanceId(
  deps: Pick<ImageExecutionDeps, "config" | "registry">,
  sourceId: string,
  requestedModel: string | undefined,
  sourceFeature?: string | null,
): string | null {
  if (!requestedModel || requestedModel === "default" || requestedModel === "auto") {
    return deps.registry.getInstance("antigravity") ? "antigravity" : null;
  }

  const direct = deps.registry.getInstance(requestedModel);
  if (direct) {
    return direct.instanceId;
  }

  const agyImageModel = deps.config.agyImageModel?.trim();
  const effectiveAgyModel = resolveEffectiveAntigravityModel(deps.config, sourceId, sourceFeature);
  if (
    (agyImageModel && requestedModel === agyImageModel) ||
    (effectiveAgyModel && requestedModel === effectiveAgyModel)
  ) {
    return deps.registry.getInstance("antigravity") ? "antigravity" : null;
  }

  return null;
}

export async function handleOpenAIImageGenerations(
  c: Context<{ Variables: TunnelVariables }>,
  deps: ImageExecutionDeps,
): Promise<Response> {
  const requestId = c.get("requestId");
  const source = c.get("source");
  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || "image-generate";

  c.header("X-Request-Id", requestId);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return respondOpenAIError(c, 400, {
      message: "Invalid JSON request body",
      type: "invalid_request_error",
      code: "invalid_json",
    });
  }

  const parsed = OpenAIImageGenerationRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const param = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join(".") : null;
    return respondOpenAIError(c, 400, {
      message: firstIssue?.message ?? "Invalid request payload",
      type: "invalid_request_error",
      param,
      code: "invalid_request",
    });
  }

  const req = parsed.data;

  const sourceRateLimits = resolveSourceRateLimits(deps.config, source.sourceId);
  const actor = deps.securityGuard.resolveActor({
    sourceId: source.sourceId,
    endUserId: c.req.header("x-end-user-id")?.trim() || req.user,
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
    const blockedRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: "unknown",
      status: "blocked",
      durationMs: 0,
      errorMessage: rateCheck.reason ?? "Rate limit exceeded",
    });
    deps.jobManager.publishLogCreated(blockedRow);

    if (rateCheck.retryAfterSeconds !== undefined) {
      c.header("Retry-After", String(rateCheck.retryAfterSeconds));
    }

    return respondOpenAIError(c, rateCheck.tripped ? 503 : 429, {
      message: rateCheck.reason ?? "Rate limit exceeded",
      type: rateCheck.tripped ? "server_error" : "rate_limit_error",
      code: rateCheck.tripped ? "cutoff" : "rate_limit_exceeded",
    });
  }

  if (req.n !== undefined && req.n !== 1) {
    return respondOpenAIError(c, 400, {
      message: "Only n=1 is supported",
      type: "invalid_request_error",
      param: "n",
      code: "unsupported_parameter",
    });
  }

  if (req.response_format === "url") {
    return respondOpenAIError(c, 400, {
      message:
        'Only response_format="b64_json" is supported; OneConnector does not host generated image URLs.',
      type: "invalid_request_error",
      param: "response_format",
      code: "unsupported_parameter",
    });
  }

  const aspectRatio = mapOpenAISizeToAspectRatio(req.size);
  if (!aspectRatio) {
    return respondOpenAIError(c, 400, {
      message: `Unsupported size "${req.size}". Supported sizes: auto, 256x256, 512x512, 1024x1024 (1:1), 1024x768, 1280x960 (4:3), 1280x720, 1536x1024, 1792x1024 (16:9).`,
      type: "invalid_request_error",
      param: "size",
      code: "invalid_size",
    });
  }

  const promptPreview = `[image ${aspectRatio}] ${req.prompt}`.slice(0, PROMPT_PREVIEW_MAX_CHARS);

  const inspection = deps.securityGuard.inspectPrompt({
    userPrompt: req.prompt,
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
      providerInstanceId: req.model ?? "antigravity",
      status: "blocked",
      durationMs: 0,
      promptPreview,
      errorMessage: inspection.reason ?? "Blocked unsafe prompt",
    });
    deps.jobManager.publishLogCreated(blockedRow);

    return respondOpenAIError(c, 403, {
      message: "Request rejected by connector safety policy.",
      type: "permission_error",
      param: "prompt",
      code: "unsafe_prompt",
    });
  }

  const instanceId = resolveOpenAIImageInstanceId(deps, source.sourceId, req.model, sourceFeature);
  if (!instanceId) {
    return respondOpenAIError(c, 404, {
      message: `Model "${req.model ?? "antigravity"}" is not available or not allowed by server model pinning.`,
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    });
  }

  const instance = deps.registry.getInstance(instanceId);
  if (!instance) {
    return respondOpenAIError(c, 404, {
      message: `Unknown provider instance: ${instanceId}`,
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    });
  }

  if (!instance.generateImage) {
    return respondOpenAIError(c, 400, {
      message: `Model "${instance.instanceId}" does not support image generation`,
      type: "invalid_request_error",
      param: "model",
      code: "image_gen_unsupported",
    });
  }

  let settingsPath: string | undefined;
  try {
    settingsPath = resolveSourcePolicy(deps.config, source.sourceId, sourceFeature).profile
      .settingsPath;
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      return respondOpenAIError(c, 500, {
        message: error.message,
        type: "server_error",
        code: "provider_error",
      });
    }
    throw error;
  }

  const timeoutMs = deps.config.imageGenTimeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;
  const modelOverride =
    instance.driverKind === "antigravity"
      ? (deps.config.agyImageModel ??
        resolveSourcePinnedModel(deps.config, source.sourceId, instance.driverKind, sourceFeature))
      : resolveSourcePinnedModel(deps.config, source.sourceId, instance.driverKind, sourceFeature);

  const jobHandle = deps.jobManager.tryAcquire({
    id: requestId,
    sourceId: source.sourceId,
    sourceType: source.sourceType,
    sourceFeature,
    providerInstanceId: instance.instanceId,
    sessionId: null,
    maxDurationMs: timeoutMs,
  });

  if (!jobHandle) {
    const busyRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: instance.instanceId,
      status: "busy",
      durationMs: 0,
      promptPreview,
      errorMessage: "Server at maximum concurrent jobs",
    });
    deps.jobManager.publishLogCreated(busyRow);

    return respondOpenAIError(c, 429, {
      message: "Connector is currently busy; please retry shortly.",
      type: "rate_limit_error",
      code: "busy",
    });
  }

  const startedAt = performance.now();
  let timedOut = false;
  let finalStatus: RequestStatus = "error";
  let terminalJobState: "completed" | "failed" | "cancelled" = "failed";
  let exitCode: number | undefined;
  let usage: Usage | undefined;
  let errorCode: ImageGenerateErrorCode | undefined;
  let errorMessage: string | undefined;
  let stderrTail: string | undefined;
  let providerConversationId: string | undefined;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    deps.jobManager.cancel(requestId);
  }, timeoutMs);
  timeoutId.unref();

  const onClientAbort = () => {
    deps.jobManager.cancel(requestId);
  };
  c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });

  if (c.req.raw.signal.aborted) {
    deps.jobManager.cancel(requestId);
  }

  try {
    jobHandle.markRunning();

    const result = await instance.generateImage({
      prompt: req.prompt,
      aspectRatio,
      settingsPath,
      ...(modelOverride ? { model: modelOverride } : {}),
      timeoutMs,
      maxBytes: MAX_IMAGE_BYTES,
      signal: jobHandle.signal,
      onPid: (pid) => jobHandle.attachPid(pid),
    });

    exitCode = result.exitCode;
    stderrTail = result.stderrTail;
    providerConversationId = result.providerConversationId;

    if (!result.ok) {
      errorCode = timedOut && result.code === "CANCELLED" ? "TIMEOUT" : result.code;
      errorMessage =
        timedOut && result.code === "CANCELLED"
          ? `Image generation timed out after ${timeoutMs}ms`
          : result.message;
      finalStatus = errorCode === "CANCELLED" ? "aborted" : "error";
      terminalJobState = errorCode === "CANCELLED" ? "cancelled" : "failed";

      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        param: mapped.param,
        code: mapped.openaiCode,
      });
    }

    usage = result.usage;

    if (result.bytes.byteLength === 0) {
      errorCode = "NO_IMAGE_GENERATED";
      errorMessage = "Provider returned an empty image payload";
      finalStatus = "error";
      terminalJobState = "failed";
      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }

    if (result.bytes.byteLength > MAX_IMAGE_BYTES) {
      errorCode = "IMAGE_TOO_LARGE";
      errorMessage = `Generated image (${result.bytes.byteLength} bytes) exceeds ${MAX_IMAGE_BYTES} byte limit`;
      finalStatus = "error";
      terminalJobState = "failed";
      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }

    const sniffed = sniffImageContentType(result.bytes);
    if (!sniffed) {
      errorCode = "PROVIDER_ERROR";
      errorMessage = "Provider returned bytes that are not a supported image format";
      finalStatus = "error";
      terminalJobState = "failed";
      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }

    finalStatus = "success";
    terminalJobState = "completed";

    c.header("Cache-Control", "no-store");
    const response: OpenAIImageGenerationResponse = {
      created: Math.floor(Date.now() / 1_000),
      data: [
        {
          b64_json: Buffer.from(result.bytes).toString("base64"),
        },
      ],
    };
    return c.json(response, 200);
  } catch (error: unknown) {
    if (timedOut) {
      errorCode = "TIMEOUT";
      errorMessage = `Image generation timed out after ${timeoutMs}ms`;
      finalStatus = "error";
      terminalJobState = "failed";
      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }
    if (jobHandle.signal.aborted) {
      errorCode = "CANCELLED";
      errorMessage = "Image generation cancelled";
      finalStatus = "aborted";
      terminalJobState = "cancelled";
      const mapped = mapImageError(errorCode);
      return respondOpenAIError(c, mapped.status, {
        message: errorMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }
    errorCode = "PROVIDER_ERROR";
    errorMessage = error instanceof Error ? error.message : String(error);
    finalStatus = "error";
    terminalJobState = "failed";
    const mapped = mapImageError(errorCode);
    return respondOpenAIError(c, mapped.status, {
      message: errorMessage,
      type: mapped.type,
      code: mapped.openaiCode,
    });
  } finally {
    clearTimeout(timeoutId);
    c.req.raw.signal.removeEventListener("abort", onClientAbort);

    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const logRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: instance.instanceId,
      sessionId: null,
      providerConversationId: providerConversationId ?? null,
      status: finalStatus,
      exitCode: exitCode ?? null,
      durationMs,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      promptPreview,
      errorMessage: errorMessage ?? null,
      stderrTail: stderrTail ?? null,
    });
    deps.jobManager.publishLogCreated(logRow);

    jobHandle.finish(terminalJobState);

    if (source.sourceType === "tunnel") {
      if (finalStatus === "success") {
        deps.securityGuard.recordSuccess();
      } else if (errorCode === "PROVIDER_ERROR" || errorCode === "TIMEOUT") {
        // Do NOT trip global tunnel cutoff on NO_IMAGE_GENERATED, IMAGE_TOO_LARGE, or CANCELLED.
        deps.securityGuard.recordProviderError({
          sourceId: source.sourceId,
          actorKey: actor.actorKey,
          requestId,
          detail: errorMessage ?? "Image generation failed",
        });
      }
    }
  }
}
