import crypto from "node:crypto";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  type ChatStreamRequest,
  createChatStreamRequestSchema,
  type RequestStatus,
  type SourceType,
  type StreamErrorCode,
  type Usage,
} from "@one-connector/contracts";
import {
  ProfileNotFoundError,
  type ProviderRegistry,
  ResponseMetadataFilter,
  wrapUntrustedPrompt,
} from "@one-connector/provider-core";
import type { ConnectorConfig } from "./config.ts";
import { type ConnectorDatabase, SessionNotFoundError, SessionScopeMismatchError } from "./db.ts";
import type { JobManager } from "./jobManager.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import { deleteProviderConversations } from "./sessionHelpers.ts";
import {
  resolveSourceEffectiveModel,
  resolveSourceMaxPromptChars,
  resolveSourcePinnedModel,
  resolveSourcePolicy,
} from "./sourcePolicy.ts";

const SSE_KEEPALIVE_INTERVAL_MS = 15_000;
export const PROMPT_PREVIEW_MAX_CHARS = 160;

export interface StreamDeps {
  readonly config: ConnectorConfig;
  readonly db: ConnectorDatabase;
  readonly registry: ProviderRegistry;
  readonly jobManager: JobManager;
  readonly securityGuard?: SecurityGuard;
}

export interface SseStreamWriter {
  writeSSE(message: { data: string }): Promise<void>;
  write(data: string): Promise<unknown>;
}

/**
 * Buffers early SSE frames before `streamSSE` opens and detaches cleanly if the
 * client socket aborts, allowing the underlying provider turn to finish in the
 * background without losing DB logs or leaking child processes.
 */
export class DetachedSseRelay {
  readonly #pending: string[] = [];
  #stream: SseStreamWriter | null = null;
  #disconnected = false;
  #closed = false;
  #writeChain: Promise<void> = Promise.resolve();
  #resolveDone: (() => void) | null = null;

  constructor(initialAborted: boolean) {
    this.#disconnected = initialAborted;
  }

  pushData(data: string): void {
    if (this.#disconnected || this.#closed) return;

    if (!this.#stream) {
      this.#pending.push(data);
      return;
    }

    const target = this.#stream;
    this.#writeChain = this.#writeChain.then(async () => {
      if (this.#disconnected) return;
      try {
        await target.writeSSE({ data });
      } catch {
        this.#detach();
      }
    });
  }

  pushJson(payload: unknown): void {
    this.pushData(JSON.stringify(payload));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    void this.#writeChain.finally(() => {
      this.#resolveDone?.();
      this.#resolveDone = null;
    });
  }

  async pump(stream: SseStreamWriter, requestSignal: AbortSignal): Promise<void> {
    if (this.#disconnected || requestSignal.aborted) {
      this.#detach();
      return;
    }

    this.#stream = stream;

    while (this.#pending.length > 0 && !this.#disconnected) {
      const next = this.#pending.shift()!;
      this.pushData(next);
    }

    await this.#writeChain;

    if (this.#closed || this.#disconnected) {
      return;
    }

    const keepalive = setInterval(() => {
      if (this.#disconnected || this.#closed) return;
      void stream.write(": keepalive\n\n").catch(() => {
        this.#detach();
      });
    }, SSE_KEEPALIVE_INTERVAL_MS);
    keepalive.unref();

    const onAbort = () => {
      this.#detach();
    };
    requestSignal.addEventListener("abort", onAbort, { once: true });

    try {
      await new Promise<void>((resolve) => {
        if (this.#closed || this.#disconnected) {
          resolve();
          return;
        }
        this.#resolveDone = resolve;
      });
    } finally {
      clearInterval(keepalive);
      requestSignal.removeEventListener("abort", onAbort);
      this.#stream = null;
    }
  }

  #detach(): void {
    if (this.#disconnected) return;
    this.#disconnected = true;
    this.#stream = null;
    this.#pending.length = 0;
    this.#resolveDone?.();
    this.#resolveDone = null;
  }
}

export type TurnEvent =
  | {
      readonly type: "meta";
      readonly requestId: string;
      readonly sessionId?: string;
      readonly provider: string;
      readonly title?: string;
    }
  | { readonly type: "delta"; readonly text: string }
  | {
      readonly type: "done";
      readonly sessionId?: string;
      readonly title?: string;
      readonly followUps?: readonly string[];
      readonly usage?: Usage;
    }
  | { readonly type: "error"; readonly code: StreamErrorCode; readonly message: string };

