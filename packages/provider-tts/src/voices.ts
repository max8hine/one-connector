import {
  GEMINI_TTS_VOICES,
  TTS_DEFAULT_VOICE,
  type GeminiTtsVoice,
} from "@one-connector/contracts";

const CANONICAL_VOICE_BY_LOWER = new Map<string, GeminiTtsVoice>(
  GEMINI_TTS_VOICES.map((voice) => [voice.toLowerCase(), voice]),
);

export interface ResolveTtsVoiceOptions {
  readonly defaultVoice?: GeminiTtsVoice;
  readonly voiceAliases?: Readonly<Record<string, GeminiTtsVoice>>;
}

/**
 * Resolves a requested voice name case-insensitively against the 30 prebuilt
 * Gemini TTS voices and optional server-side aliases.
 *
 * Returns `null` when a non-empty voice name is unknown.
 */
export function resolveTtsVoice(
  requestedVoice: string | undefined,
  options?: ResolveTtsVoiceOptions,
): GeminiTtsVoice | null {
  const trimmed = requestedVoice?.trim();
  if (!trimmed) {
    return options?.defaultVoice ?? TTS_DEFAULT_VOICE;
  }

  const lower = trimmed.toLowerCase();
  const canonical = CANONICAL_VOICE_BY_LOWER.get(lower);
  if (canonical) {
    return canonical;
  }

  if (options?.voiceAliases) {
    for (const [alias, target] of Object.entries(options.voiceAliases)) {
      if (alias.trim().toLowerCase() === lower) {
        return target;
      }
    }
  }

  return null;
}

/**
 * Combines optional short `emotion` and longer `instructions` into a single
 * concise Gemini `speech_metadata.style` directive.
 */
export function buildTtsStyle(emotion?: string, instructions?: string): string | undefined {
  const cleanEmotion = emotion?.trim();
  const cleanInstructions = instructions?.trim();

  if (cleanEmotion && cleanInstructions) {
    return `Emotion: ${cleanEmotion}. ${cleanInstructions}`;
  }
  if (cleanEmotion) {
    return `Emotion: ${cleanEmotion}`;
  }
  if (cleanInstructions) {
    return cleanInstructions;
  }
  return undefined;
}
