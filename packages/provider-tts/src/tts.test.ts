import { describe, expect, it } from "vite-plus/test";
import {
  TTS_DEFAULT_MODEL,
  TTS_DEFAULT_OLLAMA_BASE_URL,
  TTS_DEFAULT_VOICE,
  TTS_VOICES,
} from "@one-connector/contracts";
import type { ProviderTtsEvent } from "@one-connector/provider-core";
import {
  buildOllamaTtsRequest,
  createOllamaTtsProviderDriver,
  resolveTtsVoice,
  type OllamaFetch,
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

function makeChunkedResponse(chunks: readonly Uint8Array[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "audio/wav" },
  });
}

describe("voices helper", () => {
  it("accepts all supported Ollama Phonon voices case-insensitively", () => {
    expect(TTS_VOICES).toEqual(["default", "Zoey", "Easton", "Freya", "Hugh", "Hadley"]);
    for (const voice of TTS_VOICES) {
      expect(resolveTtsVoice(voice)).toBe(voice);
      expect(resolveTtsVoice(voice.toLowerCase())).toBe(voice);
      expect(resolveTtsVoice(`  ${voice.toUpperCase()}  `)).toBe(voice);
    }
  });

  it("uses defaultVoice when voice is omitted or blank", () => {
    expect(resolveTtsVoice(undefined)).toBe(TTS_DEFAULT_VOICE);
    expect(resolveTtsVoice("   ")).toBe(TTS_DEFAULT_VOICE);
    expect(resolveTtsVoice(undefined, { defaultVoice: "Zoey" })).toBe("Zoey");
  });

  it("resolves aliases case-insensitively and rejects unknown voices", () => {
    const aliases = { alloy: "Zoey", nova: "Hadley" } as const;
    expect(resolveTtsVoice("ALLOY", { voiceAliases: aliases })).toBe("Zoey");
    expect(resolveTtsVoice("nova", { voiceAliases: aliases })).toBe("Hadley");
    expect(resolveTtsVoice("unknown-voice", { voiceAliases: aliases })).toBeNull();
  });
});

describe("buildOllamaTtsRequest", () => {
  it("builds a clean OpenAI-compatible Ollama speech payload", () => {
    const req = buildOllamaTtsRequest(TTS_DEFAULT_MODEL, {
      text: "Hello from Ollama Phonon!",
      voice: "Zoey",
    });

    expect(req).toEqual({
      model: "phonon:40m-en",
      input: "Hello from Ollama Phonon!",
      voice: "Zoey",
    });
  });
});

describe("OllamaTtsProviderInstance", () => {
  it("reports ready in passiveCheck/activeProbe when Ollama has the model installed", async () => {
    let seenUrl = "";
    const fetchImpl: OllamaFetch = async (input) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          models: [{ name: "phonon:40m-en", model: "phonon:40m-en", capabilities: ["speech"] }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: {
        baseUrl: `${TTS_DEFAULT_OLLAMA_BASE_URL}/`,
        model: TTS_DEFAULT_MODEL,
        defaultVoice: "default",
        healthCheckTimeoutMs: 2_000,
      },
    });

    const passive = await instance.passiveCheck();
    expect(seenUrl).toBe("http://127.0.0.1:11434/api/tags");
    expect(passive.status).toBe("ready");
    expect(passive.capabilities.tts).toBe(true);
    expect(passive.detail).toContain("phonon:40m-en");

    const active = await instance.activeProbe("/tmp");
    expect(active.status).toBe("ready");
  });

  it("reports unavailable when the configured model is not installed", async () => {
    const fetchImpl: OllamaFetch = async () =>
      new Response(JSON.stringify({ models: [{ name: "llama3.2:latest" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: driver.defaultConfig(),
    });

    const check = await instance.passiveCheck();
    expect(check.status).toBe("unavailable");
    expect(check.detail).toContain("ollama pull phonon:40m-en");
  });

  it("reports unavailable when Ollama daemon is unreachable", async () => {
    const fetchImpl: OllamaFetch = async () => {
      throw new TypeError("fetch failed");
    };

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: driver.defaultConfig(),
    });

    const check = await instance.passiveCheck();
    expect(check.status).toBe("unavailable");
    expect(check.detail).toContain("unreachable");
  });

  it("streams WAV chunks verbatim from Ollama /v1/audio/speech", async () => {
    const chunkA = Uint8Array.from([0x52, 0x49, 0x46, 0x46]);
    const chunkB = Uint8Array.from([0x01, 0x02, 0x03, 0x04]);
    let seenUrl = "";
    let seenBody = "";

    const fetchImpl: OllamaFetch = async (input, init) => {
      seenUrl = String(input);
      seenBody = typeof init?.body === "string" ? init.body : "";
      return makeChunkedResponse([chunkA, chunkB]);
    };

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: driver.defaultConfig(),
    });

    const events = await collectEvents(
      instance.streamSpeech!({
        text: "Hello local world",
        voice: "Hadley",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );

    expect(seenUrl).toBe("http://127.0.0.1:11434/v1/audio/speech");
    expect(JSON.parse(seenBody)).toEqual({
      model: "phonon:40m-en",
      input: "Hello local world",
      voice: "Hadley",
    });
    expect(events).toEqual([
      { type: "audio", chunk: chunkA },
      { type: "audio", chunk: chunkB },
      { type: "done" },
    ]);
  });

  it("maps Ollama HTTP error responses to structured TtsErrorCodes", async () => {
    let status = 400;
    let body = JSON.stringify({ error: { message: "instructions are not supported" } });

    const fetchImpl: OllamaFetch = async () =>
      new Response(body, {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: driver.defaultConfig(),
    });

    const badReq = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "default",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(badReq).toEqual([
      { type: "error", code: "UNSUPPORTED", message: "instructions are not supported" },
    ]);

    status = 404;
    body = JSON.stringify({ error: { message: "model not found" } });
    const notFound = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "default",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(notFound).toEqual([
      { type: "error", code: "UNAVAILABLE", message: "model not found" },
    ]);

    status = 500;
    body = "internal ollama crash";
    const serverErr = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "default",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(serverErr).toEqual([
      { type: "error", code: "PROVIDER_ERROR", message: "internal ollama crash" },
    ]);
  });

  it("handles pre-aborted signals and connection refused errors", async () => {
    const fetchImpl: OllamaFetch = async () => {
      const err = new TypeError("fetch failed");
      (err as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
      throw err;
    };

    const driver = createOllamaTtsProviderDriver({ fetchImpl });
    const instance = driver.create({
      instanceId: "tts",
      timeoutMs: 10_000,
      config: driver.defaultConfig(),
    });

    const aborted = new AbortController();
    aborted.abort();
    const cancelEvents = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "default",
        timeoutMs: 10_000,
        signal: aborted.signal,
      }),
    );
    expect(cancelEvents).toEqual([
      { type: "error", code: "CANCELLED", message: "Speech synthesis cancelled" },
    ]);

    const connRefused = await collectEvents(
      instance.streamSpeech!({
        text: "Hi",
        voice: "default",
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    );
    expect(connRefused).toHaveLength(1);
    expect(connRefused[0]).toMatchObject({ type: "error", code: "UNAVAILABLE" });
  });
});
