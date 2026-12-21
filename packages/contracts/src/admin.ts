import { z } from "zod";
import { ProviderInstanceIdSchema } from "./identifiers.ts";
import { ProviderStatusSnapshotSchema } from "./provider.ts";
import { TtsSessionMetaSchema } from "./tts.ts";

export const SourceTypeSchema = z.enum(["tunnel", "local"]);
export type SourceType = z.infer<typeof SourceTypeSchema>;

export const RequestStatusSchema = z.enum(["success", "error", "busy", "aborted", "blocked"]);
export type RequestStatus = z.infer<typeof RequestStatusSchema>;

export const LiveJobStateSchema = z.enum([
  "starting",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);
export type LiveJobState = z.infer<typeof LiveJobStateSchema>;

export const LiveJobSnapshotSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceType: SourceTypeSchema,
  sourceFeature: z.string().nullable(),
  providerInstanceId: ProviderInstanceIdSchema,
  sessionId: z.string().nullable(),
  state: LiveJobStateSchema,
  startedAt: z.string().datetime(),
  pid: z.number().int().positive().nullable(),
});

export type LiveJobSnapshot = z.infer<typeof LiveJobSnapshotSchema>;

export const RequestLogRowSchema = z.object({
  id: z.string(),
  source_id: z.string(),
  source_type: SourceTypeSchema,
  source_feature: z.string().nullable(),
  actor_key: z.string().nullable(),
  provider_instance_id: z.string(),
  session_id: z.string().nullable(),
  provider_conversation_id: z.string().nullable(),
  status: RequestStatusSchema,
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  prompt_preview: z.string().nullable(),
  full_prompt: z.string().nullable().optional(),
  error_message: z.string().nullable(),
  stderr_tail: z.string().nullable(),
  created_at: z.string(),
});

export type RequestLogRow = z.infer<typeof RequestLogRowSchema>;

export const SourceSummarySchema = z.object({
  sourceId: z.string(),
  sourceType: SourceTypeSchema,
  totalRequests: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  busyCount: z.number().int().nonnegative(),
  abortedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  medianLatencyMs: z.number().nonnegative().nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});

export type SourceSummary = z.infer<typeof SourceSummarySchema>;

export const SummaryMetricsResponseSchema = z.object({
  window: z.enum(["24h", "7d"]),
  totalRequests: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  busyCount: z.number().int().nonnegative(),
  abortedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  medianLatencyMs: z.number().nonnegative().nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  bySource: z.array(SourceSummarySchema),
});

export type SummaryMetricsResponse = z.infer<typeof SummaryMetricsResponseSchema>;

export const SessionSummarySchema = z.object({
  session_id: z.string(),
  source_id: z.string(),
  source_type: SourceTypeSchema.nullable(),
  provider_instance_id: z.string(),
  provider_conversation_id: z.string().nullable(),
  title: z.string().nullable(),
  request_count: z.number().int().nonnegative(),
  success_count: z.number().int().nonnegative(),
  error_count: z.number().int().nonnegative(),
  total_input_tokens: z.number().int().nonnegative(),
  total_output_tokens: z.number().int().nonnegative(),
  last_status: RequestStatusSchema.nullable(),
  last_prompt_preview: z.string().nullable(),
  tts_meta: TtsSessionMetaSchema.nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const AdminStatusResponseSchema = z.object({
  uptimeSeconds: z.number().nonnegative(),
  activeJobs: z.number().int().nonnegative(),
  maxConcurrentJobs: z.number().int().positive(),
  providers: z.array(ProviderStatusSnapshotSchema),
});

export type AdminStatusResponse = z.infer<typeof AdminStatusResponseSchema>;

export const SecurityCutoffStatusSchema = z.enum(["open", "cutoff"]);
export type SecurityCutoffStatus = z.infer<typeof SecurityCutoffStatusSchema>;

export const SecurityEventKindSchema = z.enum([
  "rate_limited",
  "auth_failure",
  "session_hijack",
  "unsafe_prompt",
  "provider_error",
  "output_limit_exceeded",
  "cutoff_tripped",
  "cutoff_resumed",
]);
export type SecurityEventKind = z.infer<typeof SecurityEventKindSchema>;

export const SecurityStateSchema = z.object({
  status: SecurityCutoffStatusSchema,
  trippedAt: z.string().nullable(),
  trippedReason: z.string().nullable(),
  trippedBy: z.enum(["auto", "manual"]).nullable(),
  trippedSourceId: z.string().nullable(),
  trippedActorKey: z.string().nullable(),
  trippedRequestId: z.string().nullable(),
  updatedAt: z.string(),
});

export type SecurityState = z.infer<typeof SecurityStateSchema>;

export const SecurityEventRowSchema = z.object({
  id: z.string(),
  kind: SecurityEventKindSchema,
  severity: z.enum(["info", "warn", "critical"]),
  source_id: z.string().nullable(),
  actor_key: z.string().nullable(),
  request_id: z.string().nullable(),
  reason: z.string(),
  detail: z.string().nullable(),
  created_at: z.string(),
});

export type SecurityEventRow = z.infer<typeof SecurityEventRowSchema>;

export const AdminSecurityResponseSchema = z.object({
  state: SecurityStateSchema,
  events: z.array(SecurityEventRowSchema),
});

export type AdminSecurityResponse = z.infer<typeof AdminSecurityResponseSchema>;

export const AdminEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("job.updated"),
    job: LiveJobSnapshotSchema,
  }),
  z.object({
    type: z.literal("job.removed"),
    jobId: z.string(),
  }),
  z.object({
    type: z.literal("log.created"),
    log: RequestLogRowSchema,
  }),
  z.object({
    type: z.literal("security.updated"),
    state: SecurityStateSchema,
    event: SecurityEventRowSchema.optional(),
  }),
]);

