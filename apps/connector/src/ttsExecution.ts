import crypto from "node:crypto";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  MAX_SESSION_TITLE_CHARS,
  TTS_CONTENT_TYPE,
  TTS_MAX_INPUT_CHARS,
  TTS_MODEL,
  TTS_RESPONSE_FORMAT,
  TTS_VOICES,
  createOpenAISpeechRequestSchema,
  type OpenAIErrorType,
  type RequestStatus,
  type SessionTurnStatus,
  type SourceType,
  type TtsErrorCode,
  type TtsSessionMeta,
  type Usage,
} from "@one-connector/contracts";
import { resolveTtsVoice } from "@one-connector/provider-tts";
import { DEFAULT_TTS_MAX_CONCURRENT_JOBS, DEFAULT_TTS_TIMEOUT_MS } from "./config.ts";
import { buildOpenAIErrorBody } from "./openaiCompat.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import type { TunnelVariables } from "./security/securityMiddleware.ts";
import { resolveSourceRateLimits } from "./sourcePolicy.ts";
import { PROMPT_PREVIEW_MAX_CHARS, type StreamDeps } from "./streamExecution.ts";

interface ActiveTtsJob {
  readonly requestId: string;
  readonly sourceType: SourceType;
  readonly controller: AbortController;
}

export interface TtsJobSlot {
  readonly signal: AbortSignal;
  release(): void;
}

/**
 * Lightweight concurrency limiter dedicated to fast HTTP TTS requests so they
 * never contend with long-running CLI subprocess turns in `JobManager`.
 */
export class TtsConcurrencyPool {
  readonly #maxConcurrentJobs: number;
  readonly #active = new Map<string, ActiveTtsJob>();

  constructor(maxConcurrentJobs = DEFAULT_TTS_MAX_CONCURRENT_JOBS) {
    this.#maxConcurrentJobs = Math.max(1, maxConcurrentJobs);
  }

  get maxConcurrentJobs(): number {
    return this.#maxConcurrentJobs;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  tryAcquire(requestId: string, sourceType: SourceType): TtsJobSlot | null {
    if (this.#active.size >= this.#maxConcurrentJobs) {
      return null;
    }

    const controller = new AbortController();
    this.#active.set(requestId, { requestId, sourceType, controller });

    let released = false;
    return {
      signal: controller.signal,
      release: () => {
        if (released) return;
        released = true;
        this.#active.delete(requestId);
      },
    };
  }

  cancelTunnelJobs(): number {
    let cancelled = 0;
    for (const job of this.#active.values()) {
      if (job.sourceType === "tunnel" && !job.controller.signal.aborted) {
        job.controller.abort();
        cancelled++;
      }
    }
    return cancelled;
  }

  shutdown(): void {
    for (const job of this.#active.values()) {
      if (!job.controller.signal.aborted) {
        job.controller.abort();
      }
    }
    this.#active.clear();
  }
}

