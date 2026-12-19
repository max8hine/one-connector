import path from "node:path";
import { type AgyEffort, AgyEffortSchema } from "@one-connector/provider-antigravity";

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

export interface ConnectorConfig {
  readonly tunnelPort: number;
  readonly adminPort: number;
  readonly maxConcurrentJobs: number;
  readonly defaultTurnTimeoutMs: number;
  readonly maxOutputChars: number;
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
  readonly agyBinaryPath?: string;
  readonly agyDefaultModel?: string;
  readonly agyAllowedModels?: readonly string[];
  readonly agyEffort?: AgyEffort;
  readonly agyHome?: string;
  readonly enableMockProvider: boolean;
  readonly security?: SecurityConfig;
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

function parseSourceMap(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("SOURCE_MAP must be a JSON object mapping client IDs to source labels");
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k.trim()] = v.trim();
    }
  }
  return result;
}

function parseSourceModelMap(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim().length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("SOURCE_MODEL_MAP must be a JSON object mapping source IDs to model names");
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.trim().length > 0) {
      result[k.trim()] = v.trim();
    }
  }
  return result;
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

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  repoRoot = path.resolve(import.meta.dirname, "../../.."),
): ConnectorConfig {
  const localApiKey = env.LOCAL_API_KEY ?? "";
  const agyDefaultModel = env.AGY_DEFAULT_MODEL?.trim() || undefined;
  const agyAllowedModels = parseAllowedModels(env.AGY_ALLOWED_MODELS);
  const agyEffort = parseAgyEffort(env.AGY_EFFORT);
  const sourceModelMap = parseSourceModelMap(env.SOURCE_MODEL_MAP);
  const rawAgyHome = env.AGY_HOME?.trim();
  const agyHome = rawAgyHome ? path.resolve(repoRoot, rawAgyHome) : undefined;

  if (agyAllowedModels) {
    if (!agyDefaultModel || !agyAllowedModels.includes(agyDefaultModel)) {
      throw new Error(
        `AGY_DEFAULT_MODEL (${agyDefaultModel ?? "unset"}) must be one of AGY_ALLOWED_MODELS (${agyAllowedModels.join(", ")})`,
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
    maxOutputChars: parseIntEnv(env.MAX_OUTPUT_CHARS, 64_000),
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
    sourceMap: parseSourceMap(env.SOURCE_MAP),
    sourceModelMap,
    agyBinaryPath: env.AGY_BINARY_PATH || undefined,
    agyDefaultModel,
    agyAllowedModels,
    agyEffort,
    agyHome,
    enableMockProvider: env.ENABLE_MOCK_PROVIDER === "true",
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
