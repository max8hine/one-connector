import { z } from "zod";
import { ProfileIdSchema, ProviderInstanceIdSchema } from "./identifiers.ts";

export const SourceTypeSchema = z.enum(["tunnel", "local"]);
export type SourceType = z.infer<typeof SourceTypeSchema>;

export const RequestStatusSchema = z.enum(["success", "error", "busy", "aborted"]);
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
  profileId: ProfileIdSchema,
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
  profile_id: z.string(),
  provider_instance_id: z.string(),
  session_id: z.string().nullable(),
  provider_conversation_id: z.string().nullable(),
  status: RequestStatusSchema,
  exit_code: z.number().int().nullable(),
  duration_ms: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  prompt_preview: z.string().nullable(),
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
  medianLatencyMs: z.number().nonnegative().nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  bySource: z.array(SourceSummarySchema),
});

export type SummaryMetricsResponse = z.infer<typeof SummaryMetricsResponseSchema>;

export const AdminEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("job.updated"),
    job: LiveJobSnapshotSchema,
  }),
  z.object({
    type: z.literal("job.removed"),
    jobId: z.string(),
  }),
]);

export type AdminEvent = z.infer<typeof AdminEventSchema>;
