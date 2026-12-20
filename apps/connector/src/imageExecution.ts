import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  ImageGenerateRequestSchema,
  MAX_IMAGE_BYTES,
  type ImageGenerateErrorCode,
  type ImageGenerateErrorResponse,
  type RequestStatus,
  type Usage,
} from "@one-connector/contracts";
import { ProfileNotFoundError, sniffImageContentType } from "@one-connector/provider-core";
import { DEFAULT_IMAGE_GEN_TIMEOUT_MS } from "./config.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import type { TunnelVariables } from "./security/securityMiddleware.ts";
import {
  resolveSourcePinnedModel,
  resolveSourcePolicy,
  resolveSourceRateLimits,
} from "./sourcePolicy.ts";
import { PROMPT_PREVIEW_MAX_CHARS, type StreamDeps } from "./streamExecution.ts";

export interface ImageExecutionDeps extends StreamDeps {
  readonly securityGuard: SecurityGuard;
}

export function isImageGenPath(reqPath: string): boolean {
  return reqPath === "/v1/images/generate";
}

export function buildImageErrorBody(
  code: ImageGenerateErrorCode,
  message: string,
): ImageGenerateErrorResponse {
  return {
    type: "error",
    code,
    message,
  };
}

function respondImageError(
  c: Context,
  status: ContentfulStatusCode,
  code: ImageGenerateErrorCode,
  message: string,
): Response {
  return c.json(buildImageErrorBody(code, message), status);
}

function statusForImageError(code: ImageGenerateErrorCode): ContentfulStatusCode {
  switch (code) {
    case "NO_IMAGE_GENERATED":
      return 422;
    case "TIMEOUT":
      return 504;
    case "CANCELLED":
      return 503;
    case "IMAGE_TOO_LARGE":
      return 502;
    case "BUSY":
    case "RATE_LIMITED":
      return 429;
    case "CUTOFF":
      return 503;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
    case "UNSAFE_PROMPT":
      return 403;
    case "UNKNOWN_PROVIDER":
      return 404;
    case "PAYLOAD_TOO_LARGE":
      return 413;
    case "INVALID_REQUEST":
    case "IMAGE_GEN_UNSUPPORTED":
      return 400;
    default:
      return 502;
  }
}

export async function handleImageGenerateRequest(
  c: Context<{ Variables: TunnelVariables }>,
  deps: ImageExecutionDeps,
): Promise<Response> {
  const requestId = c.get("requestId");
  const source = c.get("source");
  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || "image-generate";

  c.header("X-Request-Id", requestId);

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

    return respondImageError(
      c,
      rateCheck.tripped ? 503 : 429,
      rateCheck.tripped ? "CUTOFF" : "RATE_LIMITED",
      rateCheck.reason ?? "Rate limit exceeded",
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return respondImageError(c, 400, "INVALID_REQUEST", "Invalid JSON request body");
  }

  const parsed = ImageGenerateRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const field = firstIssue && firstIssue.path.length > 0 ? `${firstIssue.path.join(".")}: ` : "";
    return respondImageError(
      c,
      400,
      "INVALID_REQUEST",
      `${field}${firstIssue?.message ?? "Validation failed"}`,
    );
  }

  const req = parsed.data;
  const promptPreview = `[image ${req.aspectRatio}] ${req.prompt}`.slice(
    0,
    PROMPT_PREVIEW_MAX_CHARS,
  );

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
      providerInstanceId: req.provider,
      status: "blocked",
      durationMs: 0,
      promptPreview,
      errorMessage: inspection.reason ?? "Blocked unsafe prompt",
    });
    deps.jobManager.publishLogCreated(blockedRow);

    return respondImageError(
      c,
      403,
      "UNSAFE_PROMPT",
      "Request rejected by connector safety policy.",
    );
  }

  const instance = deps.registry.getInstance(req.provider);
  if (!instance) {
    return respondImageError(
      c,
      404,
      "UNKNOWN_PROVIDER",
      `Unknown provider instance: ${req.provider}`,
    );
  }

  if (!instance.generateImage) {
    return respondImageError(
      c,
      400,
      "IMAGE_GEN_UNSUPPORTED",
      `Provider "${instance.instanceId}" does not support image generation`,
    );
  }

  let settingsPath: string | undefined;
  try {
    settingsPath = resolveSourcePolicy(deps.config, source.sourceId, sourceFeature).profile
      .settingsPath;
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      return respondImageError(c, 500, "PROVIDER_ERROR", error.message);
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

    return respondImageError(c, 429, "BUSY", "Connector is currently busy; please retry shortly.");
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
      aspectRatio: req.aspectRatio,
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

      return respondImageError(c, statusForImageError(errorCode), errorCode, errorMessage);
    }

    usage = result.usage;

    // Defense-in-depth verification on size and magic bytes.
    if (result.bytes.byteLength === 0) {
      errorCode = "NO_IMAGE_GENERATED";
      errorMessage = "Provider returned an empty image payload";
      finalStatus = "error";
      terminalJobState = "failed";
      return respondImageError(c, 422, errorCode, errorMessage);
    }

    if (result.bytes.byteLength > MAX_IMAGE_BYTES) {
      errorCode = "IMAGE_TOO_LARGE";
      errorMessage = `Generated image (${result.bytes.byteLength} bytes) exceeds ${MAX_IMAGE_BYTES} byte limit`;
      finalStatus = "error";
      terminalJobState = "failed";
      return respondImageError(c, 502, errorCode, errorMessage);
    }

    const sniffed = sniffImageContentType(result.bytes);
    if (!sniffed) {
      errorCode = "PROVIDER_ERROR";
      errorMessage = "Provider returned bytes that are not a supported image format";
      finalStatus = "error";
      terminalJobState = "failed";
      return respondImageError(c, 502, errorCode, errorMessage);
    }

    finalStatus = "success";
    terminalJobState = "completed";

    return new Response(Buffer.from(result.bytes), {
      status: 200,
      headers: {
        "Content-Type": sniffed,
        "Content-Length": String(result.bytes.byteLength),
        "X-Request-Id": requestId,
        "Cache-Control": "no-store",
      },
    });
  } catch (error: unknown) {
    if (timedOut) {
      errorCode = "TIMEOUT";
      errorMessage = `Image generation timed out after ${timeoutMs}ms`;
      finalStatus = "error";
      terminalJobState = "failed";
      return respondImageError(c, 504, errorCode, errorMessage);
    }
    if (jobHandle.signal.aborted) {
      errorCode = "CANCELLED";
      errorMessage = "Image generation cancelled";
      finalStatus = "aborted";
      terminalJobState = "cancelled";
      return respondImageError(c, 503, errorCode, errorMessage);
    }
    errorCode = "PROVIDER_ERROR";
    errorMessage = error instanceof Error ? error.message : String(error);
    finalStatus = "error";
    terminalJobState = "failed";
    return respondImageError(c, 502, errorCode, errorMessage);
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
