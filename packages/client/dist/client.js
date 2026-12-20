import { parseSseStream } from "./sse.js";
import { OneConnectorError, } from "./types.js";
function parseRetryAfter(header) {
    if (!header)
        return undefined;
    const seconds = Number.parseInt(header.trim(), 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}
function sleep(ms, signal) {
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
async function toConnectorError(res) {
    const retryAfterSeconds = parseRetryAfter(res.headers.get("Retry-After"));
    const text = await res.text().catch(() => "");
    if (text) {
        try {
            const json = JSON.parse(text);
            return new OneConnectorError(json.message ?? json.error ?? `OneConnector error (${res.status})`, {
                status: res.status,
                code: json.code,
                retryAfterSeconds,
            });
        }
        catch {
            return new OneConnectorError(text, { status: res.status, retryAfterSeconds });
        }
    }
    return new OneConnectorError(`OneConnector error (${res.status})`, {
        status: res.status,
        retryAfterSeconds,
    });
}
export class OneConnectorClient {
    #baseUrl;
    #bearerToken;
    #cfAccessClientId;
    #cfAccessClientSecret;
    #defaultProvider;
    #sourceFeature;
    #fetchImpl;
    #pollIntervalMs;
    #maxPollAttempts;
    constructor(options) {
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
    #buildHeaders(actor, includeJson = false) {
        const headers = {};
        if (includeJson) {
            headers["Content-Type"] = "application/json";
        }
        if (this.#cfAccessClientId && this.#cfAccessClientSecret) {
            headers["CF-Access-Client-Id"] = this.#cfAccessClientId;
            headers["CF-Access-Client-Secret"] = this.#cfAccessClientSecret;
            if (this.#bearerToken) {
                headers["Authorization"] = `Bearer ${this.#bearerToken}`;
            }
        }
        else if (this.#bearerToken) {
            headers["Authorization"] = `Bearer ${this.#bearerToken}`;
        }
        const requestId = actor?.requestId ?? globalThis.crypto?.randomUUID?.();
        if (requestId)
            headers["X-Request-Id"] = requestId;
        const feature = actor?.sourceFeature ?? this.#sourceFeature;
        if (feature)
            headers["X-Source-Feature"] = feature;
        if (actor?.endUserId)
            headers["X-End-User-Id"] = actor.endUserId;
        if (actor?.endUserIp)
            headers["X-End-User-Ip"] = actor.endUserIp;
        return headers;
    }
    async health(signal) {
        const res = await this.#fetchImpl(`${this.#baseUrl}/health`, { signal });
        if (!res.ok) {
            throw await toConnectorError(res);
        }
        return (await res.json());
    }
    async listSessions(params) {
        const qs = new URLSearchParams();
        if (params?.limit !== undefined)
            qs.set("limit", String(params.limit));
        if (params?.offset !== undefined)
            qs.set("offset", String(params.offset));
        const query = qs.toString() ? `?${qs.toString()}` : "";
        const res = await this.#fetchImpl(`${this.#baseUrl}/v1/sessions${query}`, {
            headers: this.#buildHeaders(params),
            signal: params?.signal,
        });
        if (!res.ok) {
            throw await toConnectorError(res);
        }
        return (await res.json());
    }
    async getSession(sessionId, actor) {
        const res = await this.#fetchImpl(`${this.#baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, {
            headers: this.#buildHeaders(actor),
            signal: actor?.signal,
        });
        if (!res.ok) {
            throw await toConnectorError(res);
        }
        return (await res.json());
    }
    async deleteSession(sessionId, actor) {
        const res = await this.#fetchImpl(`${this.#baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, {
            method: "DELETE",
            headers: this.#buildHeaders(actor),
            signal: actor?.signal,
        });
        if (res.status === 404) {
            return { ok: true, sessionId };
        }
        if (!res.ok) {
            throw await toConnectorError(res);
        }
        return (await res.json());
    }
    async #recoverTurnByPolling(sessionId, alreadyEmittedText, options) {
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
    async streamChat(options) {
        const recover = options.recoverOnDisconnect !== false;
        let activeSessionId = options.sessionId;
        let collectedText = "";
        let latestTitle;
        let followUps;
        let usage;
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
            for await (const event of parseSseStream(res.body)) {
                if (event.type === "meta") {
                    activeSessionId = event.sessionId;
                    if (event.title)
                        latestTitle = event.title;
                    options.onMeta?.(event);
                }
                else if (event.type === "delta") {
                    collectedText += event.text;
                    options.onDelta?.(event.text);
                }
                else if (event.type === "done") {
                    sawDone = true;
                    activeSessionId = event.sessionId;
                    if (event.title)
                        latestTitle = event.title;
                    if (event.followUps)
                        followUps = event.followUps;
                    if (event.usage)
                        usage = event.usage;
                    options.onDone?.(event);
                }
                else if (event.type === "error") {
                    throw new OneConnectorError(event.message, {
                        status: 502,
                        code: event.code,
                    });
                }
            }
        }
        catch (error) {
            if (recover &&
                !sawDone &&
                activeSessionId &&
                !(error instanceof OneConnectorError) &&
                !options.signal?.aborted) {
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
//# sourceMappingURL=client.js.map