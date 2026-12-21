import path from "node:path";
import {
  HARD_MAX_USER_PROMPT_CHARS,
  MAX_USER_PROMPT_CHARS,
  TTS_DEFAULT_MODEL,
  TTS_DEFAULT_OLLAMA_BASE_URL,
  TTS_DEFAULT_VOICE,
  TTS_HARD_MAX_INPUT_CHARS,
  TTS_MAX_INPUT_CHARS,
  TTS_VOICES,
  TtsVoiceSchema,
  type AlertChannelFormat,
  type TtsVoice,
} from "@one-connector/contracts";
import { type AgyEffort, AgyEffortSchema } from "@one-connector/provider-antigravity";

export interface SourceRateLimitOverride {
  readonly userRateLimitMax?: number;
  readonly sourceFallbackRateLimitMax?: number;
}

export interface AlertConfig {
  readonly webhookUrl: string;
  readonly format: AlertChannelFormat;
  readonly cooldownMs: number;
  readonly authFailAlertThreshold: number;
  readonly telegramChatId?: string;
}

export interface SecurityConfig {
  readonly actorHashSecret: string;
  readonly userRateLimitMax: number;
  readonly userRateLimitWindowMs: number;
  readonly sourceFallbackRateLimitMax: number;
  readonly globalRateLimitMax: number;
  readonly globalRateLimitWindowMs: number;
  readonly anomalyWindowMs: number;
  readonly unsafePromptTripThreshold: number;
  readonly authFailTripThreshold: number;
  readonly sessionHijackTripThreshold: number;
  readonly rateLimitActorFloodThreshold: number;
  readonly rateLimitDistinctActorsTripThreshold: number;
  readonly providerErrorTripThreshold: number;
  readonly outputLimitTripThreshold: number;
}

export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 85_000;
export const DEFAULT_TTS_MAX_CONCURRENT_JOBS = 4;
export const DEFAULT_TTS_TIMEOUT_MS = 30_000;

export interface ConnectorConfig {
  readonly tunnelPort: number;
  readonly adminPort: number;
  readonly maxConcurrentJobs: number;
  readonly defaultTurnTimeoutMs: number;
  readonly imageGenTimeoutMs?: number;
  readonly maxOutputChars: number;
  readonly maxUserPromptChars: number;
  readonly dbPath: string;
  readonly profilesDir: string;
  readonly webDistDir: string;
  readonly logRetentionDays: number;
  readonly sessionTtlDays: number;
  readonly maxSessionsPerUser: number;
  readonly localApiKey: string;
  readonly tunnelApiKey?: string;
  readonly cfAccessTeamDomain?: string;
  readonly cfAccessAud?: string;
  readonly sourceMap: Readonly<Record<string, string>>;
  readonly sourceModelMap?: Readonly<Record<string, string>>;
  readonly sourceClaudeModelMap?: Readonly<Record<string, string>>;
  readonly sourceProfileMap?: Readonly<Record<string, string>>;
  readonly sourceRateLimitMap?: Readonly<Record<string, SourceRateLimitOverride>>;
  readonly sourceMaxPromptCharsMap?: Readonly<Record<string, number>>;
  readonly agyBinaryPath?: string;
  readonly agyDefaultModel?: string;
  readonly agyImageModel?: string;
  readonly agyAllowedModels?: readonly string[];
  readonly agyEffort?: AgyEffort;
  readonly agyHome?: string;
  readonly enableClaudeProvider?: boolean;
  readonly claudeBinaryPath?: string;
  readonly claudeDefaultModel?: string;
  readonly claudeAllowedModels?: readonly string[];
  readonly claudeHome?: string;
  readonly enableTtsProvider?: boolean;
  readonly ollamaBaseUrl?: string;
  readonly ollamaTtsModel?: string;
  readonly ttsDefaultVoice?: TtsVoice;
  readonly ttsVoiceAliasMap?: Readonly<Record<string, TtsVoice>>;
  readonly ttsMaxConcurrentJobs?: number;
  readonly ttsTimeoutMs?: number;
  readonly ttsMaxInputChars?: number;
  readonly enableMockProvider: boolean;
  readonly security?: SecurityConfig;
  readonly alerts?: AlertConfig;
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim().length === 0) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBoundedIntEnv(
  value: string | undefined,
  fallback: number,
  envName: string,
  min: number,
  max: number,
): number {
  if (value === undefined || value.trim().length === 0) return fallback;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${envName} (${trimmed}): must be an integer between ${min} and ${max}`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${envName} (${trimmed}): must be between ${min} and ${max}`);
  }
  return parsed;
}

