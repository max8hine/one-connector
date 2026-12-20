import { describe, expect, it } from "vite-plus/test";
import type { Interactions } from "@google/genai";
import {
  GEMINI_TTS_VOICES,
  TTS_DEFAULT_VOICE,
  TTS_MODEL,
  TTS_UPSTREAM_MIME_TYPE,
} from "@one-connector/contracts";
import type { ProviderTtsEvent } from "@one-connector/provider-core";
import {
  buildGeminiTtsRequest,
  buildTtsStyle,
  createGeminiTtsProviderDriver,
  createStreamingWavHeader,
  resolveTtsVoice,
  type GeminiTtsCreateParams,
  type GeminiTtsRequestOptions,
} from "./index.ts";

async function collectEvents(
  iterable: AsyncIterable<ProviderTtsEvent>,
): Promise<ProviderTtsEvent[]> {
  const events: ProviderTtsEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

async function* yieldEvents<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) {
    yield item;
  }
}

describe("voices and style helpers", () => {
  it("accepts all 30 prebuilt Gemini TTS voices case-insensitively", () => {
    expect(GEMINI_TTS_VOICES).toHaveLength(30);
    for (const voice of GEMINI_TTS_VOICES) {
      expect(resolveTtsVoice(voice)).toBe(voice);
      expect(resolveTtsVoice(voice.toLowerCase())).toBe(voice);
      expect(resolveTtsVoice(`  ${voice.toUpperCase()}  `)).toBe(voice);
    }
  });

  it("uses defaultVoice when voice is omitted or blank", () => {
    expect(resolveTtsVoice(undefined)).toBe(TTS_DEFAULT_VOICE);
    expect(resolveTtsVoice("   ")).toBe(TTS_DEFAULT_VOICE);
    expect(resolveTtsVoice(undefined, { defaultVoice: "Puck" })).toBe("Puck");
  });

  it("resolves aliases case-insensitively and rejects unknown voices", () => {
    const aliases = { alloy: "Kore", nova: "Zephyr" } as const;
    expect(resolveTtsVoice("ALLOY", { voiceAliases: aliases })).toBe("Kore");
    expect(resolveTtsVoice("nova", { voiceAliases: aliases })).toBe("Zephyr");
    expect(resolveTtsVoice("unknown-voice", { voiceAliases: aliases })).toBeNull();
  });

  it("composes style from emotion and instructions", () => {
    expect(buildTtsStyle()).toBeUndefined();
    expect(buildTtsStyle("  ", "  ")).toBeUndefined();
    expect(buildTtsStyle("excited")).toBe("Emotion: excited");
    expect(buildTtsStyle(undefined, "Calm, measured cadence")).toBe("Calm, measured cadence");
    expect(buildTtsStyle("warm", "Speak softly")).toBe("Emotion: warm. Speak softly");
  });
});

