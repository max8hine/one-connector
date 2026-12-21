import {
  TTS_DEFAULT_MODEL,
  TTS_DEFAULT_OLLAMA_BASE_URL,
  TTS_DEFAULT_VOICE,
  TtsVoiceSchema,
  type ProviderCapabilities,
  type ProviderStatusSnapshot,
  type TtsErrorCode,
} from "@one-connector/contracts";
import type {
  ProviderDriver,
  ProviderDriverCreateInput,
  ProviderInstance,
  ProviderTtsEvent,
  ProviderTtsInput,
} from "@one-connector/provider-core";
import { z } from "zod";

export const OllamaTtsDriverConfigSchema = z.object({
  baseUrl: z.string().trim().url().default(TTS_DEFAULT_OLLAMA_BASE_URL),
  model: z.string().trim().min(1).default(TTS_DEFAULT_MODEL),
  defaultVoice: TtsVoiceSchema.default(TTS_DEFAULT_VOICE),
  voiceAliases: z.record(z.string(), TtsVoiceSchema).optional(),
  healthCheckTimeoutMs: z.number().int().positive().default(2_000),
});

export type OllamaTtsDriverConfig = z.infer<typeof OllamaTtsDriverConfigSchema>;

const OLLAMA_TTS_CAPABILITIES: ProviderCapabilities = {
  streaming: false,
  sessionResume: false,
  systemPromptFlag: false,
  compaction: false,
  tts: true,
};

export interface OllamaTtsRequestPayload {
  readonly model: string;
  readonly input: string;
  readonly voice: string;
}

export type OllamaFetch = typeof fetch;

