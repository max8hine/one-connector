import type { StreamErrorCode, Usage } from "@one-connector/contracts";

export type ParsedClaudeEvent =
  | { readonly type: "conversation"; readonly providerConversationId: string }
  | { readonly type: "delta"; readonly text: string }
  | { readonly type: "result_success"; readonly usage?: Usage }
  | { readonly type: "result_error"; readonly code: StreamErrorCode; readonly message: string };

interface RawJsonRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): RawJsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RawJsonRecord)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractSessionId(record: RawJsonRecord): string | undefined {
  return asString(record.session_id) ?? asString(record.sessionId);
}

function extractUsage(record: RawJsonRecord): Usage | undefined {
  const usageObj = asRecord(record.usage);
  if (!usageObj) return undefined;

  const inputBase = asNumber(usageObj.input_tokens) ?? asNumber(usageObj.inputTokens) ?? 0;
  const cacheRead = asNumber(usageObj.cache_read_input_tokens) ?? 0;
  const cacheCreate = asNumber(usageObj.cache_creation_input_tokens) ?? 0;
  const hasInput =
    usageObj.input_tokens !== undefined ||
    usageObj.inputTokens !== undefined ||
    usageObj.cache_read_input_tokens !== undefined ||
    usageObj.cache_creation_input_tokens !== undefined;

  const outputTokens = asNumber(usageObj.output_tokens) ?? asNumber(usageObj.outputTokens);

  if (!hasInput && outputTokens === undefined) return undefined;

  return {
    inputTokens: hasInput
      ? Math.max(0, Math.trunc(inputBase + cacheRead + cacheCreate))
      : undefined,
    outputTokens: outputTokens !== undefined ? Math.max(0, Math.trunc(outputTokens)) : undefined,
  };
}

function extractAssistantMessageText(record: RawJsonRecord): string | undefined {
  const message = asRecord(record.message);
  if (!message) return undefined;

  if (typeof message.content === "string") {
    return message.content;
  }

  if (Array.isArray(message.content)) {
    const joined = message.content
      .map((part) => {
        const partRec = asRecord(part);
        return partRec?.type === "text" ? (asString(partRec.text) ?? "") : "";
      })
      .join("");
    return joined.length > 0 ? joined : undefined;
  }

  return undefined;
}

export function classifyClaudeErrorCode(message: string): StreamErrorCode {
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return "TIMEOUT";
  }
  if (
    lower.includes("no conversation found") ||
    lower.includes("session not found") ||
    lower.includes("invalid session") ||
    lower.includes("expired")
  ) {
    return "SESSION_EXPIRED";
  }
  return "PROVIDER_ERROR";
}

/**
 * Stateful line-buffered NDJSON parser for:
 * `claude -p --output-format stream-json --verbose --include-partial-messages`
 *
 * Emits token-level deltas from `stream_event` envelopes when available and
 * suppresses duplicate text on the subsequent summary `assistant` envelope.
 */
export class ClaudeStreamParser {
  #lineBuffer = "";
  #seenSessionId: string | undefined;
  #sawPartialDelta = false;
  #sawAnyAssistantText = false;
  #sawTerminalResult = false;

  get sawTerminalResult(): boolean {
    return this.#sawTerminalResult;
  }

  push(chunk: string): ParsedClaudeEvent[] {
    this.#lineBuffer += chunk;
    const events: ParsedClaudeEvent[] = [];

    let newlineIndex = this.#lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.#lineBuffer.slice(0, newlineIndex).trim();
      this.#lineBuffer = this.#lineBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.#parseLine(line, events);
      }
      newlineIndex = this.#lineBuffer.indexOf("\n");
    }

    return events;
  }

  flush(): ParsedClaudeEvent[] {
    const events: ParsedClaudeEvent[] = [];
    const trailing = this.#lineBuffer.trim();
    this.#lineBuffer = "";
    if (trailing.length > 0) {
      this.#parseLine(trailing, events);
    }
    return events;
  }

  #parseLine(line: string, out: ParsedClaudeEvent[]): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    const record = asRecord(parsed);
    if (!record) return;

    const sessionId = extractSessionId(record);
    if (sessionId && sessionId !== this.#seenSessionId) {
      this.#seenSessionId = sessionId;
      out.push({ type: "conversation", providerConversationId: sessionId });
    }

    const type = (asString(record.type) ?? "").toLowerCase();

    if (type === "stream_event") {
      const event = asRecord(record.event);
      if (!event) return;
      const eventType = (asString(event.type) ?? "").toLowerCase();

      if (eventType === "content_block_delta") {
        const delta = asRecord(event.delta);
        if (delta?.type === "text_delta") {
          const text = asString(delta.text);
          if (text && text.length > 0) {
            this.#sawPartialDelta = true;
            this.#sawAnyAssistantText = true;
            out.push({ type: "delta", text });
          }
        }
      }
      return;
    }

    if (type === "assistant") {
      // Avoid duplicating text already streamed via `stream_event` deltas.
      if (this.#sawPartialDelta) {
        return;
      }
      const text = extractAssistantMessageText(record);
      if (text && text.length > 0) {
        this.#sawAnyAssistantText = true;
        out.push({ type: "delta", text });
      }
      return;
    }

    if (type === "result") {
      this.#sawTerminalResult = true;
      const subtype = (asString(record.subtype) ?? "").toLowerCase();
      const isError = record.is_error === true || subtype.startsWith("error");

      if (isError) {
        const message =
          asString(record.result) ??
          asString(record.error) ??
          asString(record.message) ??
          "Claude Code CLI returned an error result";
        out.push({
          type: "result_error",
          code: classifyClaudeErrorCode(message),
          message,
        });
        return;
      }

      if (!this.#sawAnyAssistantText) {
        const fallbackResult = asString(record.result);
        if (fallbackResult && fallbackResult.length > 0) {
          this.#sawAnyAssistantText = true;
          out.push({ type: "delta", text: fallbackResult });
        }
      }

      out.push({
        type: "result_success",
        usage: extractUsage(record),
      });
      return;
    }

    if (type === "error") {
      this.#sawTerminalResult = true;
      const errorObj = asRecord(record.error);
      const message =
        asString(errorObj?.message) ??
        asString(record.message) ??
        asString(record.error) ??
        "Claude Code CLI emitted an error";
      out.push({
        type: "result_error",
        code: classifyClaudeErrorCode(message),
        message,
      });
    }
  }
}