describe("buildGeminiTtsRequest", () => {
  it("builds a stateless streaming wav request with inline vocal tags preserved", () => {
    const text = "Hey there! <laugh> That was wild <sigh> |mhm|";
    const req = buildGeminiTtsRequest({
      text,
      voice: "Aoede",
      style: "Emotion: playful. Upbeat delivery",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    expect(req).toEqual({
      model: TTS_MODEL,
      store: false,
      stream: true,
      input: [
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text,
              annotations: [
                {
                  type: "speech_metadata",
                  style: "Emotion: playful. Upbeat delivery",
                },
              ],
            },
          ],
        },
      ],
      response_format: {
        type: "audio",
        mime_type: TTS_UPSTREAM_MIME_TYPE,
      },
      generation_config: {
        speech_config: [{ voice: "Aoede" }],
      },
    });
  });

  it("omits annotations when style is absent", () => {
    const req = buildGeminiTtsRequest({
      text: "Hello world",
      voice: "Kore",
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    expect(req.input).toEqual([
      {
        type: "user_input",
        content: [{ type: "text", text: "Hello world" }],
      },
    ]);
  });
});

describe("geminiTtsProviderDriver", () => {
  it("reports passiveCheck status without leaking API keys", async () => {
    const secret = "AIzaSy-super-secret-test-key";
    const driver = createGeminiTtsProviderDriver();

    const ready = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { apiKey: secret, defaultVoice: "Kore", apiVersion: "v1beta" },
    });
    const readySnap = await ready.passiveCheck();
    expect(readySnap.status).toBe("ready");
    expect(readySnap.capabilities.tts).toBe(true);
    expect(readySnap.capabilities.streaming).toBe(false);
    expect(JSON.stringify(readySnap)).not.toContain(secret);

    const activeSnap = await ready.activeProbe("/tmp/unused");
    expect(activeSnap.status).toBe("ready");
    expect(JSON.stringify(activeSnap)).not.toContain(secret);

    const missing = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { defaultVoice: "Kore", apiVersion: "v1beta" },
    });
    const missingSnap = await missing.passiveCheck();
    expect(missingSnap.status).toBe("unavailable");
    expect(missingSnap.detail).toContain("GEMINI_API_KEY");
  });

  it("decodes streamed audio/l16 chunks into a single continuous WAV stream and emits done with usage", async () => {
    let capturedParams: GeminiTtsCreateParams | undefined;
    let capturedOptions: GeminiTtsRequestOptions | undefined;

    // Deliberately split a 16-bit PCM sample across chunk1 and chunk2.
    const chunk1 = Uint8Array.from([0x7f, 0x80, 0x81]);
    const chunk2 = Uint8Array.from([0x82, 0xfe, 0xff]);
    const expectedHeader = createStreamingWavHeader({ sampleRate: 24_000, channels: 1 });

    const driver = createGeminiTtsProviderDriver({
      clientFactory: () => ({
        interactions: {
          create: async (params, options) => {
            capturedParams = params;
            capturedOptions = options;
            return yieldEvents<Interactions.InteractionSSEEvent>([
              {
                event_type: "step.delta",
                index: 0,
                delta: {
                  type: "audio",
                  mime_type: "audio/l16",
                  sample_rate: 24_000,
                  channels: 1,
                  data: Buffer.from(chunk1).toString("base64"),
                },
              },
              {
                event_type: "step.delta",
                index: 0,
                delta: {
                  type: "text",
                  text: "ignored non-audio delta",
                },
              },
              {
                event_type: "step.delta",
                index: 0,
                delta: {
                  type: "audio",
                  mime_type: "audio/l16",
                  sample_rate: 24_000,
                  channels: 1,
                  data: Buffer.from(chunk2).toString("base64"),
                },
              },
              {
                event_type: "interaction.completed",
                interaction: {
                  id: "inter-1",
                  status: "completed",
                  usage: {
                    total_input_tokens: 18,
                    total_output_tokens: 42,
                  },
                },
              },
            ]);
          },
        },
      }),
    });

    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 12_000,
      config: { apiKey: "test-key", defaultVoice: "Kore", apiVersion: "v1beta" },
    });

    const ac = new AbortController();
    const events = await collectEvents(
      instance.streamSpeech!({
        text: "Test <laugh> speech",
        voice: "Puck",
        style: "Emotion: happy",
        timeoutMs: 12_000,
        signal: ac.signal,
      }),
    );

    expect(capturedParams?.model).toBe(TTS_MODEL);
    expect(capturedOptions?.signal).toBe(ac.signal);
    expect(capturedOptions?.timeout_ms).toBe(12_000);
    expect(expectedHeader.byteLength).toBe(44);
    expect(Buffer.from(expectedHeader).subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(Buffer.from(expectedHeader).subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(Buffer.from(expectedHeader).readUInt32LE(24)).toBe(24_000);
    expect(Buffer.from(expectedHeader).readUInt16LE(22)).toBe(1);
    expect(Buffer.from(expectedHeader).readUInt16LE(34)).toBe(16);
    expect(events).toEqual([
      {
        type: "audio",
        chunk: Uint8Array.from([...expectedHeader, 0x7f, 0x80]),
      },
      {
        type: "audio",
        chunk: Uint8Array.from([0x81, 0x82, 0xfe, 0xff]),
      },
      { type: "done", usage: { inputTokens: 18, outputTokens: 42 } },
    ]);
  });

  it("handles empty stream cleanly with done", async () => {
    const driver = createGeminiTtsProviderDriver({
      clientFactory: () => ({
        interactions: {
          create: async () => yieldEvents<Interactions.InteractionSSEEvent>([]),
        },
      }),
    });

    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { apiKey: "test-key", defaultVoice: "Kore", apiVersion: "v1beta" },
    });

    const events = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "Kore",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );

    expect(events).toEqual([{ type: "done", usage: undefined }]);
  });

  it("classifies rate limits, redacts secrets, and handles aborts", async () => {
    const secret = "secret-gemini-key-123";
    const rateLimitedDriver = createGeminiTtsProviderDriver({
      clientFactory: () => ({
        interactions: {
          create: async () => {
            throw Object.assign(new Error(`429 RESOURCE_EXHAUSTED for key ${secret}`), {
              status: 429,
            });
          },
        },
      }),
    });

    const instance = rateLimitedDriver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { apiKey: secret, defaultVoice: "Kore", apiVersion: "v1beta" },
    });

    const rateEvents = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "Kore",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(rateEvents).toHaveLength(1);
    expect(rateEvents[0]).toMatchObject({ type: "error", code: "RATE_LIMITED" });
    if (rateEvents[0]?.type === "error") {
      expect(rateEvents[0].message).not.toContain(secret);
      expect(rateEvents[0].message).toContain("[REDACTED]");
    }

    const ac = new AbortController();
    ac.abort();
    const cancelEvents = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "Kore",
        timeoutMs: 10_000,
        signal: ac.signal,
      }),
    );
    expect(cancelEvents).toEqual([
      { type: "error", code: "CANCELLED", message: "Speech synthesis cancelled" },
    ]);
  });

  it("returns error event when stream emits upstream error event", async () => {
    const driver = createGeminiTtsProviderDriver({
      clientFactory: () => ({
        interactions: {
          create: async () =>
            yieldEvents<Interactions.InteractionSSEEvent>([
              {
                event_type: "error",
                error: { code: "RESOURCE_EXHAUSTED", message: "Too many requests" },
              },
            ]),
        },
      }),
    });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { apiKey: "k", defaultVoice: "Kore", apiVersion: "v1beta" },
    });
    const events = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "Kore",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(events).toEqual([{ type: "error", code: "RATE_LIMITED", message: "Too many requests" }]);
  });

  it("rejects streamTurn on the TTS provider", async () => {
    const driver = createGeminiTtsProviderDriver();
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: { apiKey: "k", defaultVoice: "Kore", apiVersion: "v1beta" },
    });
    const events = [];
    for await (const event of instance.streamTurn({
      wrappedPrompt: "hi",
      profileDir: "/tmp",
      timeoutMs: 1000,
      maxOutputChars: 1000,
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }
    expect(events).toEqual([
      {
        type: "error",
        code: "PROVIDER_ERROR",
        message: "Provider 'tts' only supports /v1/audio/speech",
      },
    ]);
  });
});
