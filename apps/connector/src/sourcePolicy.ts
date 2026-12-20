import {
  MAX_USER_PROMPT_CHARS,
  type EffectiveConfigResponse,
  type SourcePolicySummary,
} from "@one-connector/contracts";
import { resolveSourceProfile, type ResolvedProfile } from "@one-connector/provider-core";
import type { ConnectorConfig } from "./config.ts";

const DEFAULT_REQUEST_BODY_BYTES = 16 * 1024;
const MAX_SCALED_REQUEST_BODY_BYTES = 132 * 1024;

export interface SourcePolicy {
  readonly sourceId: string;
  readonly profile: ResolvedProfile;
  readonly agyModel?: string;
  readonly claudeModel?: string;
  readonly maxPromptChars: number;
  readonly userRateLimitMax?: number;
  readonly sourceFallbackRateLimitMax?: number;
}

function lookupSourceOrFeature<T>(
  map: Readonly<Record<string, T>> | undefined,
  sourceId: string,
  sourceFeature?: string | null,
): T | undefined {
  if (!map) return undefined;
  const feature = sourceFeature?.trim();
  if (feature) {
    const featureKey = `${sourceId}:${feature}`;
    if (Object.hasOwn(map, featureKey)) {
      return map[featureKey];
    }
  }
  if (Object.hasOwn(map, sourceId)) {
    return map[sourceId];
  }
  return undefined;
}

export function resolveSourcePinnedModel(
  config: ConnectorConfig,
  sourceId: string,
  driverKind: string,
  sourceFeature?: string | null,
): string | undefined {
  if (driverKind === "antigravity") {
    return lookupSourceOrFeature(config.sourceModelMap, sourceId, sourceFeature);
  }
  if (driverKind === "claude-code") {
    return lookupSourceOrFeature(config.sourceClaudeModelMap, sourceId, sourceFeature);
  }
  return undefined;
}

export function resolveSourceEffectiveModel(
  config: ConnectorConfig,
  sourceId: string,
  driverKind: string,
  sourceFeature?: string | null,
): string | undefined {
  const override = resolveSourcePinnedModel(config, sourceId, driverKind, sourceFeature);
  if (override) return override;
  if (driverKind === "antigravity") return config.agyDefaultModel;
  if (driverKind === "claude-code") return config.claudeDefaultModel;
  return undefined;
}

export function resolveSourceMaxPromptChars(
  config: ConnectorConfig,
  sourceId: string,
  sourceFeature?: string | null,
): number {
  return (
    lookupSourceOrFeature(config.sourceMaxPromptCharsMap, sourceId, sourceFeature) ??
    config.maxUserPromptChars ??
    MAX_USER_PROMPT_CHARS
  );
}

export function resolveMaxRequestBodyBytes(config: ConnectorConfig): number {
  let maxChars = config.maxUserPromptChars ?? MAX_USER_PROMPT_CHARS;
  if (config.sourceMaxPromptCharsMap) {
    for (const value of Object.values(config.sourceMaxPromptCharsMap)) {
      if (value > maxChars) {
        maxChars = value;
      }
    }
  }
  if (maxChars <= MAX_USER_PROMPT_CHARS) {
    return DEFAULT_REQUEST_BODY_BYTES;
  }
  return Math.min(MAX_SCALED_REQUEST_BODY_BYTES, Math.ceil((maxChars * 4 + 4_096) / 1024) * 1024);
}

export function resolveSourceRateLimits(
  config: ConnectorConfig,
  sourceId: string,
): {
  readonly userRateLimitMax?: number;
  readonly sourceFallbackRateLimitMax?: number;
} {
  if (config.sourceRateLimitMap && Object.hasOwn(config.sourceRateLimitMap, sourceId)) {
    return config.sourceRateLimitMap[sourceId]!;
  }
  return {};
}

export function resolveSourcePolicy(
  config: ConnectorConfig,
  sourceId: string,
  sourceFeature?: string | null,
): SourcePolicy {
  const profile = resolveSourceProfile(
    config.profilesDir,
    sourceId,
    config.sourceProfileMap,
    sourceFeature,
  );
  const rateLimits = resolveSourceRateLimits(config, sourceId);

  return {
    sourceId,
    profile,
    agyModel: resolveSourcePinnedModel(config, sourceId, "antigravity", sourceFeature),
    claudeModel: resolveSourcePinnedModel(config, sourceId, "claude-code", sourceFeature),
    maxPromptChars: resolveSourceMaxPromptChars(config, sourceId, sourceFeature),
    userRateLimitMax: rateLimits.userRateLimitMax,
    sourceFallbackRateLimitMax: rateLimits.sourceFallbackRateLimitMax,
  };
}

