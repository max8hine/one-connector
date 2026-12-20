import crypto from "node:crypto";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  OpenAIConversationCreateRequestSchema,
  SessionIdSchema,
  type OpenAIConversation,
  type OpenAIConversationDeleted,
  type OpenAIConversationItem,
  type OpenAIConversationItemList,
  type OpenAIConversationList,
  type OpenAIErrorType,
  type SessionDetailResponse,
  type SessionListItem,
} from "@one-connector/contracts";
import { SessionNotFoundError, SessionScopeMismatchError } from "./db.ts";
import { buildOpenAIErrorBody, resolveOpenAIModel, type OpenAICompatDeps } from "./openaiCompat.ts";
import type { TunnelVariables } from "./security/securityMiddleware.ts";
import { attachLiveTurnState, deleteProviderConversations } from "./sessionHelpers.ts";
import { resolveSourceRateLimits } from "./sourcePolicy.ts";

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

function toUnixSeconds(timestamp: string): number {
  const normalized = timestamp.includes("T") ? timestamp : `${timestamp.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : Math.floor(Date.now() / 1_000);
}

function buildConversationMetadata(input: {
  readonly provider: string;
  readonly title: string | null;
  readonly inProgress: boolean;
  readonly requestCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly updatedAt?: string;
  readonly lastPromptPreview?: string | null;
}): Record<string, string> {
  const metadata: Record<string, string> = {
    provider: input.provider,
    in_progress: String(input.inProgress),
    request_count: String(input.requestCount),
    total_input_tokens: String(input.totalInputTokens),
    total_output_tokens: String(input.totalOutputTokens),
  };
  if (input.title) metadata.title = input.title;
  if (input.updatedAt) metadata.updated_at = input.updatedAt;
  if (input.lastPromptPreview) metadata.last_prompt_preview = input.lastPromptPreview;
  return metadata;
}

function toOpenAIConversationFromDetail(detail: SessionDetailResponse): OpenAIConversation {
  return {
    id: detail.sessionId,
    object: "conversation",
    created_at: toUnixSeconds(detail.createdAt),
    metadata: buildConversationMetadata({
      provider: detail.provider,
      title: detail.title,
      inProgress: detail.inProgress,
      requestCount: detail.requestCount,
      totalInputTokens: detail.totalInputTokens,
      totalOutputTokens: detail.totalOutputTokens,
      updatedAt: detail.updatedAt,
    }),
  };
}

function toOpenAIConversationFromListItem(
  item: SessionListItem,
  inProgress: boolean,
): OpenAIConversation {
  return {
    id: item.sessionId,
    object: "conversation",
    created_at: toUnixSeconds(item.createdAt),
    metadata: buildConversationMetadata({
      provider: item.provider,
      title: item.title,
      inProgress,
      requestCount: item.requestCount,
      totalInputTokens: item.totalInputTokens,
      totalOutputTokens: item.totalOutputTokens,
      updatedAt: item.updatedAt,
      lastPromptPreview: item.lastPromptPreview,
    }),
  };
}

function toOpenAIConversationItems(detail: SessionDetailResponse): OpenAIConversationItem[] {
  const items: OpenAIConversationItem[] = [];

  for (const turn of detail.turns) {
    items.push({
      id: `msg_${turn.requestId}_u`,
      object: "conversation.item",
      type: "message",
      status: "completed",
      role: "user",
      content: [{ type: "input_text", text: turn.userPrompt }],
    });

    if (turn.assistantResponse !== null || turn.status === "running") {
      items.push({
        id: `msg_${turn.requestId}_a`,
        object: "conversation.item",
        type: "message",
        status:
          turn.status === "running"
            ? "in_progress"
            : turn.status === "success"
              ? "completed"
              : "incomplete",
        role: "assistant",
        content: [{ type: "output_text", text: turn.assistantResponse ?? "" }],
      });
    }
  }

  return items;
}

function resolveActorAndCheckRateLimit(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
) {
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
      response: respondOpenAIError(c, rateCheck.tripped ? 503 : 429, {
        message: rateCheck.reason ?? "Rate limit exceeded",
        type: rateCheck.tripped ? "server_error" : "rate_limit_error",
        code: rateCheck.tripped ? "cutoff" : "rate_limit_exceeded",
      }),
    };
  }

  return { ok: true as const, requestId, source, actor };
}

function runConversationRoute(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
  handler: (ctx: { conversationId: string; sourceId: string; actorKey: string }) => Response,
): Response {
  const gate = resolveActorAndCheckRateLimit(c, deps);
  if (!gate.ok) return gate.response;
  const { requestId, source, actor } = gate;

  const parsedId = SessionIdSchema.safeParse(c.req.param("conversation_id"));
  if (!parsedId.success) {
    return respondOpenAIError(c, 400, {
      message: "Invalid conversation_id: must be a valid UUID",
      type: "invalid_request_error",
      param: "conversation_id",
      code: "invalid_conversation_id",
    });
  }

  try {
    return handler({
      conversationId: parsedId.data,
      sourceId: source.sourceId,
      actorKey: actor.actorKey,
    });
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      return respondOpenAIError(c, 404, {
        message: error.message,
        type: "invalid_request_error",
        param: "conversation_id",
        code: "conversation_not_found",
      });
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
      return respondOpenAIError(c, 403, {
        message: error.message,
        type: "permission_error",
        param: "conversation_id",
        code: "conversation_scope_mismatch",
      });
    }
    throw error;
  }
}

export async function handleOpenAIConversationCreate(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Promise<Response> {
  const gate = resolveActorAndCheckRateLimit(c, deps);
  if (!gate.ok) return gate.response;

  const sourceFeature = c.req.header("x-source-feature")?.trim().slice(0, 64) || undefined;

  let rawBody: unknown = {};
  const textBody = await c.req.text();
  if (textBody.trim().length > 0) {
    try {
      rawBody = JSON.parse(textBody);
    } catch {
      return respondOpenAIError(c, 400, {
        message: "Invalid JSON request body",
        type: "invalid_request_error",
        code: "invalid_json",
      });
    }
  }

  const parsed = OpenAIConversationCreateRequestSchema.safeParse(rawBody);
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

  const requestedModel = parsed.data.model ?? "default";
  const resolved = resolveOpenAIModel(deps, gate.source.sourceId, requestedModel, sourceFeature);
  if (!resolved) {
    return respondOpenAIError(c, 404, {
      message: `Model "${requestedModel}" is not available or not allowed by server model pinning.`,
      type: "invalid_request_error",
      param: "model",
      code: "model_not_found",
    });
  }

  const session = deps.db.resolveOrCreateSession({
    fallbackSessionId: crypto.randomUUID(),
    sourceId: gate.source.sourceId,
    actorKey: gate.actor.actorKey,
    providerInstanceId: resolved.providerInstanceId,
  });

  if (deps.config.maxSessionsPerUser > 0) {
    const evicted = deps.db.evictExcessUserSessions({
      sourceId: gate.source.sourceId,
      actorKey: gate.actor.actorKey,
      maxSessions: deps.config.maxSessionsPerUser,
      excludeSessionIds: [...deps.jobManager.getActiveSessionIds(), session.sessionId],
    });
    if (evicted.length > 0) {
      void deleteProviderConversations(deps.registry, evicted);
    }
  }

  const detail = attachLiveTurnState(
    deps.db.getSessionDetail({
      sessionId: session.sessionId,
      sourceId: gate.source.sourceId,
      actorKey: gate.actor.actorKey,
    }),
    deps.jobManager,
  );

  return c.json(toOpenAIConversationFromDetail(detail));
}

export function handleOpenAIConversationList(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
  const gate = resolveActorAndCheckRateLimit(c, deps);
  if (!gate.ok) return gate.response;

  const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "20", 10) || 20));
  const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

  const rows = deps.db.listSessionsForActor({
    sourceId: gate.source.sourceId,
    actorKey: gate.actor.actorKey,
    limit: limit + 1,
    offset,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const data = page.map((item) =>
    toOpenAIConversationFromListItem(item, deps.jobManager.hasActiveJobForSession(item.sessionId)),
  );

  const response: OpenAIConversationList = {
    object: "list",
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: hasMore,
  };
  return c.json(response);
}

export function handleOpenAIConversationGet(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
  return runConversationRoute(c, deps, ({ conversationId, sourceId, actorKey }) => {
    const detail = attachLiveTurnState(
      deps.db.getSessionDetail({ sessionId: conversationId, sourceId, actorKey }),
      deps.jobManager,
    );
    return c.json(toOpenAIConversationFromDetail(detail));
  });
}

export function handleOpenAIConversationItemsList(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
  return runConversationRoute(c, deps, ({ conversationId, sourceId, actorKey }) => {
    const detail = attachLiveTurnState(
      deps.db.getSessionDetail({ sessionId: conversationId, sourceId, actorKey }),
      deps.jobManager,
    );

    const order = c.req.query("order") === "desc" ? "desc" : "asc";
    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100),
    );

    const allItems = toOpenAIConversationItems(detail);
    const ordered = order === "desc" ? [...allItems].reverse() : allItems;
    const data = ordered.slice(0, limit);

    const response: OpenAIConversationItemList = {
      object: "list",
      data,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
      has_more: ordered.length > limit,
    };
    return c.json(response);
  });
}

export function handleOpenAIConversationDelete(
  c: Context<{ Variables: TunnelVariables }>,
  deps: OpenAICompatDeps,
): Response {
  return runConversationRoute(c, deps, ({ conversationId, sourceId, actorKey }) => {
    const deleted = deps.db.deleteSession({ sessionId: conversationId, sourceId, actorKey });
    deps.jobManager.cancelBySession(conversationId);
    void deleteProviderConversations(deps.registry, [deleted]);

    const response: OpenAIConversationDeleted = {
      id: deleted.sessionId,
      object: "conversation.deleted",
      deleted: true,
    };
    return c.json(response);
  });
}
