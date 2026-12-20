import { GoogleGenAI, type Interactions } from "@google/genai";
import {
  GeminiTtsVoiceSchema,
  TTS_DEFAULT_VOICE,
  TTS_MODEL,
  TTS_UPSTREAM_MIME_TYPE,
  type ProviderCapabilities,
  type ProviderStatusSnapshot,
  type TtsErrorCode,
  type Usage,
} from "@one-connector/contracts";
import type {
  ProviderDriver,
  ProviderDriverCreateInput,
  ProviderInstance,
  ProviderTtsEvent,
  ProviderTtsInput,
} from "@one-connector/provider-core";
import { z } from "zod";

export const GeminiTtsDriverConfigSchema = z.object({
  apiKey: z.string().trim().min(1).optional(),
  defaultVoice: GeminiTtsVoiceSchema.default(TTS_DEFAULT_VOICE),
  voiceAliases: z.record(z.string(), GeminiTtsVoiceSchema).optional(),
  apiVersion: z.string().trim().min(1).default("v1beta"),
});

export type GeminiTtsDriverConfig = z.infer<typeof GeminiTtsDriverConfigSchema>;

const GEMINI_TTS_CAPABILITIES: ProviderCapabilities = {
  streaming: false,
  sessionResume: false,
  systemPromptFlag: false,
  compaction: false,
  tts: true,
};

export type GeminiTtsCreateParams =
  Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;

export interface GeminiTtsRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeout_ms?: number;
}

export interface GeminiTtsClient {
  readonly interactions: {
    create(
      params: GeminiTtsCreateParams,
      options?: GeminiTtsRequestOptions,
    ): Promise<AsyncIterable<Interactions.InteractionSSEEvent>>;
  };
}

export type GeminiTtsClientFactory = (config: GeminiTtsDriverConfig) => GeminiTtsClient;

export const TTS_DEFAULT_SAMPLE_RATE = 24_000;
export const TTS_DEFAULT_CHANNELS = 1;
const TTS_BITS_PER_SAMPLE = 16;
const WAV_HEADER_BYTES = 44;
const WAV_STREAMING_SIZE = 0xffffffff;

/**
 * Builds a 44-byte RIFF/WAVE PCM header with streaming (`0xFFFFFFFF`) chunk
 * sizes so raw little-endian `audio/l16` deltas from Gemini can be streamed
 * downstream as a single continuous `audio/wav` stream without embedded C2PA
 * metadata chunks.
 */
