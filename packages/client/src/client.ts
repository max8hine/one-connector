import { parseSseStream } from "./sse.ts";
import {
  OneConnectorError,
  type ActorContext,
  type HealthResponse,
  type OneConnectorClientOptions,
  type SessionDetail,
  type SessionListResponse,
  type StreamChatOptions,
  type StreamChatResult,
  type StreamEvent,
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
      const json = JSON.parse(text) as { code?: string; message?: string; error?: string };
      return new OneConnectorError(
        json.message ?? json.error ?? `OneConnector error (${res.status})`,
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

export class OneConnectorClient {
  readonly #baseUrl: string;
  readonly #bearerToken?: string;
  readonly #cfAccessClientId?: string;
  readonly #cfAccessClientSecret?: string;
  readonly #defaultProvider: string;
  readonly #sourceFeature?: string;
  readonly #fetchImpl: typeof fetch;
  readonly #pollIntervalMs: number;
  readonly #maxPollAttempts: number;

  constructor(options: OneConnectorClientOptions) {
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#bearerToken = options.bearerToken;
    this.#cfAccessClientId = options.cfAccessClientId;
    this.#cfAccessClientSecret = options.cfAccessClientSecret;
    this.#defaultProvider = options.defaultProvider ?? "antigravity";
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

  async listSessions(
    params?: ActorContext & {
      readonly limit?: number;
      readonly offset?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<SessionListResponse> {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    const query = qs.toString() ? `?${qs.toString()}` : "";

    const res = await this.#fetchImpl(`${this.#baseUrl}/v1/sessions${query}`, {
      headers: this.#buildHeaders(params),
      signal: params?.signal,
    });
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as SessionListResponse;
  }

  async getSession(
    sessionId: string,
    actor?: ActorContext & { readonly signal?: AbortSignal },
  ): Promise<SessionDetail> {
    const res = await this.#fetchImpl(
      `${this.#baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: this.#buildHeaders(actor),
        signal: actor?.signal,
      },
    );
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as SessionDetail;
  }

  async deleteSession(
    sessionId: string,
    actor?: ActorContext & { readonly signal?: AbortSignal },
  ): Promise<{ ok: boolean; sessionId: string }> {
    const res = await this.#fetchImpl(
      `${this.#baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
        headers: this.#buildHeaders(actor),
        signal: actor?.signal,
      },
    );

    if (res.status === 404) {
      return { ok: true, sessionId };
    }
    if (!res.ok) {
      throw await toConnectorError(res);
    }
    return (await res.json()) as { ok: boolean; sessionId: string };
  }

  async #recoverTurnByPolling(
    sessionId: string,
    alreadyEmittedText: string,
    options: StreamChatOptions,
  ): Promise<StreamChatResult> {
    let emitted = alreadyEmittedText;

    for (let attempt = 0; attempt < this.#maxPollAttempts; attempt++) {
      const detail = await this.getSession(sessionId, options);
      const latestTurn = detail.turns[detail.turns.length - 1];
      const latestText = latestTurn?.assistantResponse ?? "";

      if (latestText.length > emitted.length && latestText.startsWith(emitted)) {
        const delta = latestText.slice(emitted.length);
        emitted = latestText;
        options.onDelta?.(delta);
      }

      if (!detail.inProgress) {
        options.onRecovered?.(detail);
        if (latestTurn?.status === "error" || latestTurn?.status === "aborted") {
          throw new OneConnectorError(`Recovered turn ended with status "${latestTurn.status}"`, {
            status: 502,
            code: latestTurn.status === "aborted" ? "CANCELLED" : "PROVIDER_ERROR",
          });
        }
        return {
          sessionId: detail.sessionId,
          text: latestText || emitted,
          title: detail.title ?? undefined,
          ...(latestTurn?.followUps ? { followUps: latestTurn.followUps } : {}),
          recovered: true,
        };
      }

      await sleep(this.#pollIntervalMs, options.signal);
    }

    throw new OneConnectorError("Timed out polling detached session turn", {
      status: 504,
      code: "TIMEOUT",
    });
  }

  async streamChat(options: StreamChatOptions): Promise<StreamChatResult> {
    const recover = options.recoverOnDisconnect !== false;
    let activeSessionId = options.sessionId;
    let collectedText = "";
    let latestTitle: string | undefined;
    let followUps: string[] | undefined;
    let usage: Usage | undefined;
    let sawDone = false;

    const res = await this.#fetchImpl(`${this.#baseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: this.#buildHeaders(options, true),
      signal: options.signal,
      body: JSON.stringify({
        provider: options.provider ?? this.#defaultProvider,
        userPrompt: options.userPrompt,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.generateTitle ? { generateTitle: true } : {}),
        ...(options.generateFollowUps ? { generateFollowUps: true } : {}),
      }),
    });

    if (!res.ok) {
      const error = await toConnectorError(res);
      if (recover && error.isSessionBusy && activeSessionId) {
        return this.#recoverTurnByPolling(activeSessionId, "", options);
      }
      throw error;
    }

    if (!res.body) {
      throw new OneConnectorError("Missing SSE response body", { status: 502 });
    }

    try {
      for await (const event of parseSseStream<StreamEvent>(res.body)) {
        if (event.type === "meta") {
          activeSessionId = event.sessionId;
          if (event.title) latestTitle = event.title;
          options.onMeta?.(event);
        } else if (event.type === "delta") {
          collectedText += event.text;
          options.onDelta?.(event.text);
        } else if (event.type === "done") {
          sawDone = true;
          activeSessionId = event.sessionId;
          if (event.title) latestTitle = event.title;
          if (event.followUps) followUps = event.followUps;
          if (event.usage) usage = event.usage;
          options.onDone?.(event);
        } else if (event.type === "error") {
          throw new OneConnectorError(event.message, {
            status: 502,
            code: event.code,
          });
        }
      }
    } catch (error) {
      if (
        recover &&
        !sawDone &&
        activeSessionId &&
        !(error instanceof OneConnectorError) &&
        !options.signal?.aborted
      ) {
        return this.#recoverTurnByPolling(activeSessionId, collectedText, options);
      }
      throw error;
    }

    if (!sawDone && recover && activeSessionId && !options.signal?.aborted) {
      return this.#recoverTurnByPolling(activeSessionId, collectedText, options);
    }

    if (!activeSessionId) {
      throw new OneConnectorError("Stream ended before receiving session metadata", {
        status: 502,
        code: "PROVIDER_ERROR",
      });
    }

    return {
      sessionId: activeSessionId,
      text: collectedText,
      title: latestTitle,
      ...(followUps ? { followUps } : {}),
      usage,
      recovered: false,
    };
  }
}