function parseSourceMaxPromptCharsMap(raw: string | undefined): Record<string, number> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      "SOURCE_MAX_PROMPT_CHARS_MAP must be a JSON object mapping source/feature keys to positive integers",
    );
  }
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const trimmedKey = key.trim();
    if (
      !trimmedKey ||
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > HARD_MAX_USER_PROMPT_CHARS
    ) {
      throw new Error(
        `Invalid SOURCE_MAX_PROMPT_CHARS_MAP[${key}]: expected integer between 1 and ${HARD_MAX_USER_PROMPT_CHARS}`,
      );
    }
    result[trimmedKey] = value;
  }
  return result;
}

function parseStringMap(raw: string | undefined, envName: string): Record<string, string> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${envName} must be a JSON object mapping keys to non-empty strings`);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k.trim()] = v.trim();
    }
  }
  return result;
}

function parseSourceRateLimitMap(raw: string | undefined): Record<string, SourceRateLimitOverride> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("SOURCE_RATE_LIMIT_MAP must be a JSON object mapping source IDs to limits");
  }
  const result: Record<string, SourceRateLimitOverride> = {};
  for (const [sourceId, value] of Object.entries(parsed)) {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      result[sourceId.trim()] = { userRateLimitMax: value };
      continue;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      const userMax =
        typeof rec.userRateLimitMax === "number" &&
        Number.isInteger(rec.userRateLimitMax) &&
        rec.userRateLimitMax > 0
          ? rec.userRateLimitMax
          : undefined;
      const fallbackMax =
        typeof rec.sourceFallbackRateLimitMax === "number" &&
        Number.isInteger(rec.sourceFallbackRateLimitMax) &&
        rec.sourceFallbackRateLimitMax > 0
          ? rec.sourceFallbackRateLimitMax
          : undefined;
      if (userMax !== undefined || fallbackMax !== undefined) {
        result[sourceId.trim()] = {
          ...(userMax !== undefined ? { userRateLimitMax: userMax } : {}),
          ...(fallbackMax !== undefined ? { sourceFallbackRateLimitMax: fallbackMax } : {}),
        };
      }
      continue;
    }
    throw new Error(
      `Invalid SOURCE_RATE_LIMIT_MAP[${sourceId}]: expected positive integer or { userRateLimitMax?, sourceFallbackRateLimitMax? }`,
    );
  }
  return result;
}

function detectAlertFormat(
  webhookUrl: string,
  explicitFormat: string | undefined,
): AlertChannelFormat {
  const normalized = explicitFormat?.trim().toLowerCase();
  if (
    normalized === "generic" ||
    normalized === "discord" ||
    normalized === "slack" ||
    normalized === "telegram"
  ) {
    return normalized;
  }
  const lower = webhookUrl.toLowerCase();
  if (lower.includes("discord.com/api/webhooks") || lower.includes("discordapp.com/api/webhooks")) {
    return "discord";
  }
  if (lower.includes("hooks.slack.com/")) {
    return "slack";
  }
  if (lower.includes("api.telegram.org/")) {
    return "telegram";
  }
  return "generic";
}

function parseAlertConfig(
  env: Readonly<Record<string, string | undefined>>,
): AlertConfig | undefined {
  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim();
  if (!webhookUrl) return undefined;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(webhookUrl);
  } catch {
    throw new Error(`Invalid ALERT_WEBHOOK_URL: must be a valid http(s) URL`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error(
      `Invalid ALERT_WEBHOOK_URL protocol (${parsedUrl.protocol}): must be http or https`,
    );
  }

  return {
    webhookUrl,
    format: detectAlertFormat(webhookUrl, env.ALERT_WEBHOOK_FORMAT),
    cooldownMs: parseIntEnv(env.ALERT_COOLDOWN_MS, 60_000),
    authFailAlertThreshold: parseIntEnv(env.ALERT_AUTH_FAIL_THRESHOLD, 3),
    telegramChatId: env.ALERT_TELEGRAM_CHAT_ID?.trim() || undefined,
  };
}

function parseAllowedModels(raw: string | undefined): readonly string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const list = raw
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

const EFFORT_SUFFIXED_MODEL_RE = /-(?:none|low|medium|high|xhigh|max)$/;

function parseAgyEffort(raw: string | undefined): AgyEffort | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = AgyEffortSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error(
      `Invalid AGY_EFFORT (${trimmed}). Expected one of: none, low, medium, high, xhigh, max`,
    );
  }
  return parsed.data;
}

function parseOllamaBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return TTS_DEFAULT_OLLAMA_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid OLLAMA_BASE_URL (${trimmed}): must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid OLLAMA_BASE_URL protocol (${parsed.protocol}): must be http or https`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