export type AdminEvent = z.infer<typeof AdminEventSchema>;

export const TimeSeriesBucketSchema = z.object({
  bucket: z.string(),
  totalRequests: z.number().int().nonnegative(),
  successCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  busyCount: z.number().int().nonnegative(),
  abortedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  medianLatencyMs: z.number().nonnegative().nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
});

export type TimeSeriesBucket = z.infer<typeof TimeSeriesBucketSchema>;

export const TimeSeriesResponseSchema = z.object({
  window: z.enum(["24h", "7d"]),
  granularity: z.enum(["hour", "day"]),
  buckets: z.array(TimeSeriesBucketSchema),
});

export type TimeSeriesResponse = z.infer<typeof TimeSeriesResponseSchema>;

export const SourcePolicySummarySchema = z.object({
  sourceId: z.string(),
  profile: z.string(),
  agyModel: z.string().nullable(),
  claudeModel: z.string().nullable(),
  maxPromptChars: z.number().int().positive(),
  userRateLimitMax: z.number().int().positive(),
  sourceFallbackRateLimitMax: z.number().int().positive(),
});

export type SourcePolicySummary = z.infer<typeof SourcePolicySummarySchema>;

export const EffectiveConfigResponseSchema = z.object({
  tunnelPort: z.number().int().positive(),
  adminPort: z.number().int().positive(),
  maxConcurrentJobs: z.number().int().positive(),
  defaultTurnTimeoutMs: z.number().int().positive(),
  maxOutputChars: z.number().int().positive(),
  maxUserPromptChars: z.number().int().positive(),
  logRetentionDays: z.number().int().positive(),
  sessionTtlDays: z.number().int().positive(),
  maxSessionsPerUser: z.number().int().nonnegative(),
  enableMockProvider: z.boolean(),
  enableClaudeProvider: z.boolean(),
  auth: z.object({
    localApiKeySet: z.boolean(),
    tunnelApiKeySet: z.boolean(),
    cfAccessConfigured: z.boolean(),
    cfAccessTeamDomain: z.string().nullable(),
  }),
  antigravity: z.object({
    defaultModel: z.string().nullable(),
    allowedModels: z.array(z.string()).nullable(),
    effort: z.string().nullable(),
    isolatedHome: z.boolean(),
  }),
  claude: z.object({
    enabled: z.boolean(),
    defaultModel: z.string().nullable(),
    allowedModels: z.array(z.string()).nullable(),
    isolatedHome: z.boolean(),
  }),
  rateLimits: z.object({
    userRateLimitMax: z.number().int().positive(),
    userRateLimitWindowMs: z.number().int().positive(),
    sourceFallbackRateLimitMax: z.number().int().positive(),
    globalRateLimitMax: z.number().int().positive(),
    globalRateLimitWindowMs: z.number().int().positive(),
    unsafePromptTripThreshold: z.number().int().positive(),
    authFailTripThreshold: z.number().int().positive(),
    sessionHijackTripThreshold: z.number().int().positive(),
    providerErrorTripThreshold: z.number().int().positive(),
    outputLimitTripThreshold: z.number().int().positive(),
  }),
  sources: z.array(SourcePolicySummarySchema),
  alertsConfigured: z.boolean(),
});

export type EffectiveConfigResponse = z.infer<typeof EffectiveConfigResponseSchema>;

export const AlertChannelFormatSchema = z.enum(["generic", "discord", "slack", "telegram"]);
export type AlertChannelFormat = z.infer<typeof AlertChannelFormatSchema>;

export const AlertsStatusResponseSchema = z.object({
  enabled: z.boolean(),
  format: AlertChannelFormatSchema.nullable(),
  webhookHost: z.string().nullable(),
  cooldownMs: z.number().int().nonnegative(),
  sentCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  lastSentAt: z.string().nullable(),
  lastError: z.string().nullable(),
});

export type AlertsStatusResponse = z.infer<typeof AlertsStatusResponseSchema>;
