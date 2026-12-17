import { describe, expect, it } from "vite-plus/test";
import { ChatStreamRequestSchema, MAX_USER_PROMPT_CHARS, StreamEventSchema } from "./index.ts";

describe("ChatStreamRequestSchema", () => {
  it("accepts a valid chat stream request", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      profileId: "example",
      provider: "antigravity",
      userPrompt: "What are your opening hours?",
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects missing profileId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "Hello",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects path traversal in profileId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      profileId: "../secrets",
      provider: "antigravity",
      userPrompt: "Hello",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects userPrompt exceeding 4,000 characters", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      profileId: "example",
      provider: "antigravity",
      userPrompt: "a".repeat(MAX_USER_PROMPT_CHARS + 1),
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects non-UUID sessionId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      profileId: "example",
      provider: "antigravity",
      userPrompt: "Hello",
      sessionId: "not-a-uuid",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("StreamEventSchema", () => {
  it("validates meta, delta, done, and error events", () => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    expect(
      StreamEventSchema.safeParse({
        type: "meta",
        requestId: "req-1",
        sessionId,
        provider: "antigravity",
      }).success,
    ).toBe(true);

    expect(StreamEventSchema.safeParse({ type: "delta", text: "Hi" }).success).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        usage: { inputTokens: 10, outputTokens: 20 },
      }).success,
    ).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "error",
        code: "SESSION_EXPIRED",
        message: "Conversation no longer exists",
      }).success,
    ).toBe(true);
  });
});
