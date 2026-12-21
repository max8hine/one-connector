import { z } from "zod";

export const TTS_DEFAULT_MODEL = "phonon:40m-en";
export const TTS_MODEL = TTS_DEFAULT_MODEL;
export const TTS_DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const TTS_RESPONSE_FORMAT = "wav";
export const TTS_CONTENT_TYPE = "audio/wav";
export const TTS_STREAM_FORMAT = "audio";
export const TTS_DEFAULT_VOICE = "default";
export const TTS_MAX_INPUT_CHARS = 4_096;
export const TTS_HARD_MAX_INPUT_CHARS = 8_192;
export const TTS_MAX_VOICE_CHARS = 64;

export const TTS_VOICES = ["default", "Zoey", "Easton", "Freya", "Hugh", "Hadley"] as const;

export const TtsVoiceSchema = z.enum(TTS_VOICES);
export type TtsVoice = z.infer<typeof TtsVoiceSchema>;

export const TtsSessionMetaSchema = z.object({
  voice: z.string().nullable(),
  model: z.string().nullable().optional(),
  format: z.string().nullable().optional(),
  inputChars: z.number().int().nonnegative(),
  audioBytes: z.number().int().nonnegative().nullable().optional(),
  previewOnly: z.boolean().optional(),
});
export type TtsSessionMeta = z.infer<typeof TtsSessionMetaSchema>;

export const TtsErrorCodeSchema = z.enum([
  "TIMEOUT",
  "CANCELLED",
  "RATE_LIMITED",
  "PROVIDER_ERROR",
  "UNSUPPORTED",
  "UNAVAILABLE",
]);

export type TtsErrorCode = z.infer<typeof TtsErrorCodeSchema>;

/**
 * OpenAI-compatible `POST /v1/audio/speech` payload schema.
 *
 * Unsupported or server-hardcoded OpenAI fields (`model`, `response_format`,
 * `stream_format`, `stream`, `speed`, `instructions`) are intentionally omitted
 * so Zod strips and ignores any client-supplied overrides without failing
 * OpenAI SDK requests.
 */
export function createOpenAISpeechRequestSchema(maxInputChars = TTS_MAX_INPUT_CHARS) {
  return z.object({
    input: z
      .string()
      .trim()
      .min(1, "input must not be empty")
      .max(maxInputChars, `input must be at most ${maxInputChars} characters`),
    voice: z
      .string()
      .trim()
      .min(1, "voice must not be empty")
      .max(TTS_MAX_VOICE_CHARS, `voice must be at most ${TTS_MAX_VOICE_CHARS} characters`)
      .optional(),
  });
}

export const OpenAISpeechRequestSchema = createOpenAISpeechRequestSchema();
export type OpenAISpeechRequest = z.infer<typeof OpenAISpeechRequestSchema>;