export interface TtsExecutionDeps extends StreamDeps {
  readonly securityGuard: SecurityGuard;
  readonly ttsConcurrencyPool: TtsConcurrencyPool;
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

function mapTtsError(code: TtsErrorCode): {
  readonly status: ContentfulStatusCode;
  readonly type: OpenAIErrorType;
  readonly openaiCode: string;
} {
  switch (code) {
    case "RATE_LIMITED":
      return { status: 429, type: "rate_limit_error", openaiCode: "rate_limit_exceeded" };
    case "TIMEOUT":
      return { status: 504, type: "server_error", openaiCode: "timeout" };
    case "CANCELLED":
      return { status: 503, type: "server_error", openaiCode: "cancelled" };
    case "UNAVAILABLE":
      return { status: 503, type: "server_error", openaiCode: "tts_unavailable" };
    case "UNSUPPORTED":
      return { status: 400, type: "invalid_request_error", openaiCode: "unsupported" };
    case "PROVIDER_ERROR":
    default:
      return { status: 502, type: "server_error", openaiCode: "provider_error" };
  }
}

export async function handleOpenAISpeechRequest(
  c: Context<{ Variables: TunnelVariables }>,
  deps: TtsExecutionDeps,
): Promise<Response> {
  const requestId = c.get("requestId");
  const source = c.get("source");
  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || "audio-speech";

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
      providerInstanceId: "tts",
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

  const maxInputChars = deps.config.ttsMaxInputChars ?? TTS_MAX_INPUT_CHARS;
  const parsed = createOpenAISpeechRequestSchema(maxInputChars).safeParse(rawBody);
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
  const voice = resolveTtsVoice(req.voice, {
    defaultVoice: deps.config.ttsDefaultVoice,
    voiceAliases: deps.config.ttsVoiceAliasMap,
  });

  if (!voice) {
    return respondOpenAIError(c, 400, {
      message: `Unknown TTS voice "${req.voice}". Use one of: ${TTS_VOICES.join(", ")} (or a configured alias).`,
      type: "invalid_request_error",
      param: "voice",
      code: "invalid_voice",
    });
  }

  const promptPreview = `[tts ${voice} ${req.input.length}c] ${req.input}`.slice(
    0,
    PROMPT_PREVIEW_MAX_CHARS,
  );
  const ttsModel = deps.config.ollamaTtsModel ?? TTS_MODEL;
  const sessionTitle =
    req.input.replace(/\s+/g, " ").trim().slice(0, MAX_SESSION_TITLE_CHARS) || null;
  const createTtsSession = (
    providerInstanceId: string,
    initialStatus: SessionTurnStatus,
  ): { sessionId: string; turnId: string; meta: TtsSessionMeta } => {
    const sessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const meta: TtsSessionMeta = {
      voice,
      model: ttsModel,
      format: TTS_RESPONSE_FORMAT,
      inputChars: req.input.length,
      audioBytes: null,
    };
    deps.db.resolveOrCreateSession({
      fallbackSessionId: sessionId,
      sourceId: source.sourceId,
      actorKey: actor.actorKey,
      providerInstanceId,
    });
    if (sessionTitle) {
      deps.db.updateSessionTitle(sessionId, sessionTitle);
    }
    deps.db.updateSessionTtsMetadata(sessionId, meta);
    deps.db.insertSessionTurn({
      id: turnId,
      sessionId,
      requestId,
      userPrompt: req.input,
      assistantResponse: null,
      status: initialStatus,
    });
    return { sessionId, turnId, meta };
  };

  const inspection = deps.securityGuard.inspectPrompt({
    userPrompt: req.input,
    sourceId: source.sourceId,
    actorKey: actor.actorKey,
    requestId,
  });

  if (!inspection.safe) {
    const ttsSession = createTtsSession("tts", "blocked");
    const blockedRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: "tts",
      sessionId: ttsSession.sessionId,
      status: "blocked",
      durationMs: 0,
      promptPreview,
      errorMessage: inspection.reason ?? "Blocked unsafe prompt",
    });
    deps.jobManager.publishLogCreated({ ...blockedRow, full_prompt: req.input });

