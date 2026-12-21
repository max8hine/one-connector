import { describe, expect, it } from "vite-plus/test";
import { OneConnectorClient } from "./client.ts";
import { parseSseStream } from "./sse.ts";
import { createOneConnectorProxyHandler } from "./workerProxy.ts";

function chunkedStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("parseSseStream", () => {
  it("handles split chunk boundaries, CRLF, and ignores keepalive comments and [DONE]", async () => {
    const stream = chunkedStream([
      ": keepalive\r\n\r\n",
      'data: {"id":"1","object":"chat.completion.chunk","delta":{"cont',
      'ent":"Hel"}}\r\n',
      'data: {"id":"1","object":"chat.completion.chunk","delta":{"content":"lo"}}\n',
      "data: [DONE]\n",
    ]);

    const events = [];
    for await (const ev of parseSseStream(stream)) {
      events.push(ev);
    }

    expect(events).toHaveLength(2);
  });
});

describe("OneConnectorClient", () => {
  it("streams OpenAI chat.completion.chunk events and captures X-Session-Id", async () => {
    const seenSessions: string[] = [];
    const seenDeltas: string[] = [];
    let sentUrl = "";
    let sentBody: Record<string, unknown> | undefined;

    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      bearerToken: "secret",
      defaultModel: "mock",
      fetchImpl: async (url, init) => {
        sentUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        sentBody =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        return new Response(
          chunkedStream([
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}]}\n\n',
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"content":"Hi "},"logprobs":null,"finish_reason":null}]}\n\n',
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"content":"there"},"logprobs":null,"finish_reason":null}]}\n\n',
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}\n\n',
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"mock","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
            "data: [DONE]\n\n",
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-Session-Id": "s1",
            },
          },
        );
      },
    });

    const result = await client.streamChat({
      userPrompt: "Hello",
      includeUsage: true,
      onSessionId: (sid) => seenSessions.push(sid),
      onDelta: (t) => seenDeltas.push(t),
    });

    expect(sentUrl).toBe("http://127.0.0.1:4310/v1/chat/completions");
    expect(sentBody).toEqual({
      model: "mock",
      messages: [{ role: "user", content: "Hello" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(seenSessions).toEqual(["s1"]);
    expect(seenDeltas).toEqual(["Hi ", "there"]);
    expect(result).toEqual({
      sessionId: "s1",
      text: "Hi there",
      usage: { inputTokens: 5, outputTokens: 2 },
      recovered: false,
    });
  });

  it("recovers detached turn via GET /v1/conversations/:id and /items on truncated stream", async () => {
    let pollCount = 0;
    const deltas: string[] = [];

    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      pollIntervalMs: 5,
      fetchImpl: async (url) => {
        const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (u.endsWith("/v1/chat/completions")) {
          return new Response(
            chunkedStream([
              'data: {"id":"c2","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"Part 1"},"logprobs":null,"finish_reason":null}]}\n\n',
            ]),
            {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream",
                "X-Session-Id": "s2",
              },
            },
          );
        }
        if (u.endsWith("/v1/conversations/s2")) {
          pollCount++;
          return new Response(
            JSON.stringify({
              id: "s2",
              object: "conversation",
              created_at: 1_700_000_000,
              metadata: {
                provider: "mock",
                in_progress: pollCount === 1 ? "true" : "false",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "msg_r2_u",
                object: "conversation.item",
                type: "message",
                status: "completed",
                role: "user",
                content: [{ type: "input_text", text: "Hi" }],
              },
              {
                id: "msg_r2_a",
                object: "conversation.item",
                type: "message",
                status: pollCount === 1 ? "in_progress" : "completed",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: pollCount === 1 ? "Part 1 & 2" : "Part 1 & 2 done",
                  },
                ],
              },
            ],
            first_id: "msg_r2_u",
            last_id: "msg_r2_a",
            has_more: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const result = await client.streamChat({
      userPrompt: "Hi",
      onDelta: (t) => deltas.push(t),
    });

    expect(result.recovered).toBe(true);
    expect(result.text).toBe("Part 1 & 2 done");
    expect(deltas.join("")).toBe("Part 1 & 2 done");
    expect(pollCount).toBe(2);
  });

  it("parses OpenAI error envelopes and treats DELETE 404 as idempotent success", async () => {
    const errClient = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "Rate limit exceeded",
              type: "rate_limit_error",
              param: null,
              code: "rate_limit_exceeded",
            },
          }),
          { status: 429, headers: { "Retry-After": "12" } },
        ),
    });

    await expect(errClient.listConversations()).rejects.toMatchObject({
      status: 429,
      code: "rate_limit_exceeded",
      retryAfterSeconds: 12,
      isRateLimited: true,
    });

    const delClient = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });

    await expect(delClient.deleteConversation("s-missing")).resolves.toEqual({
      id: "s-missing",
      object: "conversation.deleted",
      deleted: true,
    });
  });

  it("supports stateless streamChat({ store: false }) without X-Session-Id or recovery polling", async () => {
    let sentBody: Record<string, unknown> | undefined;
    let pollCalled = false;
    let sawSessionId = false;
    let doneCalled = false;

    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      defaultModel: "mock",
      fetchImpl: async (url, init) => {
        const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (u.includes("/v1/conversations")) {
          pollCalled = true;
          throw new Error("Should not poll conversations in stateless mode");
        }
        sentBody =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        return new Response(
          chunkedStream([
            'data: {"id":"c3","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{"role":"assistant","content":"Verse reflection"},"logprobs":null,"finish_reason":null}]}\n\n',
            'data: {"id":"c3","object":"chat.completion.chunk","created":1,"model":"mock","choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
            },
          },
        );
      },
    });

    const result = await client.streamChat({
      userPrompt: "Explain Luke 1:49",
      store: false,
      onSessionId: () => {
        sawSessionId = true;
      },
      onDone: () => {
        doneCalled = true;
      },
    });

    expect(sentBody).toEqual({
      model: "mock",
      messages: [{ role: "user", content: "Explain Luke 1:49" }],
      stream: true,
      store: false,
    });
    expect(sawSessionId).toBe(false);
    expect(pollCalled).toBe(false);
    expect(doneCalled).toBe(true);
    expect(result).toEqual({
      text: "Verse reflection",
      usage: undefined,
      recovered: false,
    });
  });
});

describe("createOneConnectorProxyHandler", () => {
  it("injects server-side auth & actor headers and forwards OpenAI routes", async () => {
    const capturedHeaders: Record<string, string> = {};
    let capturedUrl = "";
    const handler = createOneConnectorProxyHandler({
      baseUrl: "https://connector.example.com",
      cfAccessClientId: "cid",
      cfAccessClientSecret: "csec",
      resolveActor: () => ({ endUserId: "u-42", endUserIp: "203.0.113.1" }),
      fetchImpl: async (url, init) => {
        capturedUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        const h = new Headers(init?.headers);
        h.forEach((v, k) => {
          capturedHeaders[k] = v;
        });
        return new Response(
          '{"object":"list","data":[],"first_id":null,"last_id":null,"has_more":false}',
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    const res = await handler(new Request("https://app.example.com/api/ai/conversations?limit=10"));
    expect(res.status).toBe(200);
    expect(capturedUrl).toBe("https://connector.example.com/v1/conversations?limit=10");
    expect(capturedHeaders["cf-access-client-id"]).toBe("cid");
    expect(capturedHeaders["cf-access-client-secret"]).toBe("csec");
    expect(capturedHeaders["x-end-user-id"]).toBe("u-42");
    expect(capturedHeaders["x-end-user-ip"]).toBe("203.0.113.1");
  });
});
