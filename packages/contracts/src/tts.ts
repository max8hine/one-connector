import { z } from "zod";

export const TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const TTS_RESPONSE_FORMAT = "mulaw";
export const TTS_UPSTREAM_MIME_TYPE = "audio/mulaw";
export const TTS_CONTENT_TYPE = "audio/basic";
export const TTS_STREAM_FORMAT = "audio";
export const TTS_DEFAULT_VOICE = "Kore";
export const TTS_MAX_INPUT_CHARS = 4_096;
export const TTS_HARD_MAX_INPUT_CHARS = 8_192;
export const TTS_MAX_EMOTION_CHARS = 100;
export const TTS_MAX_INSTRUCTIONS_CHARS = 500;
export const TTS_MAX_VOICE_CHARS = 64;

export const GEMINI_TTS_VOICES = [
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
] as const;

export const GeminiTtsVoiceSchema = z.enum(GEMINI_TTS_VOICES);
export type GeminiTtsVoice = z.infer<typeof GeminiTtsVoiceSchema>;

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
 * Hardcoded server parameters (`model`, `response_format`, `stream_format`,
 * `stream`, `speed`) are intentionally omitted so Zod strips and ignores any
 * client-supplied overrides without failing OpenAI SDK requests.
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
    emotion: z
      .string()
      .trim()
      .max(TTS_MAX_EMOTION_CHARS, `emotion must be at most ${TTS_MAX_EMOTION_CHARS} characters`)
      .optional(),
    instructions: z
      .string()
      .trim()
      .max(
        TTS_MAX_INSTRUCTIONS_CHARS,
        `instructions must be at most ${TTS_MAX_INSTRUCTIONS_CHARS} characters`,
      )
      .optional(),
  });
}

export const OpenAISpeechRequestSchema = createOpenAISpeechRequestSchema();
export type OpenAISpeechRequest = z.infer<typeof OpenAISpeechRequestSchema>;
