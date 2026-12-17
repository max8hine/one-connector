import { describe, expect, it } from "vite-plus/test";
import {
  ChatStreamRequestSchema,
  MAX_USER_PROMPT_CHARS,
  SessionDetailResponseSchema,
  StreamEventSchema,
} from "./index.ts";

describe("ChatStreamRequestSchema", () => {
  it("accepts a valid chat stream request without profileId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "What are your opening hours?",
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts optional generateTitle and UUID sessionId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "Summarize our previous notes",
      sessionId: "11111111-2222-4333-8444-555555555555",
      generateTitle: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.generateTitle).toBe(true);
    }
  });

  it("rejects missing provider", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      userPrompt: "Hello",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects userPrompt exceeding 4,000 characters", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "a".repeat(MAX_USER_PROMPT_CHARS + 1),
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects non-UUID sessionId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "Hello",
      sessionId: "not-a-uuid",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("StreamEventSchema", () => {
  it("validates meta, delta, done (with optional title), and error events", () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    expect(
      StreamEventSchema.safeParse({
        type: "meta",
        requestId: "req-1",
        sessionId,
        provider: "antigravity",
        title: "Opening Hours",
      }).success,
    ).toBe(true);

    expect(StreamEventSchema.safeParse({ type: "delta", text: "Hi" }).success).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        title: "Opening Hours · Pricing",
        usage: { inputTokens: 10, outputTokens: 20 },
      }).success,
    ).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "error",
        code: "SESSION_NOT_FOUND",
        message: "Session not found",
      }).success,
    ).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "error",
        code: "SESSION_BUSY",
        message: "Session already has an active turn",
      }).success,
    ).toBe(true);
  });
});

describe("SessionDetailResponseSchema", () => {
  it("validates a session detail payload with turns", () => {
    const parsed = SessionDetailResponseSchema.safeParse({
      sessionId: "11111111-2222-4333-8444-555555555555",
      provider: "antigravity",
      title: "Cloudflare Tunnel · Zero Trust",
      inProgress: false,
      requestCount: 1,
      totalInputTokens: 120,
      totalOutputTokens: 45,
      createdAt: "2026-12-17 04:00:00",
      updatedAt: "2026-12-17 04:01:00",
      turns: [
        {
          requestId: "req-1",
          userPrompt: "How do tunnels work?",
          assistantResponse: "Cloudflare Tunnels create outbound-only connections.",
          status: "success",
          createdAt: "2026-12-17 04:01:00",
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});