function splitPolicyKey(entryKey: string): {
  readonly baseSourceId: string;
  readonly feature?: string;
} {
  const colonIdx = entryKey.indexOf(":");
  if (colonIdx > 0) {
    return {
      baseSourceId: entryKey.slice(0, colonIdx),
      feature: entryKey.slice(colonIdx + 1) || undefined,
    };
  }
  return { baseSourceId: entryKey };
}

export function buildEffectiveConfigSummary(config: ConnectorConfig): EffectiveConfigResponse {
  const security = config.security;
  const userRateLimitMax = security?.userRateLimitMax ?? 20;
  const sourceFallbackRateLimitMax = security?.sourceFallbackRateLimitMax ?? 60;

  const sourceIds = new Set<string>([
    ...Object.values(config.sourceMap),
    ...Object.keys(config.sourceModelMap ?? {}),
    ...Object.keys(config.sourceClaudeModelMap ?? {}),
    ...Object.keys(config.sourceProfileMap ?? {}),
    ...Object.keys(config.sourceRateLimitMap ?? {}),
    ...Object.keys(config.sourceMaxPromptCharsMap ?? {}),
  ]);

  const sources: SourcePolicySummary[] = [...sourceIds]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
    .map((entryKey) => {
      const { baseSourceId, feature } = splitPolicyKey(entryKey);
      const rateLimits = resolveSourceRateLimits(config, baseSourceId);
      const profileName =
        lookupSourceOrFeature(config.sourceProfileMap, baseSourceId, feature) ?? "global";
      return {
        sourceId: entryKey,
        profile: profileName,
        agyModel: resolveSourceEffectiveModel(config, baseSourceId, "antigravity", feature) ?? null,
        claudeModel:
          resolveSourceEffectiveModel(config, baseSourceId, "claude-code", feature) ?? null,
        maxPromptChars: resolveSourceMaxPromptChars(config, baseSourceId, feature),
        userRateLimitMax: rateLimits.userRateLimitMax ?? userRateLimitMax,
        sourceFallbackRateLimitMax:
          rateLimits.sourceFallbackRateLimitMax ?? sourceFallbackRateLimitMax,
      };
    });

  return {
    tunnelPort: config.tunnelPort,
    adminPort: config.adminPort,
    maxConcurrentJobs: config.maxConcurrentJobs,
    defaultTurnTimeoutMs: config.defaultTurnTimeoutMs,
    maxOutputChars: config.maxOutputChars,
    maxUserPromptChars: config.maxUserPromptChars ?? MAX_USER_PROMPT_CHARS,
    logRetentionDays: config.logRetentionDays,
    sessionTtlDays: config.sessionTtlDays,
    maxSessionsPerUser: config.maxSessionsPerUser,
    enableMockProvider: config.enableMockProvider,
    enableClaudeProvider: Boolean(config.enableClaudeProvider),
    auth: {
      localApiKeySet: config.localApiKey.length > 0,
      tunnelApiKeySet: Boolean(config.tunnelApiKey && config.tunnelApiKey.length > 0),
      cfAccessConfigured: Boolean(config.cfAccessTeamDomain && config.cfAccessAud),
      cfAccessTeamDomain: config.cfAccessTeamDomain ?? null,
    },
    antigravity: {
      defaultModel: config.agyDefaultModel ?? null,
      allowedModels: config.agyAllowedModels ? [...config.agyAllowedModels] : null,
      effort: config.agyEffort ?? null,
      isolatedHome: Boolean(config.agyHome),
    },
    claude: {
      enabled: Boolean(config.enableClaudeProvider),
      defaultModel: config.claudeDefaultModel ?? null,
      allowedModels: config.claudeAllowedModels ? [...config.claudeAllowedModels] : null,
      isolatedHome: Boolean(config.claudeHome),
    },
    rateLimits: {
      userRateLimitMax,
      userRateLimitWindowMs: security?.userRateLimitWindowMs ?? 3_600_000,
      sourceFallbackRateLimitMax,
      globalRateLimitMax: security?.globalRateLimitMax ?? 60,
      globalRateLimitWindowMs: security?.globalRateLimitWindowMs ?? 300_000,
      unsafePromptTripThreshold: security?.unsafePromptTripThreshold ?? 1,
      authFailTripThreshold: security?.authFailTripThreshold ?? 5,
      sessionHijackTripThreshold: security?.sessionHijackTripThreshold ?? 3,
      providerErrorTripThreshold: security?.providerErrorTripThreshold ?? 5,
      outputLimitTripThreshold: security?.outputLimitTripThreshold ?? 2,
    },
    sources,
    alertsConfigured: Boolean(config.alerts?.webhookUrl),
  };
}
