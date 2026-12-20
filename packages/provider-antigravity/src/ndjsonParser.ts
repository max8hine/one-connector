import type { StreamErrorCode, Usage } from "@one-connector/contracts";

export type ParsedAgyEvent =
  | { readonly type: "conversation"; readonly providerConversationId: string }
  | { readonly type: "subagent_conversation"; readonly providerConversationId: string }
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

function extractConversationId(record: RawJsonRecord): string | undefined {
  return (
    asString(record.conversation_id) ??
    asString(record.conversationId) ??
    asString(record.session_id) ??
    asString(record.sessionId)
  );
}

function extractUsage(record: RawJsonRecord): Usage | undefined {
  const usageObj = asRecord(record.usage) ?? asRecord(record.stats);
  if (!usageObj) return undefined;

  const inputTokens =
    asNumber(usageObj.input_tokens) ??
    asNumber(usageObj.inputTokens) ??
    asNumber(usageObj.prompt_tokens);
  const outputTokens =
    asNumber(usageObj.output_tokens) ??
    asNumber(usageObj.outputTokens) ??
    asNumber(usageObj.completion_tokens);

  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens !== undefined ? Math.max(0, Math.trunc(inputTokens)) : undefined,
    outputTokens: outputTokens !== undefined ? Math.max(0, Math.trunc(outputTokens)) : undefined,
  };
}

function extractAssistantText(record: RawJsonRecord): string | undefined {
  const direct = asString(record.text) ?? asString(record.delta) ?? asString(record.content);
  if (direct !== undefined) return direct;

  const message = asRecord(record.message);
  if (message) {
    const messageText = asString(message.content) ?? asString(message.text);
    if (messageText !== undefined) return messageText;

    if (Array.isArray(message.content)) {
      const joined = message.content
        .map((part) => {
          const partRec = asRecord(part);
          return partRec?.type === "text" ? (asString(partRec.text) ?? "") : "";
        })
        .join("");
      if (joined.length > 0) return joined;
    }
  }

  return undefined;
}

export function classifyProviderErrorCode(message: string): StreamErrorCode {
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return "TIMEOUT";
  }
  if (
    lower.includes("conversation not found") ||
    lower.includes("session not found") ||
    lower.includes("unknown conversation") ||
    lower.includes("expired")
  ) {
    return "SESSION_EXPIRED";
  }
  return "PROVIDER_ERROR";
}

/**
 * Stateful line-buffered NDJSON parser for `agy --output-format stream-json`.
 * Holds assistant segment text until non-whitespace content appears so
 * whitespace-only intermediate segments are dropped silently.
 */
export class AgyStreamParser {
  #lineBuffer = "";
  #segmentBuffer = "";
  #segmentHasVisibleText = false;
  #seenConversationId: string | undefined;
  #seenSubagentIds = new Set<string>();
  #sawTerminalResult = false;

  get sawTerminalResult(): boolean {
    return this.#sawTerminalResult;
  }

  push(chunk: string): ParsedAgyEvent[] {
    this.#lineBuffer += chunk;
    const events: ParsedAgyEvent[] = [];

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

  flush(): ParsedAgyEvent[] {
    const events: ParsedAgyEvent[] = [];
    const trailing = this.#lineBuffer.trim();
    this.#lineBuffer = "";
    if (trailing.length > 0) {
      this.#parseLine(trailing, events);
    }
    this.#resetSegment();
    return events;
  }

  #resetSegment(): void {
    this.#segmentBuffer = "";
    this.#segmentHasVisibleText = false;
  }

  #emitAssistantDelta(text: string, out: ParsedAgyEvent[]): void {
    if (text.length === 0) return;

    if (this.#segmentHasVisibleText) {
      out.push({ type: "delta", text });
      return;
    }

    this.#segmentBuffer += text;
    if (this.#segmentBuffer.trim().length > 0) {
      this.#segmentHasVisibleText = true;
      out.push({ type: "delta", text: this.#segmentBuffer });
      this.#segmentBuffer = "";
    }
  }

  #parseLine(line: string, out: ParsedAgyEvent[]): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore non-JSON diagnostic lines on stdout.
      return;
    }

    const record = asRecord(parsed);
    if (!record) return;