    return respondOpenAIError(c, 403, {
      message: "Request rejected by connector safety policy.",
      type: "permission_error",
      param: "input",
      code: "unsafe_prompt",
    });
  }

  const instance = deps.registry.getInstance("tts");
  if (!instance || !instance.streamSpeech) {
    return respondOpenAIError(c, 503, {
      message: "TTS provider is not enabled or configured on this connector.",
      type: "server_error",
      code: "tts_unavailable",
    });
  }

  const slot = deps.ttsConcurrencyPool.tryAcquire(requestId, source.sourceType);
  if (!slot) {
    const ttsSession = createTtsSession(instance.instanceId, "busy");
    const busyRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: instance.instanceId,
      sessionId: ttsSession.sessionId,
      status: "busy",
      durationMs: 0,
      promptPreview,
      errorMessage: "TTS concurrency pool at capacity",
    });
    deps.jobManager.publishLogCreated({ ...busyRow, full_prompt: req.input });

    return respondOpenAIError(c, 429, {
      message: "TTS service is currently busy; please retry shortly.",
      type: "rate_limit_error",
      code: "server_busy",
    });
  }

  const ttsSession = createTtsSession(instance.instanceId, "running");

  const timeoutMs = deps.config.ttsTimeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
  const startedAt = performance.now();
  const attemptController = new AbortController();
  let timedOut = false;
  let clientAborted = false;
  let finalized = false;
  let usage: Usage | undefined;
  let totalBytes = 0;

  const onPoolAbort = () => {
    if (!attemptController.signal.aborted) {
      attemptController.abort();
    }
  };
  slot.signal.addEventListener("abort", onPoolAbort, { once: true });

  const onClientAbort = () => {
    clientAborted = true;
    if (!attemptController.signal.aborted) {
      attemptController.abort();
    }
  };
  c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });

  const timeoutId = setTimeout(() => {
    timedOut = true;
    if (!attemptController.signal.aborted) {
      attemptController.abort();
    }
  }, timeoutMs);
  timeoutId.unref();

  if (c.req.raw.signal.aborted) {
    onClientAbort();
  }

  const finalize = (outcome: {
    readonly status: RequestStatus;
    readonly errorCode?: TtsErrorCode;
    readonly errorMessage?: string;
  }) => {
    if (finalized) return;
    finalized = true;

    clearTimeout(timeoutId);
    slot.signal.removeEventListener("abort", onPoolAbort);
    c.req.raw.signal.removeEventListener("abort", onClientAbort);

    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    deps.db.updateSessionTurn({
      id: ttsSession.turnId,
      assistantResponse: null,
      status: outcome.status,
    });
    deps.db.updateSessionTtsMetadata(ttsSession.sessionId, {
      ...ttsSession.meta,
      audioBytes: totalBytes,
    });
    const logRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: instance.instanceId,
      sessionId: ttsSession.sessionId,
      status: outcome.status,
      durationMs,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      promptPreview,
      errorMessage: outcome.errorMessage ?? null,
    });
    deps.jobManager.publishLogCreated({ ...logRow, full_prompt: req.input });
    slot.release();

    if (source.sourceType === "tunnel") {
      if (outcome.status === "success") {
        deps.securityGuard.recordSuccess();
      } else if (outcome.errorCode === "PROVIDER_ERROR" || outcome.errorCode === "TIMEOUT") {
        deps.securityGuard.recordProviderError({
          sourceId: source.sourceId,
          actorKey: actor.actorKey,
          requestId,
          detail: outcome.errorMessage ?? `TTS synthesis failed (${totalBytes} bytes)`,
        });
      }
    }
  };

  let iterator: AsyncIterator<
    | { readonly type: "audio"; readonly chunk: Uint8Array }
    | { readonly type: "done"; readonly usage?: Usage }
    | { readonly type: "error"; readonly code: TtsErrorCode; readonly message: string }
  >;

  try {
    iterator = instance
      .streamSpeech({
        text: req.input,
        voice,
        timeoutMs,
        signal: attemptController.signal,
      })
      [Symbol.asyncIterator]();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code: TtsErrorCode = timedOut
      ? "TIMEOUT"
      : clientAborted || attemptController.signal.aborted
        ? "CANCELLED"
        : "PROVIDER_ERROR";
    finalize({
      status: code === "CANCELLED" ? "aborted" : "error",
      errorCode: code,
      errorMessage: message,
    });
    const mapped = mapTtsError(code);
    return respondOpenAIError(c, mapped.status, {
      message,
      type: mapped.type,
      code: mapped.openaiCode,
    });
  }

  // First-chunk buffering invariant: await the first event before sending 200 OK
  // so immediate upstream errors return proper HTTP 4xx/5xx OpenAI JSON.
  let firstChunk: Uint8Array;
  try {
    const first = await iterator.next();
    if (first.done) {
      const code: TtsErrorCode = timedOut
        ? "TIMEOUT"
        : clientAborted || attemptController.signal.aborted
          ? "CANCELLED"
          : "PROVIDER_ERROR";
      const message =
        code === "TIMEOUT"
          ? `TTS synthesis timed out after ${timeoutMs}ms`
          : code === "CANCELLED"
            ? "TTS synthesis cancelled"
            : "TTS provider returned an empty audio stream";
      finalize({
        status: code === "CANCELLED" ? "aborted" : "error",
        errorCode: code,
        errorMessage: message,
      });
      const mapped = mapTtsError(code);
      return respondOpenAIError(c, mapped.status, {
        message,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }

    const firstEvent = first.value;
    if (firstEvent.type === "error") {
      const effectiveCode: TtsErrorCode =
        timedOut && firstEvent.code === "CANCELLED" ? "TIMEOUT" : firstEvent.code;
      const effectiveMessage =
        timedOut && firstEvent.code === "CANCELLED"
          ? `TTS synthesis timed out after ${timeoutMs}ms`
          : firstEvent.message;
      finalize({
        status: effectiveCode === "CANCELLED" ? "aborted" : "error",
        errorCode: effectiveCode,
        errorMessage: effectiveMessage,
      });
      const mapped = mapTtsError(effectiveCode);
      return respondOpenAIError(c, mapped.status, {
        message: effectiveMessage,
        type: mapped.type,
        code: mapped.openaiCode,
      });
    }

    if (firstEvent.type === "done") {
      usage = firstEvent.usage;
      const message = "TTS provider returned an empty audio stream";
      finalize({
        status: "error",
        errorCode: "PROVIDER_ERROR",
        errorMessage: message,
      });
      return respondOpenAIError(c, 502, {
        message,
        type: "server_error",
        code: "provider_error",
      });
    }

    firstChunk = firstEvent.chunk;
    totalBytes += firstChunk.byteLength;
  } catch (error) {
    const code: TtsErrorCode = timedOut
      ? "TIMEOUT"
      : clientAborted || attemptController.signal.aborted
        ? "CANCELLED"
        : "PROVIDER_ERROR";
    const message =
      code === "TIMEOUT"
        ? `TTS synthesis timed out after ${timeoutMs}ms`
        : code === "CANCELLED"
          ? "TTS synthesis cancelled"
          : error instanceof Error
            ? error.message
            : String(error);
    finalize({
      status: code === "CANCELLED" ? "aborted" : "error",
      errorCode: code,
      errorMessage: message,
    });
    const mapped = mapTtsError(code);
    return respondOpenAIError(c, mapped.status, {
      message,
      type: mapped.type,
      code: mapped.openaiCode,
    });
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk);
      void (async () => {
        try {
          while (true) {
            const next = await iterator.next();
            if (next.done) {
              finalize({ status: "success" });
              controller.close();
              return;
            }
            const event = next.value;
            if (event.type === "audio") {
              totalBytes += event.chunk.byteLength;
              controller.enqueue(event.chunk);
              continue;
            }
            if (event.type === "done") {
              usage = event.usage;
              finalize({ status: "success" });
              controller.close();
              return;
            }
            const effectiveCode: TtsErrorCode =
              timedOut && event.code === "CANCELLED" ? "TIMEOUT" : event.code;
            const effectiveMessage =
              timedOut && event.code === "CANCELLED"
                ? `TTS synthesis timed out after ${timeoutMs}ms`
                : event.message;
            finalize({
              status: effectiveCode === "CANCELLED" ? "aborted" : "error",
              errorCode: effectiveCode,
              errorMessage: effectiveMessage,
            });
            controller.error(new Error(effectiveMessage));
            return;
          }
        } catch (error) {
          const code: TtsErrorCode = timedOut
            ? "TIMEOUT"
            : clientAborted || attemptController.signal.aborted
              ? "CANCELLED"
              : "PROVIDER_ERROR";
          const message =
            code === "TIMEOUT"
              ? `TTS synthesis timed out after ${timeoutMs}ms`
              : code === "CANCELLED"
                ? "TTS synthesis cancelled"
                : error instanceof Error
                  ? error.message
                  : String(error);
          finalize({
            status: code === "CANCELLED" ? "aborted" : "error",
            errorCode: code,
            errorMessage: message,
          });
          if (!clientAborted) {
            try {
              controller.error(error);
            } catch {
              // Stream may already be closed/cancelled by downstream consumer.
            }
          }
        } finally {
          await iterator.return?.();
        }
      })();
    },
    cancel() {
      clientAborted = true;
      if (!attemptController.signal.aborted) {
        attemptController.abort();
      }
      void iterator.return?.();
      finalize({
        status: "aborted",
        errorCode: "CANCELLED",
        errorMessage: "Client disconnected from TTS stream",
      });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": TTS_CONTENT_TYPE,
      "X-Request-Id": requestId,
      "Cache-Control": "no-store",
    },
  });
}