export function createStreamingWavHeader(options?: {
  readonly sampleRate?: number;
  readonly channels?: number;
}): Uint8Array {
  const sampleRate =
    options?.sampleRate && options.sampleRate > 0 ? options.sampleRate : TTS_DEFAULT_SAMPLE_RATE;
  const channels =
    options?.channels && options.channels > 0 ? options.channels : TTS_DEFAULT_CHANNELS;
  const bytesPerSample = TTS_BITS_PER_SAMPLE / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;

  const buffer = Buffer.alloc(WAV_HEADER_BYTES);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(WAV_STREAMING_SIZE, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(TTS_BITS_PER_SAMPLE, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(WAV_STREAMING_SIZE, 40);
  return Uint8Array.from(buffer);
}

export function buildGeminiTtsRequest(input: ProviderTtsInput): GeminiTtsCreateParams {
  const style = input.style?.trim();
  return {
    model: TTS_MODEL,
    store: false,
    stream: true,
    input: [
      {
        type: "user_input",
        content: [
          {
            type: "text",
            text: input.text,
            ...(style
              ? {
                  annotations: [
                    {
                      type: "speech_metadata" as const,
                      style,
                    },
                  ],
                }
              : {}),
          },
        ],
      },
    ],
    response_format: {
      type: "audio",
      mime_type: TTS_UPSTREAM_MIME_TYPE,
    },
    generation_config: {
      speech_config: [{ voice: input.voice }],
    },
  };
}

function sanitizeErrorMessage(message: string, apiKey: string | undefined): string {
  const trimmed = message.trim() || "Gemini TTS request failed";
  if (!apiKey) return trimmed;
  return trimmed.split(apiKey).join("[REDACTED]");
}

function extractUsage(raw: Interactions.Usage | undefined): Usage | undefined {
  if (!raw) return undefined;
  const inputTokens =
    typeof raw.total_input_tokens === "number" ? raw.total_input_tokens : undefined;
  const outputTokens =
    typeof raw.total_output_tokens === "number" ? raw.total_output_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return { inputTokens, outputTokens };
}

function classifyUpstreamError(
  error: unknown,
  signal: AbortSignal,
  apiKey: string | undefined,
): { readonly code: TtsErrorCode; readonly message: string } {
  if (signal.aborted) {
    return { code: "CANCELLED", message: "Speech synthesis cancelled" };
  }

  const name = error instanceof Error ? error.name : "";
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = sanitizeErrorMessage(rawMessage, apiKey);
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  const statusCode =
    typeof status === "number"
      ? status
      : typeof error === "object" && error !== null && "statusCode" in error
        ? (error as { statusCode?: unknown }).statusCode
        : undefined;

  if (name === "AbortError") {
    return { code: "CANCELLED", message: "Speech synthesis cancelled" };
  }

  if (name === "RequestTimeoutError" || /\btimed?\s*out\b/i.test(message)) {
    return { code: "TIMEOUT", message };
  }

  if (
    statusCode === 429 ||
    /\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]?limit|quota\s+exceeded/i.test(message)
  ) {
    return { code: "RATE_LIMITED", message };
  }

  return { code: "PROVIDER_ERROR", message };
}

function classifyEventError(
  code: string | undefined,
  message: string | undefined,
  apiKey: string | undefined,
): { readonly code: TtsErrorCode; readonly message: string } {
  const combined = `${code ?? ""} ${message ?? ""}`;
  const cleanMessage = sanitizeErrorMessage(message ?? code ?? "Gemini TTS stream error", apiKey);
  if (/\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]?limit|quota\s+exceeded/i.test(combined)) {
    return { code: "RATE_LIMITED", message: cleanMessage };
  }
  if (/timeout|DEADLINE_EXCEEDED/i.test(combined)) {
    return { code: "TIMEOUT", message: cleanMessage };
  }
  if (/cancel/i.test(combined)) {
    return { code: "CANCELLED", message: cleanMessage };
  }
  return { code: "PROVIDER_ERROR", message: cleanMessage };
}

function defaultClientFactory(config: GeminiTtsDriverConfig): GeminiTtsClient {
  return new GoogleGenAI({
    apiKey: config.apiKey,
    httpOptions: { apiVersion: config.apiVersion },
  }) as unknown as GeminiTtsClient;
}

class GeminiTtsProviderInstance implements ProviderInstance {
  readonly instanceId: string;
  readonly driverKind = "tts" as const;
  readonly capabilities: ProviderCapabilities = GEMINI_TTS_CAPABILITIES;
  readonly #config: GeminiTtsDriverConfig;
  readonly #clientFactory: GeminiTtsClientFactory;

  constructor(
    input: ProviderDriverCreateInput<GeminiTtsDriverConfig>,
    clientFactory: GeminiTtsClientFactory,
  ) {
    this.instanceId = input.instanceId;
    this.#config = input.config;
    this.#clientFactory = clientFactory;
  }