    // 1. Handle real `agy v1.5.29` envelope: `{ event: "init" | "step_update" | "result" | "error", ... }`
    const agyEvent = asString(record.event)?.toLowerCase();
    if (agyEvent) {
      const payload =
        asRecord(record[agyEvent]) ??
        asRecord(record.step_update) ??
        asRecord(record.result) ??
        asRecord(record.init) ??
        record;

      const conversationId = extractConversationId(record) ?? extractConversationId(payload);
      if (conversationId && conversationId !== this.#seenConversationId) {
        this.#seenConversationId = conversationId;
        out.push({ type: "conversation", providerConversationId: conversationId });
      }

      if (agyEvent === "step_update") {
        const stepType = (asString(payload.step_type) ?? "").toLowerCase();
        const state = (asString(payload.state) ?? "").toUpperCase();

        const subagentInfo = asRecord(payload.subagent_info);
        if (Array.isArray(subagentInfo?.subagents)) {
          for (const entry of subagentInfo.subagents) {
            const subRec = asRecord(entry);
            const subId = subRec ? extractConversationId(subRec) : undefined;
            if (subId && !this.#seenSubagentIds.has(subId)) {
              this.#seenSubagentIds.add(subId);
              out.push({ type: "subagent_conversation", providerConversationId: subId });
            }
          }
        }

        if (stepType === "agent_response") {
          const textDelta = asString(payload.text_delta) ?? asString(payload.text);
          if (textDelta !== undefined) {
            this.#emitAssistantDelta(textDelta, out);
          }
          if (state === "DONE") {
            this.#resetSegment();
          }
        } else {
          this.#resetSegment();
        }
        return;
      }

      if (agyEvent === "result") {
        this.#resetSegment();
        this.#sawTerminalResult = true;

        const status = (asString(payload.status) ?? "").toUpperCase();
        const isError = status === "ERROR" || status === "FAILED" || payload.is_error === true;
        if (isError) {
          const message =
            asString(payload.error) ??
            asString(payload.message) ??
            asString(payload.response) ??
            "Antigravity CLI returned an error result";
          out.push({
            type: "result_error",
            code: classifyProviderErrorCode(message),
            message,
          });
          return;
        }

        out.push({
          type: "result_success",
          usage: extractUsage(payload) ?? extractUsage(record),
        });
        return;
      }

      if (agyEvent === "error") {
        this.#resetSegment();
        this.#sawTerminalResult = true;
        const message =
          asString(payload.message) ??
          asString(payload.error) ??
          asString(record.message) ??
          "Antigravity CLI emitted an error";
        out.push({
          type: "result_error",
          code: classifyProviderErrorCode(message),
          message,
        });
        return;
      }

      // `init` or other metadata events.
      return;
    }

    // 2. Fallback envelope: `{ type: "assistant" | "delta" | "result" | "error", ... }`
    const conversationId = extractConversationId(record);
    if (conversationId && conversationId !== this.#seenConversationId) {
      this.#seenConversationId = conversationId;
      out.push({ type: "conversation", providerConversationId: conversationId });
    }

    const eventType = (asString(record.type) ?? "").toLowerCase();

    if (eventType === "result") {
      this.#resetSegment();
      this.#sawTerminalResult = true;

      const status = (asString(record.status) ?? "").toUpperCase();
      const isError = status === "ERROR" || status === "FAILED" || record.is_error === true;
      if (isError) {
        const message =
          asString(record.error) ??
          asString(record.message) ??
          asString(record.result) ??
          "Antigravity CLI returned an error result";
        out.push({
          type: "result_error",
          code: classifyProviderErrorCode(message),
          message,
        });
        return;
      }

      out.push({
        type: "result_success",
        usage: extractUsage(record),
      });
      return;
    }

    if (eventType === "error") {
      this.#resetSegment();
      this.#sawTerminalResult = true;
      const message =
        asString(record.message) ?? asString(record.error) ?? "Antigravity CLI emitted an error";
      out.push({
        type: "result_error",
        code: classifyProviderErrorCode(message),
        message,
      });
      return;
    }

    // Tool call / segment boundary resets whitespace-only suppression state.
    if (
      eventType === "tool_use" ||
      eventType === "tool_call" ||
      eventType === "tool_result" ||
      eventType === "segment_end" ||
      eventType === "message_stop"
    ) {
      this.#resetSegment();
      return;
    }

    if (
      eventType === "assistant" ||
      eventType === "delta" ||
      eventType === "content_block_delta" ||
      (eventType === "message" && asString(record.role) === "assistant")
    ) {
      const text = extractAssistantText(record);
      if (text !== undefined) {
        this.#emitAssistantDelta(text, out);
      }
      // If this was a complete assistant message envelope, reset segment state for the next one.
      if (eventType === "assistant" || eventType === "message") {
        this.#resetSegment();
      }
    }
  }
}
