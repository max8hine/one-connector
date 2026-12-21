import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { streamSSE } from "hono/streaming";
import {
  MAX_USER_PROMPT_CHARS,
  type OpenAIChatCompletionChunk,
  type OpenAIChatCompletionResponse,
  OpenAIChatCompletionRequestSchema,
  type OpenAIChatMessage,
  type OpenAIErrorBody,
  type OpenAIErrorType,
  type OpenAIModel,
  type OpenAIModelListResponse,
  type OpenAIUsage,
  SessionIdSchema,
  TTS_MODEL,
  type Usage,
} from "@one-connector/contracts";
import { ProfileNotFoundError } from "@one-connector/provider-core";
import type { SecurityGuard } from "./security/securityGuard.ts";
import type { TunnelVariables } from "./security/securityMiddleware.ts";
import {
  resolveSourceEffectiveModel,
  resolveSourceMaxPromptChars,
  resolveSourcePolicy,
  resolveSourceRateLimits,
} from "./sourcePolicy.ts";
import {
  DetachedSseRelay,
  PROMPT_PREVIEW_MAX_CHARS,
  resolveEffectiveAntigravityModel,
  startConnectorTurn,
  type StartTurnFailure,
  type StreamDeps,
} from "./streamExecution.ts";

export interface OpenAICompatDeps extends StreamDeps {
  readonly securityGuard: SecurityGuard;
  readonly startedAtMs: number;
}

export function isOpenAICompatPath(reqPath: string): boolean {
  return reqPath === "/v1" || reqPath.startsWith("/v1/");
}

