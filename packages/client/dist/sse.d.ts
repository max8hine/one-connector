import type { StreamEvent } from "./types.ts";
/**
 * Chunk-safe Server-Sent Events parser for OneConnector streams.
 * Handles arbitrary TCP/ReadableStream chunk boundaries, CRLF/LF newlines,
 * and silently ignores comment heartbeat lines starting with `:`.
 */
export declare function parseSseStream<T = StreamEvent>(body: ReadableStream<Uint8Array>): AsyncGenerator<T>;
//# sourceMappingURL=sse.d.ts.map