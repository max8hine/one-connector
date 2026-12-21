import { parseSseStream } from "./sse.ts";
import {
  OneConnectorError,
  type ActorContext,
  type Conversation,
  type ConversationDeleted,
  type ConversationItem,
  type ConversationItemList,
  type ConversationList,
  type HealthResponse,
  type OneConnectorClientOptions,
  type OpenAIChatCompletionChunk,
  type OpenAIErrorBody,
  type StatelessStreamChatResult,
  type StreamChatOptions,
  type StreamChatResult,
  type Usage,
} from "./types.ts";

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number.parseInt(header.trim(), 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function toConnectorError(res: Response): Promise<OneConnectorError> {
  const retryAfterSeconds = parseRetryAfter(res.headers.get("Retry-After"));
  const text = await res.text().catch(() => "");
  if (text) {
    try {
      const json = JSON.parse(text) as Partial<OpenAIErrorBody> & {
        code?: string;
        message?: string;
        error?: OpenAIErrorBody["error"] | string;
      };
      if (json.error && typeof json.error === "object") {
        return new OneConnectorError(json.error.message || `OneConnector error (${res.status})`, {
          status: res.status,
          code: json.error.code ?? undefined,
          type: json.error.type,
          param: json.error.param,
          retryAfterSeconds,
        });
      }
      return new OneConnectorError(
        json.message ??
          (typeof json.error === "string" ? json.error : undefined) ??
          `OneConnector error (${res.status})`,
        {
          status: res.status,
          code: json.code,
          retryAfterSeconds,
        },
      );
    } catch {
      return new OneConnectorError(text, { status: res.status, retryAfterSeconds });
    }
  }
  return new OneConnectorError(`OneConnector error (${res.status})`, {
    status: res.status,
    retryAfterSeconds,
  });
}

function extractItemText(item: ConversationItem | undefined): string {
  if (!item) return "";
  return item.content.map((part) => part.text).join("");
}

export class OneConnectorClient {
  readonly #baseUrl: string;
  readonly #bearerToken?: string;
  readonly #cfAccessClientId?: string;
  readonly #cfAccessClientSecret?: string;
  readonly #defaultModel: string;
  readonly #sourceFeature?: string;
  readonly #fetchImpl: typeof fetch;
  readonly #pollIntervalMs: number;
  readonly #maxPollAttempts: number;

  constructor(options: OneConnectorClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#bearerToken = options.bearerToken;
    this.#cfAccessClientId = options.cfAccessClientId;
    this.#cfAccessClientSecret = options.cfAccessClientSecret;
    this.#defaultModel = options.defaultModel ?? "antigravity";
    this.#sourceFeature = options.sourceFeature;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.#maxPollAttempts = options.maxPollAttempts ?? 40;
  }

  #buildHeaders(actor?: ActorContext, includeJson = false): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJson) {
      headers["Content-Type"] = "application/json";
    }

    if (this.#cfAccessClientId && this.#cfAccessClientSecret) {
      headers["CF-Access-Client-Id"] = this.#cfAccessClientId;
      headers["CF-Access-Client-Secret"] = this.#cfAccessClientSecret;
      if (this.#bearerToken) {
        headers["Authorization"] = `Bearer ${this.#bearerToken}`;
      }
    } else if (this.#bearerToken) {
      headers["Authorization"] = `Bearer ${this.#bearerToken}`;
    }

    const requestId = actor?.requestId ?? globalThis.crypto?.randomUUID?.();
    if (requestId) headers["X-Request-Id"] = requestId;

    const feature = actor?.sourceFeature ?? this.#sourceFeature;
    if (feature) headers["X-Source-Feature"] = feature;

    if (actor?.endUserId) headers["X-End-User-Id"] = actor.endUserId;
    if (actor?.endUserIp) headers["X-End-User-Ip"] = actor.endUserIp;

    return headers;
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const res = await this.#fetchImpl(`${this.#baseUrl}/health`, { signal });
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as HealthResponse;
  }

  async createConversation(
    params?: ActorContext & {
      readonly model?: string;
      readonly metadata?: Record<string, string>;
      readonly signal?: AbortSignal;
    },
  ): Promise<Conversation> {
    const res = await this.#fetchImpl(`${this.#baseUrl}/v1/conversations`, {
      method: "POST",
      headers: this.#buildHeaders(params, true),
      signal: params?.signal,
      body: JSON.stringify({
        ...(params?.model ? { model: params.model } : {}),
        ...(params?.metadata ? { metadata: params.metadata } : {}),
      }),
    });
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as Conversation;
  }

  async listConversations(
    params?: ActorContext & {
      readonly limit?: number;
      readonly offset?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ConversationList> {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const query = qs.toString() ? `?${qs.toString()}` : "";

    const res = await this.#fetchImpl(`${this.#baseUrl}/v1/conversations${query}`, {
      headers: this.#buildHeaders(params),
      signal: params?.signal,
    });
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as ConversationList;
  }

  async getConversation(
    conversationId: string,
    actor?: ActorContext & { readonly signal?: AbortSignal },
  ): Promise<Conversation> {
    const res = await this.#fetchImpl(
      `${this.#baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`,
      {
        headers: this.#buildHeaders(actor),
        signal: actor?.signal,
      },
    );
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as Conversation;
  }

  async listConversationItems(
    conversationId: string,
    params?: ActorContext & {
      readonly order?: "asc" | "desc";
      readonly limit?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ConversationItemList> {
    const qs = new URLSearchParams();
    if (params?.order) qs.set("order", params.order);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    const query = qs.toString() ? `?${qs.toString()}` : "";

    const res = await this.#fetchImpl(
      `${this.#baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}/items${query}`,
      {
        headers: this.#buildHeaders(params),
        signal: params?.signal,
      },
    );
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as ConversationItemList;
  }

  async deleteConversation(
    conversationId: string,
    actor?: ActorContext & { readonly signal?: AbortSignal },
  ): Promise<ConversationDeleted> {
    const res = await this.#fetchImpl(
      `${this.#baseUrl}/v1/conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "DELETE",
        headers: this.#buildHeaders(actor),
        signal: actor?.signal,
      },
    );

    if (res.status === 404) {
      return { id: conversationId, object: "conversation.deleted", deleted: true };
    }
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as ConversationDeleted;
  }

  async #recoverTurnByPolling(
    sessionId: string,
    alreadyEmittedText: string,
    options: StreamChatOptions,
  ): Promise<StreamChatResult> {
    let emitted = alreadyEmittedText;

    for (let attempt = 0; attempt < this.#maxPollAttempts; attempt++) {
      const [conversation, itemList] = await Promise.all([
        this.getConversation(sessionId, options),
        this.listConversationItems(sessionId, options),
      ]);
      const latestAssistant = [...itemList.data]
        .reverse()
        .find((item) => item.role === "assistant");
      const latestText = extractItemText(latestAssistant);

      if (latestText.length > emitted.length && latestText.startsWith(emitted)) {
        const delta = latestText.slice(emitted.length);
        emitted = latestText;
        options.onDelta?.(delta);
      }

      if (conversation.metadata.in_progress !== "true") {
        options.onRecovered?.(conversation, itemList.data);
        if (latestAssistant?.status === "incomplete") {
          throw new OneConnectorError("Recovered turn ended in an incomplete state", {
            status: 502,
            code: "provider_error",
          });
        }
        return {
          sessionId: conversation.id,
          text: latestText || emitted,
          recovered: true,
        };
      }

      await sleep(this.#pollIntervalMs, options.signal);
    }

    throw new OneConnectorError("Timed out polling detached conversation turn", {
      status: 504,
      code: "timeout",
    });
  }

  streamChat(
    options: StreamChatOptions & { readonly store: false },
  ): Promise<StatelessStreamChatResult>;
  streamChat(options: StreamChatOptions & { readonly store?: true }): Promise<StreamChatResult>;
  streamChat(options: StreamChatOptions): Promise<StreamChatResult | StatelessStreamChatResult>;
  async streamChat(
    options: StreamChatOptions,
  ): Promise<StreamChatResult | StatelessStreamChatResult> {
    const isStateless = options.store === false;
    const recover = !isStateless && options.recoverOnDisconnect !== false;
    let activeSessionId = options.sessionId;
    let collectedText = "";
    let usage: Usage | undefined;
    let sawFinish = false;

    const headers = this.#buildHeaders(options, true);
    if (options.sessionId) {
      headers["X-Session-Id"] = options.sessionId;
    }

    const res = await this.#fetchImpl(`${this.#baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      signal: options.signal,
      body: JSON.stringify({
        model: options.model ?? this.#defaultModel,
        messages: [{ role: "user", content: options.userPrompt }],
        stream: true,
        ...(isStateless ? { store: false } : {}),
        ...(options.includeUsage ? { stream_options: { include_usage: true } } : {}),
      }),
    });

    if (!res.ok) {
      const error = await toConnectorError(res);
      if (recover && error.isSessionBusy && activeSessionId) {
        return this.#recoverTurnByPolling(activeSessionId, "", options);
      }
      throw error;
    }

    const returnedSessionId = res.headers.get("X-Session-Id")?.trim();
    if (!isStateless && returnedSessionId) {
      activeSessionId = returnedSessionId;
      options.onSessionId?.(returnedSessionId);
    }

    if (!res.body) {
      throw new OneConnectorError("Missing SSE response body", { status: 502 });
    }

    try {
      for await (const frame of parseSseStream<
        OpenAIChatCompletionChunk | Partial<OpenAIErrorBody>
      >(res.body)) {
        if ("error" in frame && frame.error) {
          throw new OneConnectorError(frame.error.message || "Provider execution failed", {
            status: 502,
            code: frame.error.code ?? undefined,
            type: frame.error.type,
            param: frame.error.param,
          });
        }

        const chunk = frame as OpenAIChatCompletionChunk;
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) {
          collectedText += choice.delta.content;
          options.onDelta?.(choice.delta.content);
        }
        if (choice?.finish_reason) {
          sawFinish = true;
        }
        if (chunk.usage) {
          usage = {
            inputTokens: chunk.usage.prompt_tokens,
            outputTokens: chunk.usage.completion_tokens,
          };
        }
      }
    } catch (error) {
      if (
        recover &&
        !sawFinish &&
        activeSessionId &&
        !(error instanceof OneConnectorError) &&
        !options.signal?.aborted
      ) {
        return this.#recoverTurnByPolling(activeSessionId, collectedText, options);
      }
      throw error;
    }

    if (!sawFinish && recover && activeSessionId && !options.signal?.aborted) {
      return this.#recoverTurnByPolling(activeSessionId, collectedText, options);
    }

    if (isStateless) {
      options.onDone?.(usage);
      return {
        text: collectedText,
        usage,
        recovered: false,
      };
    }

    if (!activeSessionId) {
      throw new OneConnectorError("Stream completed without X-Session-Id header", {
        status: 502,
        code: "provider_error",
      });
    }

    options.onDone?.(usage);

    return {
      sessionId: activeSessionId,
      text: collectedText,
      usage,
      recovered: false,
    };
  }
}
