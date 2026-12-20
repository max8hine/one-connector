import { describe, expect, it } from "vite-plus/test";
import {
  ChatStreamRequestSchema,
  GEMINI_TTS_VOICES,
  GeminiTtsVoiceSchema,
  MAX_FOLLOW_UP_CHARS,
  MAX_USER_PROMPT_CHARS,
  OpenAIChatCompletionChunkSchema,
  OpenAIChatCompletionRequestSchema,
  OpenAIChatCompletionResponseSchema,
  OpenAIConversationCreateRequestSchema,
  OpenAIConversationDeletedSchema,
  OpenAIConversationItemListSchema,
  OpenAIConversationListSchema,
  OpenAIConversationSchema,
  OpenAIImageGenerationRequestSchema,
  OpenAIImageGenerationResponseSchema,
  OpenAIModelListResponseSchema,
  OpenAISpeechRequestSchema,
  SessionDetailResponseSchema,
  StreamEventSchema,
  TTS_MAX_INPUT_CHARS,
  createChatStreamRequestSchema,
  createOpenAISpeechRequestSchema,
} from "./index.ts";

describe("ChatStreamRequestSchema", () => {
  it("accepts a valid chat stream request without profileId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "What are your opening hours?",
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts optional generateTitle, generateFollowUps, and UUID sessionId", () => {
    const parsed = ChatStreamRequestSchema.safeParse({
      provider: "antigravity",
      userPrompt: "Summarize our previous notes",
      sessionId: "11111111-2222-4333-8444-555555555555",
      generateTitle: true,
      generateFollowUps: true,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.generateTitle).toBe(true);
      expect(parsed.data.generateFollowUps).toBe(true);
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

  it("supports custom prompt ceilings via createChatStreamRequestSchema", () => {
    const schema = createChatStreamRequestSchema(12_000);
    expect(
      schema.safeParse({
        provider: "antigravity",
        userPrompt: "a".repeat(12_000),
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        provider: "antigravity",
        userPrompt: "a".repeat(12_001),
      }).success,
    ).toBe(false);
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
        followUps: ["What are your weekend hours?", "Do you offer group discounts?"],
        usage: { inputTokens: 10, outputTokens: 20 },
      }).success,
    ).toBe(true);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        followUps: [],
      }).success,
    ).toBe(false);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        followUps: ["One", "Two", "Three", "Four"],
      }).success,
    ).toBe(false);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        followUps: ["   "],
      }).success,
    ).toBe(false);

    expect(
      StreamEventSchema.safeParse({
        type: "done",
        sessionId,
        followUps: ["a".repeat(MAX_FOLLOW_UP_CHARS + 1)],
      }).success,
    ).toBe(false);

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
          followUps: ["How does Access protect a tunnel?", "Can tunnels run as a service?"],
          status: "success",
          createdAt: "2026-12-17 04:01:00",
        },
        {
          requestId: "req-2",
          userPrompt: "Thanks!",
          assistantResponse: "You're welcome.",
          status: "success",
          createdAt: "2026-12-17 04:02:00",
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("OpenAI compatibility schemas", () => {
  it("validates chat completion requests with string or text-part content", () => {
    expect(
      OpenAIChatCompletionRequestSchema.safeParse({
        model: "antigravity",
        messages: [{ role: "user", content: "Hello" }],
        stream: true,
        stream_options: { include_usage: true },
      }).success,
    ).toBe(true);

    expect(
      OpenAIChatCompletionRequestSchema.safeParse({
        model: "default",
        messages: [{ role: "user", content: [{ type: "text", text: "Hi there" }] }],
      }).success,
    ).toBe(true);

    expect(
      OpenAIChatCompletionRequestSchema.safeParse({
        model: "default",
        messages: [],
      }).success,
    ).toBe(false);
  });

  it("validates completion responses, streaming chunks, and model lists", () => {
    expect(
      OpenAIChatCompletionResponseSchema.safeParse({
        id: "chatcmpl-123",
        object: "chat.completion",
        created: 1_700_000_000,
        model: "antigravity",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Hello!" },
            logprobs: null,
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }).success,
    ).toBe(true);

    expect(
      OpenAIChatCompletionChunkSchema.safeParse({
        id: "chatcmpl-123",
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model: "antigravity",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Hel" },
            logprobs: null,
            finish_reason: null,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      OpenAIModelListResponseSchema.safeParse({
        object: "list",
        data: [
          { id: "antigravity", object: "model", created: 1_700_000_000, owned_by: "one-connector" },
        ],
      }).success,
    ).toBe(true);
  });
});

describe("OpenAIImageGeneration schemas", () => {
  it("validates image generation requests and b64_json responses", () => {
    expect(
      OpenAIImageGenerationRequestSchema.safeParse({
        model: "antigravity",
        prompt: "Minimalist watercolor lighthouse at dawn",
        size: "1024x1024",
        response_format: "b64_json",
        n: 1,
      }).success,
    ).toBe(true);

    expect(
      OpenAIImageGenerationRequestSchema.safeParse({
        prompt: "Sunset",
      }).success,
    ).toBe(true);

    expect(
      OpenAIImageGenerationRequestSchema.safeParse({
        prompt: "   ",
      }).success,
    ).toBe(false);

    expect(
      OpenAIImageGenerationRequestSchema.safeParse({
        prompt: "a".repeat(MAX_USER_PROMPT_CHARS + 1),
      }).success,
    ).toBe(false);

    expect(
      OpenAIImageGenerationResponseSchema.safeParse({
        created: 1_700_000_000,
        data: [{ b64_json: "iVBORw0KGgo=" }],
      }).success,
    ).toBe(true);
  });
});

describe("OpenAI Conversations schemas", () => {
  it("validates conversation create, resource, list, items, and deleted payloads", () => {
    expect(
      OpenAIConversationCreateRequestSchema.safeParse({
        model: "mock",
        metadata: { source: "web" },
      }).success,
    ).toBe(true);

    const conv = {
      id: "11111111-2222-4333-8444-555555555555",
      object: "conversation" as const,
      created_at: 1_700_000_000,
      metadata: { provider: "mock", in_progress: "false" },
    };
    expect(OpenAIConversationSchema.safeParse(conv).success).toBe(true);

    expect(
      OpenAIConversationListSchema.safeParse({
        object: "list",
        data: [conv],
        first_id: conv.id,
        last_id: conv.id,
        has_more: false,
      }).success,
    ).toBe(true);

    expect(
      OpenAIConversationItemListSchema.safeParse({
        object: "list",
        data: [
          {
            id: "msg_r1_u",
            object: "conversation.item",
            type: "message",
            status: "completed",
            role: "user",
            content: [{ type: "input_text", text: "Hello" }],
          },
          {
            id: "msg_r1_a",
            object: "conversation.item",
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "Hi there!" }],
          },
        ],
        first_id: "msg_r1_u",
        last_id: "msg_r1_a",
        has_more: false,
      }).success,
    ).toBe(true);

    expect(
      OpenAIConversationDeletedSchema.safeParse({
        id: conv.id,
        object: "conversation.deleted",
        deleted: true,
      }).success,
    ).toBe(true);
  });
});

describe("OpenAISpeechRequestSchema", () => {
  it("contains all 30 prebuilt Gemini TTS voices", () => {
    expect(GEMINI_TTS_VOICES).toHaveLength(30);
    for (const voice of GEMINI_TTS_VOICES) {
      expect(GeminiTtsVoiceSchema.safeParse(voice).success).toBe(true);
    }
    expect(GeminiTtsVoiceSchema.safeParse("alloy").success).toBe(false);
  });

  it("validates speech payloads and silently strips hardcoded override fields", () => {
    const parsed = OpenAISpeechRequestSchema.safeParse({
      model: "tts-1",
      response_format: "mp3",
      stream_format: "sse",
      stream: false,
      speed: 1.5,
      input: "Hello! <laugh>",
      voice: "Kore",
      emotion: "cheerful",
      instructions: "Bright and warm tone",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        input: "Hello! <laugh>",
        voice: "Kore",
        emotion: "cheerful",
        instructions: "Bright and warm tone",
      });
    }
  });

  it("enforces empty and maxInputChars bounds", () => {
    expect(OpenAISpeechRequestSchema.safeParse({ input: "   " }).success).toBe(false);
    expect(
      OpenAISpeechRequestSchema.safeParse({ input: "a".repeat(TTS_MAX_INPUT_CHARS + 1) }).success,
    ).toBe(false);

    const custom = createOpenAISpeechRequestSchema(20);
    expect(custom.safeParse({ input: "a".repeat(20) }).success).toBe(true);
    expect(custom.safeParse({ input: "a".repeat(21) }).success).toBe(false);
  });
});