export function buildOpenAIErrorBody(input: {
  readonly message: string;
  readonly type: OpenAIErrorType;
  readonly param?: string | null;
  readonly code?: string | null;
}): OpenAIErrorBody {
  return {
    error: {
      message: input.message,
      type: input.type,
      param: input.param ?? null,
      code: input.code ?? null,
    },
  };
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

export interface ResolvedOpenAIModel {
  readonly providerInstanceId: string;
  readonly responseModel: string;
}

/**
 * Resolves an OpenAI `model` string to a registered provider instance while
 * strictly preserving OneConnector's server-side model pinning.
 *
 * Accepted values:
 * - A registered provider instance ID (e.g. `"antigravity"`, `"mock"`)
 * - The caller's effective pinned Antigravity model (`SOURCE_MODEL_MAP[sourceId]` or `AGY_DEFAULT_MODEL`)
 * - `"default"` / `"auto"` (routes to `"antigravity"`, or `"mock"` when mock is the only enabled provider)
 *
 * Any unpinned or unknown model name is rejected fail-closed with `model_not_found`.
 */
export function resolveOpenAIModel(
  deps: Pick<OpenAICompatDeps, "config" | "registry">,
  sourceId: string,
  requestedModel: string,
  sourceFeature?: string | null,
): ResolvedOpenAIModel | null {
  const effectiveAgyModel = resolveEffectiveAntigravityModel(deps.config, sourceId, sourceFeature);
  const effectiveClaudeModel = resolveSourceEffectiveModel(
    deps.config,
    sourceId,
    "claude-code",
    sourceFeature,
  );

  const direct = deps.registry.getInstance(requestedModel);
  if (direct && direct.capabilities.streaming) {
    const pinned = resolveSourceEffectiveModel(
      deps.config,
      sourceId,
      direct.driverKind,
      sourceFeature,
    );
    return {
      providerInstanceId: direct.instanceId,
      responseModel: pinned ?? direct.instanceId,
    };
  }

  if (effectiveAgyModel && requestedModel === effectiveAgyModel) {
    const agy = deps.registry.getInstance("antigravity");
    if (agy) {
      return {
        providerInstanceId: agy.instanceId,
        responseModel: effectiveAgyModel,
      };
    }
  }

  if (effectiveClaudeModel && requestedModel === effectiveClaudeModel) {
    const claude = deps.registry.getInstance("claude-code");
    if (claude) {
      return {
        providerInstanceId: claude.instanceId,
        responseModel: effectiveClaudeModel,
      };
    }
  }

  if (requestedModel === "default" || requestedModel === "auto") {
    const agy = deps.registry.getInstance("antigravity");
    if (agy) {
      return {
        providerInstanceId: agy.instanceId,
        responseModel: effectiveAgyModel ?? agy.instanceId,
      };
    }
    if (deps.config.enableMockProvider) {
      const mock = deps.registry.getInstance("mock");
      if (mock) {
        return {
          providerInstanceId: mock.instanceId,
          responseModel: mock.instanceId,
        };
      }
    }
  }

  return null;
}

export function listOpenAIModels(
  deps: Pick<OpenAICompatDeps, "config" | "registry" | "startedAtMs">,
  sourceId: string,
  sourceFeature?: string | null,
): OpenAIModelListResponse {
  const created = Math.floor(deps.startedAtMs / 1_000);
  const seen = new Set<string>();
  const data: OpenAIModel[] = [];

  for (const instance of deps.registry.listInstances()) {
    if (!instance.capabilities.streaming) {
      continue;
    }
    if (!seen.has(instance.instanceId)) {
      seen.add(instance.instanceId);
      data.push({
        id: instance.instanceId,
        object: "model",
        created,
        owned_by: "one-connector",
      });
    }
  }

  const ttsModel = deps.config.ollamaTtsModel?.trim() || TTS_MODEL;
  if (deps.registry.getInstance("tts") && !seen.has(ttsModel)) {
    seen.add(ttsModel);
    data.push({
      id: ttsModel,
      object: "model",
      created,
      owned_by: "ollama",
    });
  }

  const agyInstance = deps.registry.getInstance("antigravity");
  const effectiveAgyModel = resolveEffectiveAntigravityModel(deps.config, sourceId, sourceFeature);
  if (effectiveAgyModel && agyInstance && !seen.has(effectiveAgyModel)) {
    seen.add(effectiveAgyModel);
    data.push({
      id: effectiveAgyModel,
      object: "model",
      created,
      owned_by: "antigravity",
    });
  }

  const agyImageModel = deps.config.agyImageModel?.trim();
  if (
    agyImageModel &&
    agyInstance &&
    agyInstance.capabilities.imageGeneration &&
    !seen.has(agyImageModel)
  ) {
    seen.add(agyImageModel);
    data.push({
      id: agyImageModel,
      object: "model",
      created,
      owned_by: "antigravity",
    });
  }

  const effectiveClaudeModel = resolveSourceEffectiveModel(
    deps.config,
    sourceId,
    "claude-code",
    sourceFeature,
  );
  if (
    effectiveClaudeModel &&
    deps.registry.getInstance("claude-code") &&
    !seen.has(effectiveClaudeModel)
  ) {
    seen.add(effectiveClaudeModel);
    data.push({
      id: effectiveClaudeModel,
      object: "model",
      created,
      owned_by: "claude-code",
    });
  }

  return {
    object: "list",
    data,
  };
}

function extractMessageText(message: OpenAIChatMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content.map((part) => part.text).join("\n");
}

export type ExtractedOpenAIPrompt =
  | {
      readonly ok: true;
      readonly userPrompt: string;
      readonly promptPreview: string;
      readonly inspectionText: string;
      readonly hasSystemContext: boolean;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly param: string;
      readonly message: string;
    };

export function extractOpenAIPromptFromMessages(
  messages: readonly OpenAIChatMessage[],
  options: {
    readonly allowSystemContext: boolean;
    readonly hasSessionId: boolean;
    readonly maxUserPromptChars?: number;
  },
): ExtractedOpenAIPrompt {
  const conversationTurns: Array<{ role: "user" | "assistant"; text: string }> = [];
  const allTexts: string[] = [];
  let hasSystemContext = false;

  for (const msg of messages) {
    if (msg.role === "tool" || msg.role === "function") {
      return {
        ok: false,
        code: "unsupported_role",
        param: "messages",
        message: `Role "${msg.role}" is not supported by OneConnector's sandboxed profile`,
      };
    }

    const text = extractMessageText(msg);
    allTexts.push(text);

    if (msg.role === "system" || msg.role === "developer") {
      if (!options.allowSystemContext) {
        return {
          ok: false,
          code: "system_message_not_allowed",
          param: "messages",
          message: "Custom system/developer messages are not allowed by the global profile",
        };
      }
      hasSystemContext = true;
      continue;
    }

    conversationTurns.push({ role: msg.role, text });
  }

  if (conversationTurns.length === 0) {
    return {
      ok: false,
      code: "invalid_messages",
      param: "messages",
      message: "messages must contain at least one user message",
    };
  }

  const lastTurn = conversationTurns[conversationTurns.length - 1]!;
  if (lastTurn.role !== "user") {
    return {
      ok: false,
      code: "invalid_messages",
      param: "messages",
      message: "The final message in messages must have role 'user'",
    };
  }

  const latestUserText = lastTurn.text.trim();
  if (latestUserText.length === 0) {
    return {
      ok: false,
      code: "empty_prompt",
      param: "messages",
      message: "The latest user message must not be empty",
    };
  }

  let userPrompt: string;
  if (options.hasSessionId || conversationTurns.length === 1) {
    userPrompt = latestUserText;
  } else {
    const priorLines = conversationTurns
      .slice(0, -1)
      .map((turn) => ({ role: turn.role, text: turn.text.trim() }))
      .filter((turn) => turn.text.length > 0)
      .map((turn) => `${turn.role === "assistant" ? "Assistant" : "User"}: ${turn.text}`);

    userPrompt =
      priorLines.length > 0
        ? ["Conversation history:", ...priorLines, "", "Latest user message:", latestUserText].join(
            "\n",
          )
        : latestUserText;
  }

  const maxUserPromptChars = options.maxUserPromptChars ?? MAX_USER_PROMPT_CHARS;
  if (userPrompt.length > maxUserPromptChars) {
    return {
      ok: false,
      code: "context_length_exceeded",
      param: "messages",
      message: `Combined prompt exceeds ${maxUserPromptChars} characters. Shorten messages or pass X-Session-Id for stateful multi-turn sessions.`,
    };
  }

  return {
    ok: true,
    userPrompt,
    promptPreview: latestUserText.slice(0, PROMPT_PREVIEW_MAX_CHARS),
    inspectionText: allTexts.join("\n"),
    hasSystemContext,
  };
}

function toOpenAIUsage(usage: Usage | undefined): OpenAIUsage | undefined {
  if (!usage || (usage.inputTokens === undefined && usage.outputTokens === undefined)) {
    return undefined;
  }
  const promptTokens = usage.inputTokens ?? 0;
  const completionTokens = usage.outputTokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function mapStartTurnFailureToOpenAI(c: Context, failure: StartTurnFailure): Response {
  switch (failure.code) {
    case "SESSION_SCOPE_MISMATCH":
      return respondOpenAIError(c, 403, {
        message: failure.message,
        type: "permission_error",
        param: "X-Session-Id",
        code: "session_scope_mismatch",
      });
    case "SESSION_NOT_FOUND":
      return respondOpenAIError(c, 404, {
        message: failure.message,
        type: "invalid_request_error",
        param: "X-Session-Id",
        code: "session_not_found",
      });
    case "SESSION_BUSY":
      return respondOpenAIError(c, 409, {
        message: failure.message,
        type: "rate_limit_error",
        param: "X-Session-Id",
        code: "session_busy",
      });
    case "BUSY":
      return respondOpenAIError(c, 429, {
        message: failure.message,
        type: "rate_limit_error",
        code: "busy",
      });
    case "UNKNOWN_PROVIDER":
      return respondOpenAIError(c, 404, {
        message: failure.message,
        type: "invalid_request_error",
        param: "model",
        code: "model_not_found",
      });
    default:
      return respondOpenAIError(c, failure.status, {
        message: failure.message,
        type: "invalid_request_error",
        code: failure.code.toLowerCase(),
      });
  }
}

export function handleOpenAIModels(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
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
    return respondOpenAIError(c, rateCheck.tripped ? 503 : 429, {
      message: rateCheck.reason ?? "Rate limit exceeded",
      type: rateCheck.tripped ? "server_error" : "rate_limit_error",
      code: rateCheck.tripped ? "cutoff" : "rate_limit_exceeded",
    });
  }

  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || undefined;
  return c.json(listOpenAIModels(deps, source.sourceId, sourceFeature));
}

export function handleOpenAIModelById(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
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
    return respondOpenAIError(c, rateCheck.tripped ? 503 : 429, {
      message: rateCheck.reason ?? "Rate limit exceeded",
      type: rateCheck.tripped ? "server_error" : "rate_limit_error",
      code: rateCheck.tripped ? "cutoff" : "rate_limit_exceeded",
    });
  }

  const rawModel = c.req.param("model") ?? "";
  let requestedModel = rawModel;
  try {
    requestedModel = decodeURIComponent(rawModel);
  } catch {
    requestedModel = rawModel;
  }

  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || undefined;
  const found = listOpenAIModels(deps, source.sourceId, sourceFeature).data.find(
    (model) => model.id === requestedModel,
  );
  if (!found) {
    return respondOpenAIError(c, 404, {
      message: `The model "${requestedModel}" does not exist or is not allowed by server model pinning.`,
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    });
  }

  return c.json(found);
}

