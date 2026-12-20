import type { EffectiveConfigResponse, SourcePolicySummary } from "@one-connector/contracts";
import { resolveSourceProfile, type ResolvedProfile } from "@one-connector/provider-core";
import type { ConnectorConfig } from "./config.ts";

export interface SourcePolicy {
  readonly sourceId: string;
  readonly profile: ResolvedProfile;
  readonly agyModel?: string;
  readonly claudeModel?: string;
  readonly userRateLimitMax?: number;
  readonly sourceFallbackRateLimitMax?: number;
}

export function resolveSourcePinnedModel(
  config: ConnectorConfig,
  sourceId: string,
  driverKind: string,
): string | undefined {
  if (driverKind === "antigravity") {
    if (config.sourceModelMap && Object.hasOwn(config.sourceModelMap, sourceId)) {
      return config.sourceModelMap[sourceId];
    }
    return undefined;
  }
  if (driverKind === "claude-code") {
    if (config.sourceClaudeModelMap && Object.hasOwn(config.sourceClaudeModelMap, sourceId)) {
      return config.sourceClaudeModelMap[sourceId];
    }
    return undefined;
  }
  return undefined;
}

export function resolveSourceEffectiveModel(
  config: ConnectorConfig,
  sourceId: string,
  driverKind: string,
): string | undefined {
  const override = resolveSourcePinnedModel(config, sourceId, driverKind);
  if (override) return override;
  if (driverKind === "antigravity") return config.agyDefaultModel;
  if (driverKind === "claude-code") return config.claudeDefaultModel;
  return undefined;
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

export function resolveSourcePolicy(config: ConnectorConfig, sourceId: string): SourcePolicy {
  const profile = resolveSourceProfile(config.profilesDir, sourceId, config.sourceProfileMap);
  const rateLimits = resolveSourceRateLimits(config, sourceId);

  return {
    sourceId,
    profile,
    agyModel: resolveSourcePinnedModel(config, sourceId, "antigravity"),
    claudeModel: resolveSourcePinnedModel(config, sourceId, "claude-code"),
    userRateLimitMax: rateLimits.userRateLimitMax,
    sourceFallbackRateLimitMax: rateLimits.sourceFallbackRateLimitMax,
  };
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
  ]);

  const sources: SourcePolicySummary[] = [...sourceIds]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
    .map((sourceId) => {
      const rateLimits = resolveSourceRateLimits(config, sourceId);
      const profileName =
        config.sourceProfileMap && Object.hasOwn(config.sourceProfileMap, sourceId)
          ? config.sourceProfileMap[sourceId]!
          : "global";
      return {
        sourceId,
        profile: profileName,
        agyModel: resolveSourceEffectiveModel(config, sourceId, "antigravity") ?? null,
        claudeModel: resolveSourceEffectiveModel(config, sourceId, "claude-code") ?? null,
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
