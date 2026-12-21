import { TTS_DEFAULT_VOICE, TTS_VOICES, type TtsVoice } from "@one-connector/contracts";

const CANONICAL_VOICE_BY_LOWER = new Map<string, TtsVoice>(
  TTS_VOICES.map((voice) => [voice.toLowerCase(), voice]),
);

export interface ResolveTtsVoiceOptions {
  readonly defaultVoice?: TtsVoice;
  readonly voiceAliases?: Readonly<Record<string, TtsVoice>>;
}

/**
 * Resolves a requested voice name case-insensitively against the supported
 * Ollama Phonon TTS voices and optional server-side aliases.
 *
 * Returns `null` when a non-empty voice name is unknown.
 */
export function resolveTtsVoice(
  requestedVoice: string | undefined,
  options?: ResolveTtsVoiceOptions,
): TtsVoice | null {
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