export type StartTurnErrorCode =
  | "INVALID_REQUEST"
  | "PROFILE_NOT_FOUND"
  | "SYSTEM_CONTEXT_NOT_ALLOWED"
  | "UNKNOWN_PROVIDER"
  | "SESSION_RESUME_UNSUPPORTED"
  | "SESSION_NOT_FOUND"
  | "SESSION_SCOPE_MISMATCH"
  | "SESSION_BUSY"
  | "BUSY";

export interface StartTurnFailure {
  readonly ok: false;
  readonly status: 400 | 403 | 404 | 409 | 429;
  readonly code: StartTurnErrorCode;
  readonly message: string;
}

export interface TurnCompletionResult {
  readonly status: RequestStatus;
  readonly sessionId: string | null;
  readonly assistantResponse: string;
  readonly title?: string;
  readonly followUps?: readonly string[];
  readonly usage?: Usage;
  readonly errorCode?: StreamErrorCode;
  readonly errorMessage?: string;
}

export interface StartTurnSuccess {
  readonly ok: true;
  readonly sessionId: string | null;
  readonly providerInstanceId: string;
  readonly effectiveModel?: string;
  readonly completion: Promise<TurnCompletionResult>;
}

export type StartTurnResult = StartTurnFailure | StartTurnSuccess;

export interface StartConnectorTurnParams {
  readonly requestId: string;
  readonly sourceId: string;
  readonly sourceType: SourceType;
  readonly sourceFeature: string | null;
  readonly actorKey: string | null;
  readonly providerInstanceId: string;
  readonly userPrompt: string;
  readonly promptPreview?: string;
  readonly sessionId?: string;
  readonly store?: boolean;
  readonly generateTitle?: boolean;
  readonly generateFollowUps?: boolean;
  readonly hasSystemContext?: boolean;
  readonly onEvent?: (event: TurnEvent) => void;
  readonly onFinish?: () => void;
}

export function resolveEffectiveAntigravityModel(
  config: ConnectorConfig,
  sourceId: string,
  sourceFeature?: string | null,
): string | undefined {
  return resolveSourceEffectiveModel(config, sourceId, "antigravity", sourceFeature);
}

/**
 * Shared detached turn execution engine used by both OpenAI-compatible
 * `/v1/chat/completions` and loopback-only `/admin/playground/stream`. Enforces
 * global profile rules, session scoping, concurrency caps, SQLite
 * commit-before-release, and SecurityGuard anomaly accounting identically across
 * wire protocols.
 */
