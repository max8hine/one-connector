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
  it("handles split chunk boundaries, CRLF, and ignores keepalive comments", async () => {
    const stream = chunkedStream([
      ": keepalive\r\n\r\n",
      'data: {"type":"del',
      'ta","text":"Hel"}\r\n',
      'data: {"type":"delta","text":"lo"}\n',
      "data: [DONE]\n",
    ]);

    const events = [];
    for await (const ev of parseSseStream(stream)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
    ]);
  });
});

describe("OneConnectorClient", () => {
  it("streams meta/delta/done and persists sessionId immediately", async () => {
    const seenMeta: string[] = [];
    const seenDeltas: string[] = [];
    let sentBody: Record<string, unknown> | undefined;

    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      bearerToken: "secret",
      fetchImpl: async (_url, init) => {
        sentBody =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        return new Response(
          chunkedStream([
            'data: {"type":"meta","requestId":"r1","sessionId":"s1","provider":"mock"}\n\n',
            'data: {"type":"delta","text":"Hi "}\n\n',
            'data: {"type":"delta","text":"there"}\n\n',
            'data: {"type":"done","sessionId":"s1","title":"Greeting","followUps":["Tell me more","How does this work?"],"usage":{"inputTokens":5,"outputTokens":2}}\n\n',
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });

    const result = await client.streamChat({
      userPrompt: "Hello",
      generateFollowUps: true,
      onMeta: (m) => seenMeta.push(m.sessionId),
      onDelta: (t) => seenDeltas.push(t),
    });

    expect(sentBody?.generateFollowUps).toBe(true);
    expect(seenMeta).toEqual(["s1"]);
    expect(seenDeltas).toEqual(["Hi ", "there"]);
    expect(result).toEqual({
      sessionId: "s1",
      text: "Hi there",
      title: "Greeting",
      followUps: ["Tell me more", "How does this work?"],
      usage: { inputTokens: 5, outputTokens: 2 },
      recovered: false,
    });
  });

  it("recovers detached turn via GET /v1/sessions/:id on truncated stream or 409 SESSION_BUSY", async () => {
    let pollCount = 0;
    const deltas: string[] = [];

    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      pollIntervalMs: 5,
      fetchImpl: async (url) => {
        const u = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (u.endsWith("/v1/chat/stream")) {
          // Stream drops right after meta + partial delta (no done event).
          return new Response(
            chunkedStream([
              'data: {"type":"meta","requestId":"r2","sessionId":"s2","provider":"mock"}\n\n',
              'data: {"type":"delta","text":"Part 1"}\n\n',
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }
        pollCount++;
        return new Response(
          JSON.stringify({
            sessionId: "s2",
            provider: "mock",
            title: "Recovered",
            inProgress: pollCount === 1,
            requestCount: 1,
            totalInputTokens: 10,
            totalOutputTokens: 6,
            createdAt: "2026-12-20 00:00:00",
            updatedAt: "2026-12-20 00:00:01",
            turns: [
              {
                requestId: "r2",
                userPrompt: "Hi",
                assistantResponse: pollCount === 1 ? "Part 1 & 2" : "Part 1 & 2 done",
                ...(pollCount === 2 ? { followUps: ["Follow up A?", "Follow up B?"] } : {}),
                status: pollCount === 1 ? "running" : "success",
                createdAt: "2026-12-20 00:00:00",
              },
            ],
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
    expect(result.followUps).toEqual(["Follow up A?", "Follow up B?"]);
    expect(deltas.join("")).toBe("Part 1 & 2 done");
    expect(pollCount).toBe(2);
  });

  it("treats DELETE 404 as idempotent success", async () => {
    const client = new OneConnectorClient({
      baseUrl: "http://127.0.0.1:4310",
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });

    await expect(client.deleteSession("s-missing")).resolves.toEqual({
      ok: true,
      sessionId: "s-missing",
    });
  });
});

describe("createOneConnectorProxyHandler", () => {
  it("injects server-side auth & actor headers and forwards chat/sessions routes", async () => {
    const capturedHeaders: Record<string, string> = {};
    const handler = createOneConnectorProxyHandler({
      baseUrl: "https://connector.example.com",
      cfAccessClientId: "cid",
      cfAccessClientSecret: "csec",
      resolveActor: () => ({ endUserId: "u-42", endUserIp: "203.0.113.1" }),
      fetchImpl: async (_url, init) => {
        const h = new Headers(init?.headers);
        h.forEach((v, k) => {
          capturedHeaders[k] = v;
        });
        return new Response('{"sessions":[],"limit":20,"offset":0}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const res = await handler(new Request("https://app.example.com/api/ai/sessions?limit=10"));
    expect(res.status).toBe(200);
    expect(capturedHeaders["cf-access-client-id"]).toBe("cid");
    expect(capturedHeaders["cf-access-client-secret"]).toBe("csec");
    expect(capturedHeaders["x-end-user-id"]).toBe("u-42");
    expect(capturedHeaders["x-end-user-ip"]).toBe("203.0.113.1");
  });
});