export function buildOllamaTtsRequest(
  model: string,
  input: Pick<ProviderTtsInput, "text" | "voice">,
): OllamaTtsRequestPayload {
  return {
    model,
    input: input.text,
    voice: input.voice,
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function modelMatchesTag(installedName: string, configuredModel: string): boolean {
  const installed = installedName.trim().toLowerCase();
  const target = configuredModel.trim().toLowerCase();
  if (installed === target) return true;
  if (!target.includes(":") && installed === `${target}:latest`) return true;
  return false;
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    if (!text) return `Ollama TTS returned HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string };
      if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
        return parsed.error.trim();
      }
      if (
        typeof parsed.error === "object" &&
        parsed.error !== null &&
        typeof parsed.error.message === "string" &&
        parsed.error.message.trim().length > 0
      ) {
        return parsed.error.message.trim();
      }
    } catch {
      // Fall through to raw text body.
    }
    return text.slice(0, 300);
  } catch {
    return `Ollama TTS returned HTTP ${response.status}`;
  }
}

function mapHttpStatusToErrorCode(status: number): TtsErrorCode {
  if (status === 400 || status === 422) return "UNSUPPORTED";
  if (status === 404 || status === 503) return "UNAVAILABLE";
  if (status === 408 || status === 504) return "TIMEOUT";
  if (status === 429) return "RATE_LIMITED";
  return "PROVIDER_ERROR";
}

function classifyFetchError(
  error: unknown,
  signal: AbortSignal,
): { readonly code: TtsErrorCode; readonly message: string } {
  if (signal.aborted) {
    return { code: "CANCELLED", message: "Speech synthesis cancelled" };
  }

  const name = error instanceof Error ? error.name : "";
  const message =
    (error instanceof Error ? error.message : String(error)).trim() || "Ollama TTS request failed";
  const causeCode =
    error instanceof Error &&
    typeof error.cause === "object" &&
    error.cause !== null &&
    "code" in error.cause
      ? String((error.cause as { code?: unknown }).code ?? "")
      : "";

  if (name === "AbortError") {
    return { code: "CANCELLED", message: "Speech synthesis cancelled" };
  }

  if (name === "TimeoutError" || /\btimed?\s*out\b/i.test(message)) {
    return { code: "TIMEOUT", message };
  }

  if (
    causeCode === "ECONNREFUSED" ||
    causeCode === "EHOSTUNREACH" ||
    causeCode === "ENOTFOUND" ||
    /ECONNREFUSED|fetch failed/i.test(message)
  ) {
    return {
      code: "UNAVAILABLE",
      message: `Unable to reach local Ollama API: ${message}`,
    };
  }

  return { code: "PROVIDER_ERROR", message };
}

class OllamaTtsProviderInstance implements ProviderInstance {
  readonly instanceId: string;
  readonly driverKind = "tts" as const;
  readonly capabilities: ProviderCapabilities = OLLAMA_TTS_CAPABILITIES;
  readonly #config: OllamaTtsDriverConfig;
  readonly #fetchImpl: OllamaFetch;

  constructor(
    input: ProviderDriverCreateInput<OllamaTtsDriverConfig>,
    fetchImpl: OllamaFetch,
  ) {
    this.instanceId = input.instanceId;
    this.#config = input.config;
    this.#fetchImpl = fetchImpl;
  }

  async passiveCheck(): Promise<ProviderStatusSnapshot> {
    const baseUrl = normalizeBaseUrl(this.#config.baseUrl);
    const model = this.#config.model;
    const checkedAt = new Date().toISOString();

    try {
      const response = await this.#fetchImpl(`${baseUrl}/api/tags`, {
        method: "GET",
        signal: AbortSignal.timeout(this.#config.healthCheckTimeoutMs),
      });

      if (!response.ok) {
        return {
          instanceId: this.instanceId,
          driverKind: this.driverKind,
          status: "unavailable",
          capabilities: this.capabilities,
          checkedAt,
          detail: `Ollama /api/tags returned HTTP ${response.status}`,
        };
      }

      const payload = (await response.json()) as {
        models?: Array<{ name?: string; model?: string }>;
      };
      const models = Array.isArray(payload.models) ? payload.models : [];
      const found = models.some(
        (entry) =>
          (typeof entry.name === "string" && modelMatchesTag(entry.name, model)) ||
          (typeof entry.model === "string" && modelMatchesTag(entry.model, model)),
      );

      if (!found) {
        return {
          instanceId: this.instanceId,
          driverKind: this.driverKind,
          status: "unavailable",
          capabilities: this.capabilities,
          checkedAt,
          detail: `Ollama model "${model}" is not installed (run: ollama pull ${model})`,
        };
      }

      return {
        instanceId: this.instanceId,
        driverKind: this.driverKind,
        status: "ready",
        capabilities: this.capabilities,
        checkedAt,
        detail: `Ollama ready (${model})`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        instanceId: this.instanceId,
        driverKind: this.driverKind,
        status: "unavailable",
        capabilities: this.capabilities,
        checkedAt,
        detail: `Ollama unreachable at ${baseUrl}: ${message}`,
      };
    }
  }

  async activeProbe(_profileDir: string): Promise<ProviderStatusSnapshot> {
    // Verify Ollama daemon and model availability without synthesizing audio.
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
    if (input.signal.aborted) {
      yield {
        type: "error",
        code: "CANCELLED",
        message: "Speech synthesis cancelled",
      };
      return;
    }

    const baseUrl = normalizeBaseUrl(this.#config.baseUrl);
    const requestPayload = buildOllamaTtsRequest(this.#config.model, input);

    let response: Response;
    try {
      response = await this.#fetchImpl(`${baseUrl}/v1/audio/speech`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestPayload),
        signal: input.signal,
      });
    } catch (error) {
      const classified = classifyFetchError(error, input.signal);
      yield {
        type: "error",
        code: classified.code,
        message: classified.message,
      };
      return;
    }

    if (!response.ok) {
      const message = await readErrorMessage(response);
      yield {
        type: "error",
        code: mapHttpStatusToErrorCode(response.status),
        message,
      };
      return;
    }

    if (!response.body) {
      yield {
        type: "error",
        code: "PROVIDER_ERROR",
        message: "Ollama TTS response body was empty",
      };
      return;
    }

    const reader = response.body.getReader();
    let streamCompleted = false;
    try {
      while (true) {
        if (input.signal.aborted) {
          yield {
            type: "error",
            code: "CANCELLED",
            message: "Speech synthesis cancelled",
          };
          return;
        }

        const { done, value } = await reader.read();
        if (done) {
          streamCompleted = true;
          break;
        }

        if (value && value.byteLength > 0) {
          yield {
            type: "audio",
            chunk: value,
          };
        }
      }

      yield { type: "done" };
    } catch (error) {
      const classified = classifyFetchError(error, input.signal);
      yield {
        type: "error",
        code: classified.code,
        message: classified.message,
      };
    } finally {
      if (!streamCompleted) {
        try {
          await reader.cancel();
        } catch {
          // Reader may already be closed/cancelled.
        }
      }
      reader.releaseLock();
    }
  }
}

export function createOllamaTtsProviderDriver(options?: {
  readonly fetchImpl?: OllamaFetch;
}): ProviderDriver<OllamaTtsDriverConfig> {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  return {
    driverKind: "tts",
    configSchema: OllamaTtsDriverConfigSchema,
    defaultConfig: () => OllamaTtsDriverConfigSchema.parse({}),
    create: (input) => new OllamaTtsProviderInstance(input, fetchImpl),
  };
}

export const ollamaTtsProviderDriver: ProviderDriver<OllamaTtsDriverConfig> =
  createOllamaTtsProviderDriver();