  async passiveCheck(): Promise<ProviderStatusSnapshot> {
    const hasKey = Boolean(this.#config.apiKey && this.#config.apiKey.trim().length > 0);
    return {
      instanceId: this.instanceId,
      driverKind: this.driverKind,
      status: hasKey ? "ready" : "unavailable",
      capabilities: this.capabilities,
      checkedAt: new Date().toISOString(),
      detail: hasKey ? "GEMINI_API_KEY configured" : "GEMINI_API_KEY is not set",
    };
  }

  async activeProbe(_profileDir: string): Promise<ProviderStatusSnapshot> {
    // Avoid billable speech synthesis during health probes.
    return this.passiveCheck();
  }

  async *streamTurn(): AsyncIterable<{
    readonly type: "error";
    readonly code: "PROVIDER_ERROR";
    readonly message: string;
  }> {
    yield {
      type: "error",
      code: "PROVIDER_ERROR",
      message: `Provider '${this.instanceId}' only supports /v1/audio/speech`,
    };
  }

  async *streamSpeech(input: ProviderTtsInput): AsyncIterable<ProviderTtsEvent> {
    const apiKey = this.#config.apiKey?.trim();
    if (!apiKey) {
      yield {
        type: "error",
        code: "UNAVAILABLE",
        message: "GEMINI_API_KEY is not set",
      };
      return;
    }

    if (input.signal.aborted) {
      yield {
        type: "error",
        code: "CANCELLED",
        message: "Speech synthesis cancelled",
      };
      return;
    }

    const request = buildGeminiTtsRequest(input);
    let usage: Usage | undefined;
    let headerEmitted = false;
    let pendingPcm = Buffer.alloc(0);
    let frameBytes = TTS_DEFAULT_CHANNELS * (TTS_BITS_PER_SAMPLE / 8);

    try {
      const client = this.#clientFactory({ ...this.#config, apiKey });
      const stream = await client.interactions.create(request, {
        signal: input.signal,
        timeout_ms: input.timeoutMs,
      });

      for await (const event of stream) {
        if (input.signal.aborted) {
          yield {
            type: "error",
            code: "CANCELLED",
            message: "Speech synthesis cancelled",
          };
          return;
        }

        if (event.event_type === "step.delta") {
          const delta = event.delta;
          if (delta.type === "audio" && typeof delta.data === "string" && delta.data.length > 0) {
            const rawChunk = Buffer.from(delta.data, "base64");
            const combined =
              pendingPcm.length > 0 ? Buffer.concat([pendingPcm, rawChunk]) : rawChunk;

            if (!headerEmitted) {
              const sampleRate =
                typeof delta.sample_rate === "number" && delta.sample_rate > 0
                  ? delta.sample_rate
                  : TTS_DEFAULT_SAMPLE_RATE;
              const channels =
                typeof delta.channels === "number" && delta.channels > 0
                  ? delta.channels
                  : TTS_DEFAULT_CHANNELS;
              frameBytes = channels * (TTS_BITS_PER_SAMPLE / 8);
              const alignedLength = combined.length - (combined.length % frameBytes);
              if (alignedLength === 0) {
                pendingPcm = Buffer.from(combined);
                continue;
              }
              const header = createStreamingWavHeader({ sampleRate, channels });
              const pcmSlice = combined.subarray(0, alignedLength);
              pendingPcm = Buffer.from(combined.subarray(alignedLength));
              headerEmitted = true;
              yield {
                type: "audio",
                chunk: Uint8Array.from(Buffer.concat([header, pcmSlice])),
              };
            } else {
              const alignedLength = combined.length - (combined.length % frameBytes);
              if (alignedLength === 0) {
                pendingPcm = Buffer.from(combined);
                continue;
              }
              const pcmSlice = combined.subarray(0, alignedLength);
              pendingPcm = Buffer.from(combined.subarray(alignedLength));
              yield {
                type: "audio",
                chunk: Uint8Array.from(pcmSlice),
              };
            }
          }
          continue;
        }

        if (event.event_type === "interaction.completed") {
          const eventUsage = extractUsage(event.interaction.usage);
          if (eventUsage) {
            usage = eventUsage;
          }
          if (event.interaction.status === "failed") {
            yield {
              type: "error",
              code: "PROVIDER_ERROR",
              message: "Gemini TTS interaction failed",
            };
            return;
          }
          if (event.interaction.status === "cancelled") {
            yield {
              type: "error",
              code: "CANCELLED",
              message: "Gemini TTS interaction was cancelled",
            };
            return;
          }
          continue;
        }

        if (event.event_type === "error") {
          const classified = classifyEventError(event.error?.code, event.error?.message, apiKey);
          yield {
            type: "error",
            code: classified.code,
            message: classified.message,
          };
          return;
        }
      }

      yield { type: "done", usage };
    } catch (error) {
      const classified = classifyUpstreamError(error, input.signal, apiKey);
      yield {
        type: "error",
        code: classified.code,
        message: classified.message,
      };
    }
  }
}

export function createGeminiTtsProviderDriver(options?: {
  readonly clientFactory?: GeminiTtsClientFactory;
}): ProviderDriver<GeminiTtsDriverConfig> {
  const clientFactory = options?.clientFactory ?? defaultClientFactory;
  return {
    driverKind: "tts",
    configSchema: GeminiTtsDriverConfigSchema,
    defaultConfig: () => GeminiTtsDriverConfigSchema.parse({}),
    create: (input) => new GeminiTtsProviderInstance(input, clientFactory),
  };
}

export const geminiTtsProviderDriver: ProviderDriver<GeminiTtsDriverConfig> =
  createGeminiTtsProviderDriver();
