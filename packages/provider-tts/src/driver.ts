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
            yield {
              type: "audio",
              chunk: Uint8Array.from(Buffer.from(delta.data, "base64")),
            };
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