export async function handleOpenAIChatCompletions(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Promise<Response> {
  const requestId = c.get("requestId");
  const source = c.get("source");
  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || "openai-compat";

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

  const parsed = OpenAIChatCompletionRequestSchema.safeParse(rawBody);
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

  // Enforce per-actor & global rate limits before model/profile/prompt work.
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

  if ((req.tools && req.tools.length > 0) || (req.functions && req.functions.length > 0)) {
    return respondOpenAIError(c, 400, {
      message: "Tool and function calling are not supported by OneConnector's sandboxed profile",
      type: "invalid_request_error",
      param: req.tools && req.tools.length > 0 ? "tools" : "functions",
      code: "unsupported_parameter",
    });
  }

  const rawSessionHeader = c.req.header("x-session-id")?.trim();
  let sessionId: string | undefined;
  if (rawSessionHeader) {
    const parsedSessionId = SessionIdSchema.safeParse(rawSessionHeader);
    if (!parsedSessionId.success) {
      return respondOpenAIError(c, 400, {
        message: "Invalid X-Session-Id header: must be a valid UUID",
        type: "invalid_request_error",
        param: "X-Session-Id",
        code: "invalid_session_id",
      });
    }
    sessionId = parsedSessionId.data;
  }

  if (req.store === false && sessionId) {
    return respondOpenAIError(c, 400, {
      message: "store: false cannot be combined with X-Session-Id",
      type: "invalid_request_error",
      param: "store",
      code: "invalid_request",
    });
  }

  let profile;
  try {
    profile = resolveSourcePolicy(deps.config, source.sourceId, sourceFeature).profile;
  } catch (error) {
    if (error instanceof ProfileNotFoundError) {
      return respondOpenAIError(c, 500, {
        message: error.message,
        type: "server_error",
        code: "profile_not_found",
      });
    }
    throw error;
  }

  const maxUserPromptChars = resolveSourceMaxPromptChars(
    deps.config,
    source.sourceId,
    sourceFeature,
  );
  const extracted = extractOpenAIPromptFromMessages(req.messages, {
    allowSystemContext: profile.allowSystemContext,
    hasSessionId: Boolean(sessionId),
    maxUserPromptChars,
  });

  if (!extracted.ok) {
    return respondOpenAIError(c, 400, {
      message: extracted.message,
      type: "invalid_request_error",
      param: extracted.param,
      code: extracted.code,
    });
  }

  const resolvedModel = resolveOpenAIModel(deps, source.sourceId, req.model, sourceFeature);
  if (!resolvedModel) {
    return respondOpenAIError(c, 404, {
      message: `Model "${req.model}" is not available or not allowed by server model pinning.`,
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    });
  }

  // Inspect ALL message text against SecurityGuard unsafe prompt patterns.
  const inspection = deps.securityGuard.inspectPrompt({
    userPrompt: extracted.inspectionText,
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
      providerInstanceId: resolvedModel.providerInstanceId,
      sessionId: sessionId ?? null,
      status: "blocked",
      durationMs: 0,
      promptPreview: extracted.promptPreview,
      errorMessage: inspection.reason ?? "Blocked unsafe prompt",
    });
    deps.jobManager.publishLogCreated(blockedRow);

    return respondOpenAIError(c, 403, {
      message: "Request rejected by connector safety policy.",
      type: "permission_error",
      param: "messages",
      code: "unsafe_prompt",
    });
  }

  const completionId = `chatcmpl-${requestId}`;
  const created = Math.floor(Date.now() / 1_000);

  if (req.stream) {
    const includeUsage = req.stream_options?.include_usage === true;
    const requestSignal = c.req.raw.signal;
    const relay = new DetachedSseRelay(requestSignal.aborted);
    let sentRoleChunk = false;
    let sentDoneMarker = false;

    const pushChunk = (chunk: OpenAIChatCompletionChunk) => {
      relay.pushJson(chunk);
    };

    const started = startConnectorTurn(deps, {
      requestId,
      sourceId: source.sourceId,
      sourceType: source.sourceType,
      sourceFeature,
      actorKey: actor.actorKey,
      providerInstanceId: resolvedModel.providerInstanceId,
      userPrompt: extracted.userPrompt,
      promptPreview: extracted.promptPreview,
      sessionId,
      store: req.store,
      hasSystemContext: extracted.hasSystemContext,
      onEvent: (event) => {
        if (event.type === "meta") {
          if (!sentRoleChunk) {
            sentRoleChunk = true;
            pushChunk({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: resolvedModel.responseModel,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "" },
                  logprobs: null,
                  finish_reason: null,
                },
              ],
              ...(includeUsage ? { usage: null } : {}),
            });
          }
        } else if (event.type === "delta") {
          if (!sentRoleChunk) {
            sentRoleChunk = true;
            pushChunk({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: resolvedModel.responseModel,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: event.text },
                  logprobs: null,
                  finish_reason: null,
                },
              ],
              ...(includeUsage ? { usage: null } : {}),
            });
          } else {
            pushChunk({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: resolvedModel.responseModel,
              choices: [
                {
                  index: 0,
                  delta: { content: event.text },
                  logprobs: null,
                  finish_reason: null,
                },
              ],
              ...(includeUsage ? { usage: null } : {}),
            });
          }
        } else if (event.type === "done") {
          pushChunk({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: resolvedModel.responseModel,
            choices: [
              {
                index: 0,
                delta: {},
                logprobs: null,
                finish_reason: "stop",
              },
            ],
            ...(includeUsage ? { usage: null } : {}),
          });

          if (includeUsage) {
            const openAIUsage = toOpenAIUsage(event.usage);
            if (openAIUsage) {
              pushChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: resolvedModel.responseModel,
                choices: [],
                usage: openAIUsage,
              });
            }
          }

          sentDoneMarker = true;
          relay.pushData("[DONE]");
        } else if (event.type === "error") {
          relay.pushJson(
            buildOpenAIErrorBody({
              message: event.message,
              type: "server_error",
              code: event.code.toLowerCase(),
            }),
          );
          sentDoneMarker = true;
          relay.pushData("[DONE]");
        }
      },
      onFinish: () => {
        if (!sentDoneMarker) {
          sentDoneMarker = true;
          relay.pushData("[DONE]");
        }
        relay.close();
      },
    });

    if (!started.ok) {
      relay.close();
      return mapStartTurnFailureToOpenAI(c, started);
    }

    if (started.sessionId) {
      c.header("X-Session-Id", started.sessionId);
    }
    c.header("Cache-Control", "no-cache");
    return streamSSE(c, (stream) => relay.pump(stream, requestSignal));
  }

  // Non-streaming JSON response
  const started = startConnectorTurn(deps, {
    requestId,
    sourceId: source.sourceId,
    sourceType: source.sourceType,
    sourceFeature,
    actorKey: actor.actorKey,
    providerInstanceId: resolvedModel.providerInstanceId,
    userPrompt: extracted.userPrompt,
    promptPreview: extracted.promptPreview,
    sessionId,
    store: req.store,
    hasSystemContext: extracted.hasSystemContext,
  });

  if (!started.ok) {
    return mapStartTurnFailureToOpenAI(c, started);
  }

  if (started.sessionId) {
    c.header("X-Session-Id", started.sessionId);
  }
  const result = await started.completion;

  if (result.status !== "success") {
    const status: ContentfulStatusCode =
      result.errorCode === "TIMEOUT" ? 504 : result.errorCode === "CANCELLED" ? 503 : 502;
    return respondOpenAIError(c, status, {
      message: result.errorMessage ?? "Provider execution failed",
      type: "server_error",
      code: (result.errorCode ?? "PROVIDER_ERROR").toLowerCase(),
    });
  }

  const openAIUsage = toOpenAIUsage(result.usage);
  const response: OpenAIChatCompletionResponse = {
    id: completionId,
    object: "chat.completion",
    created,
    model: resolvedModel.responseModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: result.assistantResponse,
        },
        logprobs: null,
        finish_reason: "stop",
      },
    ],
    ...(openAIUsage ? { usage: openAIUsage } : {}),
  };

  return c.json(response);
}
