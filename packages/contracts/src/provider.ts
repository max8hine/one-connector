import { z } from "zod";
import { ProviderDriverKindSchema, ProviderInstanceIdSchema } from "./identifiers.ts";

export const ProviderCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  sessionResume: z.boolean(),
  systemPromptFlag: z.boolean(),
  compaction: z.boolean(),
  imageGeneration: z.boolean().optional(),
  tts: z.boolean().optional(),
});

export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;

export const ProviderHealthStateSchema = z.enum(["ready", "degraded", "unavailable"]);
export type ProviderHealthState = z.infer<typeof ProviderHealthStateSchema>;

export const ProviderStatusSnapshotSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  driverKind: ProviderDriverKindSchema,
  status: ProviderHealthStateSchema,
  capabilities: ProviderCapabilitiesSchema,
  checkedAt: z.string().datetime(),
  detail: z.string().optional(),
  binaryPath: z.string().optional(),
});

export type ProviderStatusSnapshot = z.infer<typeof ProviderStatusSnapshotSchema>;

export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  uptimeSeconds: z.number().nonnegative(),
  activeJobs: z.number().int().nonnegative(),
  maxConcurrentJobs: z.number().int().positive(),
  providers: z.array(ProviderStatusSnapshotSchema),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;