export function startConnectorTurn(
  deps: StreamDeps,
  params: StartConnectorTurnParams,
): StartTurnResult {
  const promptPreview = (params.promptPreview ?? params.userPrompt).slice(
    0,
    PROMPT_PREVIEW_MAX_CHARS,
  );

  let sourcePolicy;
  try {
    sourcePolicy = resolveSourcePolicy(deps.config, params.sourceId, params.sourceFeature);
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      return {
        ok: false,
        status: 404,
        code: "PROFILE_NOT_FOUND",
        message: error.message,
      };
    }
    throw error;
  }
  const profile = sourcePolicy.profile;

  if (params.hasSystemContext && !profile.allowSystemContext) {
    return {
      ok: false,
      status: 400,
      code: "SYSTEM_CONTEXT_NOT_ALLOWED",
      message: "Custom systemContext is not allowed",
    };
  }

  if (params.store === false && params.sessionId) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "store: false cannot be combined with sessionId / X-Session-Id",
    };
  }

  const persistSession = params.store !== false;

  const instance = deps.registry.getInstance(params.providerInstanceId);
  if (!instance) {
    return {
      ok: false,
      status: 404,
      code: "UNKNOWN_PROVIDER",
      message: `Unknown provider instance: ${params.providerInstanceId}`,
    };
  }

  if (params.sessionId && !instance.capabilities.sessionResume) {
    return {
      ok: false,
      status: 400,
      code: "SESSION_RESUME_UNSUPPORTED",
      message: `Provider "${instance.instanceId}" does not support sessionResume`,
    };
  }

  let session: {
    readonly sessionId: string;
    readonly providerConversationId: string | null;
    readonly title: string | null;
  } | null = null;

  if (persistSession) {
    try {
      session = deps.db.resolveOrCreateSession({
        requestedSessionId: params.sessionId,
        fallbackSessionId: crypto.randomUUID(),
        sourceId: params.sourceId,
        actorKey: params.actorKey,
        providerInstanceId: instance.instanceId,
      });
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        const notFoundRow = deps.db.insertRequestLog({
          id: params.requestId,
          sourceId: params.sourceId,
          sourceType: params.sourceType,
          sourceFeature: params.sourceFeature,
          actorKey: params.actorKey,
          providerInstanceId: instance.instanceId,
          sessionId: params.sessionId ?? null,
          status: "error",
          durationMs: 0,
          promptPreview,
          errorMessage: error.message,
        });
        deps.jobManager.publishLogCreated(notFoundRow);
        return {
          ok: false,
          status: 404,
          code: "SESSION_NOT_FOUND",
          message: error.message,
        };
      }
      if (error instanceof SessionScopeMismatchError) {
        if (params.sourceType === "tunnel") {
          deps.securityGuard?.recordSessionHijack({
            sourceId: params.sourceId,
            actorKey: params.actorKey,
            requestId: params.requestId,
            sessionId: params.sessionId ?? "",
          });
        }
        const blockedRow = deps.db.insertRequestLog({
          id: params.requestId,
          sourceId: params.sourceId,
          sourceType: params.sourceType,
          sourceFeature: params.sourceFeature,
          actorKey: params.actorKey,
          providerInstanceId: instance.instanceId,
          sessionId: params.sessionId ?? null,
          status: "blocked",
          durationMs: 0,
          promptPreview,
          errorMessage: error.message,
        });
        deps.jobManager.publishLogCreated(blockedRow);
        return {
          ok: false,
          status: 403,
          code: "SESSION_SCOPE_MISMATCH",
          message: error.message,
        };
      }
      throw error;
    }

    if (!params.sessionId && deps.config.maxSessionsPerUser > 0) {
      const evicted = deps.db.evictExcessUserSessions({
        sourceId: params.sourceId,
        actorKey: params.actorKey,
        maxSessions: deps.config.maxSessionsPerUser,
        excludeSessionIds: [...deps.jobManager.getActiveSessionIds(), session.sessionId],
      });
      if (evicted.length > 0) {
        void deleteProviderConversations(deps.registry, evicted);
      }
    }

    if (deps.jobManager.hasActiveJobForSession(session.sessionId)) {
      const busyRow = deps.db.insertRequestLog({
        id: params.requestId,
        sourceId: params.sourceId,
        sourceType: params.sourceType,
        sourceFeature: params.sourceFeature,
        actorKey: params.actorKey,
        providerInstanceId: instance.instanceId,
        sessionId: session.sessionId,
        providerConversationId: session.providerConversationId,
        status: "busy",
        durationMs: 0,
        promptPreview,
        errorMessage: "Another turn is currently in progress for this session",
      });
      deps.jobManager.publishLogCreated(busyRow);

      return {
        ok: false,
        status: 409,
        code: "SESSION_BUSY",
        message: "Another turn is currently in progress for this session.",
      };
    }
  }

  const sessionId = session?.sessionId ?? null;

  const jobHandle = deps.jobManager.tryAcquire({
    id: params.requestId,
    sourceId: params.sourceId,
    sourceType: params.sourceType,
    sourceFeature: params.sourceFeature,
    providerInstanceId: instance.instanceId,
    sessionId,
    maxDurationMs: deps.config.defaultTurnTimeoutMs,
  });

  if (!jobHandle) {
    const busyRow = deps.db.insertRequestLog({
      id: params.requestId,
      sourceId: params.sourceId,
      sourceType: params.sourceType,
      sourceFeature: params.sourceFeature,
      actorKey: params.actorKey,
      providerInstanceId: instance.instanceId,
      sessionId,
      providerConversationId: session?.providerConversationId ?? null,
      status: "busy",
      durationMs: 0,
      promptPreview,
      errorMessage: "Server at maximum concurrent jobs",
    });
    deps.jobManager.publishLogCreated(busyRow);

    return {
      ok: false,
      status: 429,
      code: "BUSY",
      message: "Connector is currently busy; please retry shortly.",
    };
  }

  let turnId: string | null = null;
  if (sessionId) {
    turnId = crypto.randomUUID();
    deps.db.insertSessionTurn({
      id: turnId,
      sessionId,
      requestId: params.requestId,
      userPrompt: params.userPrompt,
      assistantResponse: null,
      status: "running",
    });
    jobHandle.setLiveTurn(turnId);
  }

  const wrappedPrompt = wrapUntrustedPrompt(params.userPrompt, {
    generateTitle: params.generateTitle,
    generateFollowUps: params.generateFollowUps,
  });

  const sourceModel = resolveSourcePinnedModel(
    deps.config,
    params.sourceId,
    instance.driverKind,
    params.sourceFeature,
  );

  const effectiveModel = resolveSourceEffectiveModel(
    deps.config,
    params.sourceId,
    instance.driverKind,
    params.sourceFeature,
  );

  const runDetachedTurn = async (): Promise<TurnCompletionResult> => {
    const startedAt = performance.now();
    const metadataFilter =
      params.generateTitle || params.generateFollowUps
        ? new ResponseMetadataFilter({
            extractTitle: params.generateTitle,
            extractFollowUps: params.generateFollowUps,
          })
        : undefined;
    let providerDurationMs: number | undefined;
    let finalStatus: RequestStatus = "success";
    let terminalJobState: "completed" | "failed" | "cancelled" = "completed";
    let exitCode: number | undefined;
    let usage: Usage | undefined;
    let errorCode: StreamErrorCode | undefined;
    let errorMessage: string | undefined;
    let stderrTail: string | undefined;
    let providerConversationId = session?.providerConversationId ?? null;
    let assistantResponse = "";
    let latestTitle: string | undefined = session?.title ?? undefined;
    let followUps: string[] | undefined;

    try {
      params.onEvent?.({
        type: "meta",
        requestId: params.requestId,
        ...(sessionId ? { sessionId } : {}),
        provider: instance.instanceId,
        ...(latestTitle ? { title: latestTitle } : {}),
      });

      jobHandle.markRunning();

      for await (const event of instance.streamTurn({
        wrappedPrompt,
        profileDir: profile.dir,
        settingsPath: profile.settingsPath,
        providerConversationId: session?.providerConversationId ?? undefined,
        ...(sourceModel ? { model: sourceModel } : {}),
        timeoutMs: deps.config.defaultTurnTimeoutMs,
        maxOutputChars: deps.config.maxOutputChars,
        signal: jobHandle.signal,
        onPid: (pid) => jobHandle.attachPid(pid),
      })) {
        if (event.type === "conversation") {
          providerConversationId = event.providerConversationId;
          if (sessionId) {
            deps.db.updateSessionConversationId(sessionId, event.providerConversationId);
          }
        } else if (event.type === "delta") {
          const visibleText = metadataFilter ? metadataFilter.push(event.text) : event.text;
          if (visibleText.length > 0) {
            assistantResponse += visibleText;
            if (sessionId) {
              jobHandle.appendLiveResponse(visibleText);
            }
            params.onEvent?.({ type: "delta", text: visibleText });
          }
        } else if (event.type === "done") {
          if (metadataFilter) {
            const flushed = metadataFilter.flush();
            if (flushed.trailingText.length > 0) {
              assistantResponse += flushed.trailingText;
              if (sessionId) {
                jobHandle.appendLiveResponse(flushed.trailingText);
              }
              params.onEvent?.({ type: "delta", text: flushed.trailingText });
            }
            if (flushed.title) {
              latestTitle = flushed.title;
              if (sessionId) {
                deps.db.updateSessionTitle(sessionId, flushed.title);
              }
            }
            if (flushed.followUps) {
              followUps = flushed.followUps;
            }
          }
          providerDurationMs = performance.now() - startedAt;
          usage = event.usage;
          exitCode = event.exitCode;
          stderrTail = event.stderrTail;
          finalStatus = "success";
          terminalJobState = "completed";
          params.onEvent?.({
            type: "done",
            ...(sessionId ? { sessionId } : {}),
            ...(latestTitle ? { title: latestTitle } : {}),
            ...(followUps ? { followUps } : {}),
            usage: event.usage,
          });
        } else if (event.type === "error") {
          providerDurationMs = performance.now() - startedAt;
          exitCode = event.exitCode;
          errorCode = event.code;
          errorMessage = event.message;
          stderrTail = event.stderrTail;
          if (event.code === "CANCELLED" || jobHandle.signal.aborted) {
            finalStatus = "aborted";
            terminalJobState = "cancelled";
          } else {
            finalStatus = "error";
            terminalJobState = "failed";
          }
          params.onEvent?.({
            type: "error",
            code: event.code,
            message: event.message,
          });
        }
      }
    } catch (error: unknown) {
      providerDurationMs ??= performance.now() - startedAt;
      finalStatus = jobHandle.signal.aborted ? "aborted" : "error";
      terminalJobState = jobHandle.signal.aborted ? "cancelled" : "failed";
      errorCode = jobHandle.signal.aborted ? "CANCELLED" : "PROVIDER_ERROR";
      errorMessage = error instanceof Error ? error.message : String(error);
      params.onEvent?.({
        type: "error",
        code: errorCode,
        message: errorMessage,
      });
    } finally {
      const durationMs = Math.max(
        0,
        Math.round(providerDurationMs ?? performance.now() - startedAt),
      );

      // Commit final turn & log BEFORE releasing the JobManager slot so polling never sees a gap.
      if (turnId) {
        deps.db.updateSessionTurn({
          id: turnId,
          assistantResponse: assistantResponse.length > 0 ? assistantResponse : null,
          followUps: finalStatus === "success" ? (followUps ?? null) : null,
          status: finalStatus,
        });
      }

      const logRow = deps.db.insertRequestLog({
        id: params.requestId,
        sourceId: params.sourceId,
        sourceType: params.sourceType,
        sourceFeature: params.sourceFeature,
        actorKey: params.actorKey,
        providerInstanceId: instance.instanceId,
        sessionId,
        providerConversationId,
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
      params.onFinish?.();

      if (!persistSession && providerConversationId) {
        void deleteProviderConversations(deps.registry, [
          {
            sessionId: params.requestId,
            providerInstanceId: instance.instanceId,
            providerConversationId,
          },
        ]);
      }

      if (params.sourceType === "tunnel") {
        if (finalStatus === "success") {
          deps.securityGuard?.recordSuccess();
        } else if (finalStatus === "error") {
          if (errorMessage?.includes("output exceeded limit")) {
            deps.securityGuard?.recordOutputLimitExceeded({
              sourceId: params.sourceId,
              actorKey: params.actorKey,
              requestId: params.requestId,
            });
          } else {
            deps.securityGuard?.recordProviderError({
              sourceId: params.sourceId,
              actorKey: params.actorKey,
              requestId: params.requestId,
              detail: errorMessage ?? "Provider execution failed",
            });
          }
        }
      }
    }

    return {
      status: finalStatus,
      sessionId,
      assistantResponse,
      ...(latestTitle ? { title: latestTitle } : {}),
      ...(followUps ? { followUps } : {}),
      ...(usage ? { usage } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    };
  };

  const completion = runDetachedTurn();
  void completion.catch((err: unknown) => {
    console.error("[one-connector] Unexpected detached turn failure:", err);
  });

  return {
    ok: true,
    sessionId,
    providerInstanceId: instance.instanceId,
    effectiveModel,
    completion,
  };
}

export async function handleChatStreamRequest(
  c: Context,
  deps: StreamDeps,
  source: {
    readonly sourceId: string;
    readonly sourceType: SourceType;
    readonly requestId?: string;
    readonly actorKey?: string;
    readonly parsedRequest?: ChatStreamRequest;
  },
): Promise<Response> {
  const incomingRequestId = source.requestId ?? c.req.header("x-request-id")?.trim();
  const requestId =
    incomingRequestId && incomingRequestId.length <= 128 ? incomingRequestId : crypto.randomUUID();
  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || null;
  const actorKey = source.actorKey ?? null;

  c.header("X-Request-Id", requestId);

  let req: ChatStreamRequest;
  if (source.parsedRequest) {
    req = source.parsedRequest;
  } else {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const maxPromptChars = resolveSourceMaxPromptChars(deps.config, source.sourceId, sourceFeature);
    const parsed = createChatStreamRequestSchema(maxPromptChars).safeParse(rawBody);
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
    req = parsed.data;
  }

  const requestSignal = c.req.raw.signal;
  const relay = new DetachedSseRelay(requestSignal.aborted);

  const started = startConnectorTurn(deps, {
    requestId,
    sourceId: source.sourceId,
    sourceType: source.sourceType,
    sourceFeature,
    actorKey,
    providerInstanceId: req.provider,
    userPrompt: req.userPrompt,
    sessionId: req.sessionId,
    generateTitle: req.generateTitle,
    generateFollowUps: req.generateFollowUps,
    hasSystemContext: Boolean(req.systemContext),
    onEvent: (event) => relay.pushJson(event),
    onFinish: () => relay.close(),
  });

  if (!started.ok) {
    relay.close();
    if (
      started.code === "SESSION_NOT_FOUND" ||
      started.code === "SESSION_BUSY" ||
      started.code === "BUSY"
    ) {
      return c.json(
        {
          type: "error",
          code: started.code,
          message: started.message,
        },
        started.status,
      );
    }
    return c.json({ error: started.message }, started.status);
  }

  return streamSSE(c, (stream) => relay.pump(stream, requestSignal));
}
