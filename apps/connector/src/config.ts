import path from "node:path";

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
  readonly localApiKey: string;
  readonly tunnelApiKey?: string;
  readonly cfAccessTeamDomain?: string;
  readonly cfAccessAud?: string;
  readonly sourceMap: Readonly<Record<string, string>>;
  readonly agyBinaryPath?: string;
  readonly agyDefaultModel?: string;
  readonly enableMockProvider: boolean;
}

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  repoRoot = path.resolve(import.meta.dirname, "../../.."),
): ConnectorConfig {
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
    localApiKey: env.LOCAL_API_KEY ?? "",
    tunnelApiKey: env.TUNNEL_API_KEY || undefined,
    cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN || undefined,
    cfAccessAud: env.CF_ACCESS_AUD || undefined,
    sourceMap: parseSourceMap(env.SOURCE_MAP),
    agyBinaryPath: env.AGY_BINARY_PATH || undefined,
    agyDefaultModel: env.AGY_DEFAULT_MODEL || undefined,
    enableMockProvider: env.ENABLE_MOCK_PROVIDER === "true",
  };
}
