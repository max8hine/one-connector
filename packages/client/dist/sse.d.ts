import type { OpenAIChatCompletionChunk } from "./types.ts";
/**
 * Chunk-safe Server-Sent Events parser for OpenAI-compatible streams.
 * Handles arbitrary TCP/ReadableStream chunk boundaries, CRLF/LF newlines,
 * and silently ignores comment heartbeat lines starting with `:` and `[DONE]`.
 */
export declare function parseSseStream<T = OpenAIChatCompletionChunk>(body: ReadableStream<Uint8Array>): AsyncGenerator<T>;
//# sourceMappingURL=sse.d.ts.map