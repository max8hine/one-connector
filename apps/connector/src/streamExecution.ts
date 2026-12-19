import crypto from "node:crypto";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  type ChatStreamRequest,
  ChatStreamRequestSchema,
  type RequestStatus,
  type SourceType,
  type StreamEvent,
  type Usage,
} from "@one-connector/contracts";
import {
  ProfileNotFoundError,
  type ProviderRegistry,
  TitleStreamFilter,
  resolveGlobalProfile,
  wrapUntrustedPrompt,
} from "@one-connector/provider-core";
import type { ConnectorConfig } from "./config.ts";
import { type ConnectorDatabase, SessionNotFoundError, SessionScopeMismatchError } from "./db.ts";
import type { JobManager } from "./jobManager.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import { deleteProviderConversations } from "./sessionHelpers.ts";

const SSE_KEEPALIVE_INTERVAL_MS = 15_000;
const PROMPT_PREVIEW_MAX_CHARS = 160;

export interface StreamDeps {
  readonly config: ConnectorConfig;
  readonly db: ConnectorDatabase;
  readonly registry: ProviderRegistry;
  readonly jobManager: JobManager;
  readonly securityGuard?: SecurityGuard;
}

interface SseStreamWriter {
  writeSSE(message: { data: string }): Promise<void>;
  write(data: string): Promise<unknown>;
}

/**
 * Buffers early events before `streamSSE` opens and detaches cleanly if the client
 * socket aborts, allowing the underlying provider turn to finish in the background.
 */
class DetachedSseRelay {
  readonly #pending: StreamEvent[] = [];
  #stream: SseStreamWriter | null = null;
  #disconnected = false;
  #closed = false;
  #writeChain: Promise<void> = Promise.resolve();
  #resolveDone: (() => void) | null = null;

  constructor(initialAborted: boolean) {
    this.#disconnected = initialAborted;
  }

  push(event: StreamEvent): void {
    if (this.#disconnected || this.#closed) return;

    if (!this.#stream) {
      this.#pending.push(event);
      return;
    }

    const target = this.#stream;
    this.#writeChain = this.#writeChain.then(async () => {
      if (this.#disconnected) return;
      try {
        await target.writeSSE({ data: JSON.stringify(event) });
      } catch {
        this.#detach();
      }
    });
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
      this.push(next);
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
    req = parsed.data;
  }

  const promptPreview = req.userPrompt.slice(0, PROMPT_PREVIEW_MAX_CHARS);

