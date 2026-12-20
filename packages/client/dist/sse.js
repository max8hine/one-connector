/**
 * Chunk-safe Server-Sent Events parser for OpenAI-compatible streams.
 * Handles arbitrary TCP/ReadableStream chunk boundaries, CRLF/LF newlines,
 * and silently ignores comment heartbeat lines starting with `:` and `[DONE]`.
 */
export async function* parseSseStream(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex !== -1) {
                const rawLine = buffer.slice(0, newlineIndex);
                buffer = buffer.slice(newlineIndex + 1);
                const line = rawLine.replace(/\r$/, "");
                if (!line || line.startsWith(":")) {
                    newlineIndex = buffer.indexOf("\n");
                    continue;
                }
                if (line.startsWith("data:")) {
                    const payload = line.slice(5).trim();
                    if (payload && payload !== "[DONE]") {
                        yield JSON.parse(payload);
                    }
                }
                newlineIndex = buffer.indexOf("\n");
            }
        }
        buffer += decoder.decode();
        const trailing = buffer.trim();
        if (trailing.startsWith("data:")) {
            const payload = trailing.slice(5).trim();
            if (payload && payload !== "[DONE]") {
                yield JSON.parse(payload);
            }
        }
    }
    finally {
        reader.releaseLock();
    }
}
//# sourceMappingURL=sse.js.map