function parseTtsDefaultVoice(raw: string | undefined): TtsVoice {
  const trimmed = raw?.trim();
  if (!trimmed) return TTS_DEFAULT_VOICE;
  const parsed = TtsVoiceSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new Error(
      `Invalid TTS_DEFAULT_VOICE (${trimmed}): must be one of ${TTS_VOICES.join(", ")}`,
    );
  }
  return parsed.data;
}

function parseTtsVoiceAliasMap(raw: string | undefined): Record<string, TtsVoice> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `TTS_VOICE_ALIAS_MAP must be a JSON object mapping alias names to valid TTS voices (${TTS_VOICES.join(", ")})`,
    );
  }
  const result: Record<string, TtsVoice> = {};
  for (const [alias, target] of Object.entries(parsed)) {
    const cleanAlias = alias.trim();
    const parsedTarget = TtsVoiceSchema.safeParse(target);
    if (!cleanAlias || !parsedTarget.success) {
      throw new Error(
        `Invalid TTS_VOICE_ALIAS_MAP[${alias}]: target must be one of ${TTS_VOICES.join(", ")}`,
      );
    }
    result[cleanAlias] = parsedTarget.data;
  }
  return result;
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  repoRoot = path.resolve(import.meta.dirname, "../../.."),
): ConnectorConfig {
  const localApiKey = env.LOCAL_API_KEY ?? "";
  const agyDefaultModel = env.AGY_DEFAULT_MODEL?.trim() || undefined;
  const agyImageModel = env.AGY_IMAGE_MODEL?.trim() || undefined;
  const agyAllowedModels = parseAllowedModels(env.AGY_ALLOWED_MODELS);
  const agyEffort = parseAgyEffort(env.AGY_EFFORT);
  const sourceModelMap = parseStringMap(env.SOURCE_MODEL_MAP, "SOURCE_MODEL_MAP");
  const sourceClaudeModelMap = parseStringMap(
    env.SOURCE_CLAUDE_MODEL_MAP,
    "SOURCE_CLAUDE_MODEL_MAP",
  );
  const sourceProfileMap = parseStringMap(env.SOURCE_PROFILE_MAP, "SOURCE_PROFILE_MAP");
  const sourceRateLimitMap = parseSourceRateLimitMap(env.SOURCE_RATE_LIMIT_MAP);
  const sourceMaxPromptCharsMap = parseSourceMaxPromptCharsMap(env.SOURCE_MAX_PROMPT_CHARS_MAP);
  const maxUserPromptChars = parseBoundedIntEnv(
    env.MAX_USER_PROMPT_CHARS,
    MAX_USER_PROMPT_CHARS,
    "MAX_USER_PROMPT_CHARS",
    1,
    HARD_MAX_USER_PROMPT_CHARS,
  );
  const rawAgyHome = env.AGY_HOME?.trim();
  const agyHome = rawAgyHome ? path.resolve(repoRoot, rawAgyHome) : undefined;
  const enableClaudeProvider = env.ENABLE_CLAUDE_PROVIDER === "true";
  const claudeDefaultModel = env.CLAUDE_DEFAULT_MODEL?.trim() || undefined;
  const claudeAllowedModels = parseAllowedModels(env.CLAUDE_ALLOWED_MODELS);
  const rawClaudeHome = env.CLAUDE_HOME?.trim();
  const claudeHome = rawClaudeHome ? path.resolve(repoRoot, rawClaudeHome) : undefined;
  const enableTtsProvider = env.ENABLE_TTS_PROVIDER?.trim().toLowerCase() === "true";
  const ollamaBaseUrl = parseOllamaBaseUrl(env.OLLAMA_BASE_URL);
  const ollamaTtsModel = env.OLLAMA_TTS_MODEL?.trim() || TTS_DEFAULT_MODEL;
  const ttsDefaultVoice = parseTtsDefaultVoice(env.TTS_DEFAULT_VOICE);
  const ttsVoiceAliasMap = parseTtsVoiceAliasMap(env.TTS_VOICE_ALIAS_MAP);
  const ttsMaxConcurrentJobs = parseIntEnv(
    env.TTS_MAX_CONCURRENT_JOBS,
    DEFAULT_TTS_MAX_CONCURRENT_JOBS,
  );
  const ttsTimeoutMs = parseIntEnv(env.TTS_TIMEOUT_MS, DEFAULT_TTS_TIMEOUT_MS);
  const ttsMaxInputChars = parseBoundedIntEnv(
    env.TTS_MAX_INPUT_CHARS,
    TTS_MAX_INPUT_CHARS,
    "TTS_MAX_INPUT_CHARS",
    1,
    TTS_HARD_MAX_INPUT_CHARS,
  );

  if (claudeAllowedModels && enableClaudeProvider) {
    if (!claudeDefaultModel || !claudeAllowedModels.includes(claudeDefaultModel)) {
      throw new Error(
        `CLAUDE_DEFAULT_MODEL (${claudeDefaultModel ?? "unset"}) must be one of CLAUDE_ALLOWED_MODELS (${claudeAllowedModels.join(", ")})`,
      );
    }
    for (const [sourceId, model] of Object.entries(sourceClaudeModelMap)) {
      if (!claudeAllowedModels.includes(model)) {
        throw new Error(
          `SOURCE_CLAUDE_MODEL_MAP[${sourceId}] (${model}) must be one of CLAUDE_ALLOWED_MODELS (${claudeAllowedModels.join(", ")})`,
        );
      }
    }
  }

  if (agyAllowedModels) {
    if (!agyDefaultModel || !agyAllowedModels.includes(agyDefaultModel)) {
      throw new Error(
        `AGY_DEFAULT_MODEL (${agyDefaultModel ?? "unset"}) must be one of AGY_ALLOWED_MODELS (${agyAllowedModels.join(", ")})`,
      );
    }
    if (agyImageModel && !agyAllowedModels.includes(agyImageModel)) {
      throw new Error(
        `AGY_IMAGE_MODEL (${agyImageModel}) must be one of AGY_ALLOWED_MODELS (${agyAllowedModels.join(", ")})`,
      );
    }
    for (const [sourceId, model] of Object.entries(sourceModelMap)) {
      if (!agyAllowedModels.includes(model)) {
        throw new Error(
          `SOURCE_MODEL_MAP[${sourceId}] (${model}) must be one of AGY_ALLOWED_MODELS (${agyAllowedModels.join(", ")})`,
        );
      }
    }
  }

  if (agyEffort && agyDefaultModel && EFFORT_SUFFIXED_MODEL_RE.test(agyDefaultModel)) {
    throw new Error(
      `AGY_EFFORT (${agyEffort}) conflicts with effort-suffixed AGY_DEFAULT_MODEL (${agyDefaultModel}); omit AGY_EFFORT or use an unsuffixed base model`,
    );
  }

  if (agyEffort && agyImageModel && EFFORT_SUFFIXED_MODEL_RE.test(agyImageModel)) {
    throw new Error(
      `AGY_EFFORT (${agyEffort}) conflicts with effort-suffixed AGY_IMAGE_MODEL (${agyImageModel}); omit AGY_EFFORT or use an unsuffixed base model`,
    );
  }

  if (agyEffort) {
    for (const [sourceId, model] of Object.entries(sourceModelMap)) {
      if (EFFORT_SUFFIXED_MODEL_RE.test(model)) {
        throw new Error(
          `AGY_EFFORT (${agyEffort}) conflicts with effort-suffixed SOURCE_MODEL_MAP[${sourceId}] (${model}); omit AGY_EFFORT or use an unsuffixed base model`,
        );
      }
    }
  }

  return {
    tunnelPort: parseIntEnv(env.TUNNEL_PORT, 4310),
    adminPort: parseIntEnv(env.ADMIN_PORT, 4311),
    maxConcurrentJobs: parseIntEnv(env.MAX_CONCURRENT_JOBS, 2),
    defaultTurnTimeoutMs: parseIntEnv(env.DEFAULT_TURN_TIMEOUT_MS, 60_000),
    imageGenTimeoutMs: parseIntEnv(env.IMAGE_GEN_TIMEOUT_MS, DEFAULT_IMAGE_GEN_TIMEOUT_MS),
    maxOutputChars: parseIntEnv(env.MAX_OUTPUT_CHARS, 64_000),
    maxUserPromptChars,
    dbPath: path.resolve(repoRoot, env.DB_PATH ?? "./data/connector.db"),
    profilesDir: path.resolve(repoRoot, env.PROFILES_DIR ?? "./profiles"),
    webDistDir: path.resolve(repoRoot, "./apps/web/dist"),
    logRetentionDays: parseIntEnv(env.LOG_RETENTION_DAYS, 30),
    sessionTtlDays: parseIntEnv(env.SESSION_TTL_DAYS, 7),
    maxSessionsPerUser: parseNonNegativeIntEnv(env.MAX_SESSIONS_PER_USER, 0),
    localApiKey,
    tunnelApiKey: env.TUNNEL_API_KEY || undefined,
    cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN || undefined,
    cfAccessAud: env.CF_ACCESS_AUD || undefined,
    sourceMap: parseStringMap(env.SOURCE_MAP, "SOURCE_MAP"),
    sourceModelMap,
    sourceClaudeModelMap,
    sourceProfileMap,
    sourceRateLimitMap,
    sourceMaxPromptCharsMap,
    agyBinaryPath: env.AGY_BINARY_PATH || undefined,
    agyDefaultModel,
    agyImageModel,
    agyAllowedModels,
    agyEffort,
    agyHome,
    enableClaudeProvider,
    claudeBinaryPath: env.CLAUDE_BINARY_PATH || undefined,
    claudeDefaultModel,
    claudeAllowedModels,
    claudeHome,
    enableTtsProvider,
    ollamaBaseUrl,
    ollamaTtsModel,
    ttsDefaultVoice,
    ttsVoiceAliasMap,
    ttsMaxConcurrentJobs,
    ttsTimeoutMs,
    ttsMaxInputChars,
    enableMockProvider: env.ENABLE_MOCK_PROVIDER === "true",
    alerts: parseAlertConfig(env),
    security: {
      actorHashSecret: env.ACTOR_HASH_SECRET?.trim() || localApiKey || "one-connector-actor-salt",
      userRateLimitMax: parseIntEnv(env.USER_RATE_LIMIT_MAX, 20),
      userRateLimitWindowMs: parseIntEnv(env.USER_RATE_LIMIT_WINDOW_MS, 3_600_000),
      sourceFallbackRateLimitMax: parseIntEnv(env.SOURCE_FALLBACK_RATE_LIMIT_MAX, 60),
      globalRateLimitMax: parseIntEnv(env.GLOBAL_RATE_LIMIT_MAX, 60),
      globalRateLimitWindowMs: parseIntEnv(env.GLOBAL_RATE_LIMIT_WINDOW_MS, 300_000),
      anomalyWindowMs: parseIntEnv(env.ANOMALY_WINDOW_MS, 300_000),
      unsafePromptTripThreshold: parseIntEnv(env.UNSAFE_PROMPT_TRIP_THRESHOLD, 1),
      authFailTripThreshold: parseIntEnv(env.AUTH_FAIL_TRIP_THRESHOLD, 5),
      sessionHijackTripThreshold: parseIntEnv(env.SESSION_HIJACK_TRIP_THRESHOLD, 3),
      rateLimitActorFloodThreshold: parseIntEnv(env.RATE_LIMIT_ACTOR_FLOOD_THRESHOLD, 10),
      rateLimitDistinctActorsTripThreshold: parseIntEnv(
        env.RATE_LIMIT_DISTINCT_ACTORS_TRIP_THRESHOLD,
        3,
      ),
      providerErrorTripThreshold: parseIntEnv(env.PROVIDER_ERROR_TRIP_THRESHOLD, 5),
      outputLimitTripThreshold: parseIntEnv(env.OUTPUT_LIMIT_TRIP_THRESHOLD, 2),
    },
  };
}