  let profile;
  try {
    profile = resolveGlobalProfile(deps.config.profilesDir);
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      return c.json({ error: error.message }, 404);
    }
    throw error;
  }

  if (req.systemContext && !profile.allowSystemContext) {
    return c.json({ error: "Custom systemContext is not allowed" }, 400);
  }

  const instance = deps.registry.getInstance(req.provider);
  if (!instance) {
    return c.json({ error: `Unknown provider instance: ${req.provider}` }, 404);
  }

  if (req.sessionId && !instance.capabilities.sessionResume) {
    return c.json(
      { error: `Provider "${instance.instanceId}" does not support sessionResume` },
      400,
    );
  }

  let session;
  try {
    session = deps.db.resolveOrCreateSession({
      requestedSessionId: req.sessionId,
      fallbackSessionId: crypto.randomUUID(),
      sourceId: source.sourceId,
      actorKey,
      providerInstanceId: instance.instanceId,
    });
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      const notFoundRow = deps.db.insertRequestLog({
        id: requestId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceFeature,
        actorKey,
        providerInstanceId: instance.instanceId,
        sessionId: req.sessionId ?? null,
        status: "error",
        durationMs: 0,
        promptPreview,
        errorMessage: error.message,
      });
      deps.jobManager.publishLogCreated(notFoundRow);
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
        deps.securityGuard?.recordSessionHijack({
          sourceId: source.sourceId,
          actorKey,
          requestId,
          sessionId: req.sessionId ?? "",
        });
      }
      const blockedRow = deps.db.insertRequestLog({
        id: requestId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceFeature,
        actorKey,
        providerInstanceId: instance.instanceId,
        sessionId: req.sessionId ?? null,
        status: "blocked",
        durationMs: 0,
        promptPreview,
        errorMessage: error.message,
      });
      deps.jobManager.publishLogCreated(blockedRow);
      return c.json({ error: error.message }, 403);
    }
    throw error;
  }

  if (!req.sessionId && deps.config.maxSessionsPerUser > 0) {
    const evicted = deps.db.evictExcessUserSessions({
      sourceId: source.sourceId,
      actorKey,
      maxSessions: deps.config.maxSessionsPerUser,
      excludeSessionIds: [...deps.jobManager.getActiveSessionIds(), session.sessionId],
    });
    if (evicted.length > 0) {
      void deleteProviderConversations(deps.registry, evicted);
    }
  }

  if (deps.jobManager.hasActiveJobForSession(session.sessionId)) {
    const busyRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey,
      providerInstanceId: instance.instanceId,
      sessionId: session.sessionId,
      providerConversationId: session.providerConversationId,
      status: "busy",
      durationMs: 0,
      promptPreview,
      errorMessage: "Another turn is currently in progress for this session",
    });
    deps.jobManager.publishLogCreated(busyRow);

    return c.json(
      {
        type: "error",
        code: "SESSION_BUSY",
        message: "Another turn is currently in progress for this session.",
      },
      409,
    );
  }

  const jobHandle = deps.jobManager.tryAcquire({
    id: requestId,
    sourceId: source.sourceId,
    sourceType: source.sourceType,
    sourceFeature,
    providerInstanceId: instance.instanceId,
    sessionId: session.sessionId,
    maxDurationMs: deps.config.defaultTurnTimeoutMs,
  });

  if (!jobHandle) {
    const busyRow = deps.db.insertRequestLog({
      id: requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey,
      providerInstanceId: instance.instanceId,
      sessionId: session.sessionId,
      providerConversationId: session.providerConversationId,
      status: "busy",
      durationMs: 0,
      promptPreview,
      errorMessage: "Server at maximum concurrent jobs",
    });
    deps.jobManager.publishLogCreated(busyRow);

    return c.json(
      {
        type: "error",
        code: "BUSY",
        message: "Connector is currently busy; please retry shortly.",
      },
      429,
    );
  }

  const turnId = crypto.randomUUID();
  deps.db.insertSessionTurn({
    id: turnId,
    sessionId: session.sessionId,
    requestId,
    userPrompt: req.userPrompt,
    assistantResponse: null,
    status: "running",
  });
  jobHandle.setLiveTurn(turnId);

  const wrappedPrompt = wrapUntrustedPrompt(req.userPrompt, {
    generateTitle: req.generateTitle,
  });
  const requestSignal = c.req.raw.signal;
  const relay = new DetachedSseRelay(requestSignal.aborted);

  const runDetachedTurn = async () => {
    const startedAt = performance.now();
    const titleFilter = req.generateTitle ? new TitleStreamFilter() : undefined;
    let providerDurationMs: number | undefined;
    let finalStatus: RequestStatus = "success";
    let terminalJobState: "completed" | "failed" | "cancelled" = "completed";
    let exitCode: number | undefined;
    let usage: Usage | undefined;
    let errorMessage: string | undefined;
    let stderrTail: string | undefined;
    let providerConversationId = session.providerConversationId;
    let assistantResponse = "";
    let latestTitle: string | undefined = session.title ?? undefined;

    try {
      relay.push({
        type: "meta",
        requestId,
        sessionId: session.sessionId,
        provider: instance.instanceId,
        ...(latestTitle ? { title: latestTitle } : {}),
      });

      jobHandle.markRunning();

      const sourceModel =
        instance.driverKind === "antigravity" &&
        deps.config.sourceModelMap &&
        Object.hasOwn(deps.config.sourceModelMap, source.sourceId)
          ? deps.config.sourceModelMap[source.sourceId]
          : undefined;

      for await (const event of instance.streamTurn({
        wrappedPrompt,
        profileDir: profile.dir,
        settingsPath: profile.settingsPath,
        providerConversationId: session.providerConversationId ?? undefined,
        ...(sourceModel ? { model: sourceModel } : {}),
        timeoutMs: deps.config.defaultTurnTimeoutMs,
        maxOutputChars: deps.config.maxOutputChars,
        signal: jobHandle.signal,
        onPid: (pid) => jobHandle.attachPid(pid),
      })) {
        if (event.type === "conversation") {
          providerConversationId = event.providerConversationId;
          deps.db.updateSessionConversationId(session.sessionId, event.providerConversationId);
        } else if (event.type === "delta") {
          const visibleText = titleFilter ? titleFilter.push(event.text) : event.text;
          if (visibleText.length > 0) {
            assistantResponse += visibleText;
            jobHandle.appendLiveResponse(visibleText);
            relay.push({ type: "delta", text: visibleText });
          }
        } else if (event.type === "done") {
          if (titleFilter) {
            const flushed = titleFilter.flush();
            if (flushed.trailingText.length > 0) {
              assistantResponse += flushed.trailingText;
              jobHandle.appendLiveResponse(flushed.trailingText);
              relay.push({ type: "delta", text: flushed.trailingText });
            }
            if (flushed.title) {
              latestTitle = flushed.title;
              deps.db.updateSessionTitle(session.sessionId, flushed.title);
            }
          }
          providerDurationMs = performance.now() - startedAt;
          usage = event.usage;
          exitCode = event.exitCode;
          stderrTail = event.stderrTail;
          finalStatus = "success";
          terminalJobState = "completed";
          relay.push({
            type: "done",
            sessionId: session.sessionId,
            ...(latestTitle ? { title: latestTitle } : {}),
            usage: event.usage,
          });
        } else if (event.type === "error") {
          providerDurationMs = performance.now() - startedAt;
          exitCode = event.exitCode;
          errorMessage = event.message;
          stderrTail = event.stderrTail;
          if (event.code === "CANCELLED" || jobHandle.signal.aborted) {
            finalStatus = "aborted";
            terminalJobState = "cancelled";
          } else {
            finalStatus = "error";
            terminalJobState = "failed";
          }
          relay.push({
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
      errorMessage = error instanceof Error ? error.message : String(error);
      relay.push({
        type: "error",
        code: jobHandle.signal.aborted ? "CANCELLED" : "PROVIDER_ERROR",
        message: errorMessage,
      });
    } finally {
      const durationMs = Math.max(
        0,
        Math.round(providerDurationMs ?? performance.now() - startedAt),
      );

      // Commit final turn & log BEFORE releasing the JobManager slot so polling never sees a gap.
      deps.db.updateSessionTurn({
        id: turnId,
        assistantResponse: assistantResponse.length > 0 ? assistantResponse : null,
        status: finalStatus,
      });

      const logRow = deps.db.insertRequestLog({
        id: requestId,
        sourceId: source.sourceId,
        sourceType: source.sourceType,
        sourceFeature,
        actorKey,
        providerInstanceId: instance.instanceId,
        sessionId: session.sessionId,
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
      relay.close();

      if (source.sourceType === "tunnel") {
        if (finalStatus === "success") {
          deps.securityGuard?.recordSuccess();
        } else if (finalStatus === "error") {
          if (errorMessage?.includes("output exceeded limit")) {
            deps.securityGuard?.recordOutputLimitExceeded({
              sourceId: source.sourceId,
              actorKey,
              requestId,
            });
          } else {
            deps.securityGuard?.recordProviderError({
              sourceId: source.sourceId,
              actorKey,
              requestId,
              detail: errorMessage ?? "Provider execution failed",
            });
          }
        }
      }
    }
  };

  void runDetachedTurn().catch((err: unknown) => {
    console.error("[one-connector] Unexpected detached turn failure:", err);
  });

  return streamSSE(c, (stream) => relay.pump(stream, requestSignal));
}
