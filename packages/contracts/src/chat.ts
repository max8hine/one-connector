import { z } from "zod";
import {
  MAX_SYSTEM_CONTEXT_CHARS,
  MAX_USER_PROMPT_CHARS,
  ProviderInstanceIdSchema,
  SessionIdSchema,
} from "./identifiers.ts";
import { TtsSessionMetaSchema } from "./tts.ts";

export const MAX_SESSION_TITLE_CHARS = 60;
export const MAX_FOLLOW_UPS_COUNT = 3;
export const MAX_FOLLOW_UP_CHARS = 120;

export const FollowUpsSchema = z
  .array(z.string().trim().min(1).max(MAX_FOLLOW_UP_CHARS))
  .min(1)
  .max(MAX_FOLLOW_UPS_COUNT);

export function createChatStreamRequestSchema(maxUserPromptChars = MAX_USER_PROMPT_CHARS) {
  return z.object({
    provider: ProviderInstanceIdSchema,
    userPrompt: z
      .string()
      .trim()
      .min(1, "userPrompt must not be empty")
      .max(maxUserPromptChars, `userPrompt must be at most ${maxUserPromptChars} characters`),
    sessionId: SessionIdSchema.optional(),
    generateTitle: z.boolean().optional(),
    generateFollowUps: z.boolean().optional(),
    systemContext: z
      .string()
      .trim()
      .min(1)
      .max(
        MAX_SYSTEM_CONTEXT_CHARS,
        `systemContext must be at most ${MAX_SYSTEM_CONTEXT_CHARS} characters`,
      )
      .optional(),
  });
}

export const ChatStreamRequestSchema = createChatStreamRequestSchema(MAX_USER_PROMPT_CHARS);

export type ChatStreamRequest = z.infer<typeof ChatStreamRequestSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
});

export type Usage = z.infer<typeof UsageSchema>;

export const StreamErrorCodeSchema = z.enum([
  "BUSY",
  "TIMEOUT",
  "PROVIDER_ERROR",
  "SESSION_EXPIRED",
  "SESSION_NOT_FOUND",
  "SESSION_BUSY",
  "CANCELLED",
  "RATE_LIMITED",
  "CUTOFF",
  "UNSAFE_PROMPT",
]);

export type StreamErrorCode = z.infer<typeof StreamErrorCodeSchema>;

export const StreamMetaEventSchema = z.object({
  type: z.literal("meta"),
  requestId: z.string().min(1),
  sessionId: SessionIdSchema,
  provider: ProviderInstanceIdSchema,
  title: z.string().min(1).max(80).optional(),
});

export const StreamDeltaEventSchema = z.object({
  type: z.literal("delta"),
  text: z.string(),
});

export const StreamDoneEventSchema = z.object({
  type: z.literal("done"),
  sessionId: SessionIdSchema,
  title: z.string().min(1).max(80).optional(),
  followUps: FollowUpsSchema.optional(),
  usage: UsageSchema.optional(),
});

export const StreamErrorEventSchema = z.object({
  type: z.literal("error"),
  code: StreamErrorCodeSchema,
  message: z.string().min(1),
});

export const StreamEventSchema = z.discriminatedUnion("type", [
  StreamMetaEventSchema,
  StreamDeltaEventSchema,
  StreamDoneEventSchema,
  StreamErrorEventSchema,
]);

export type StreamEvent = z.infer<typeof StreamEventSchema>;

export const SessionTurnStatusSchema = z.enum([
  "running",
  "success",
  "error",
  "busy",
  "aborted",
  "blocked",
]);

export type SessionTurnStatus = z.infer<typeof SessionTurnStatusSchema>;

export const SessionTurnSchema = z.object({
  requestId: z.string().min(1),
  userPrompt: z.string(),
  assistantResponse: z.string().nullable(),
  followUps: FollowUpsSchema.optional(),
  status: SessionTurnStatusSchema,
  createdAt: z.string(),
});

export type SessionTurn = z.infer<typeof SessionTurnSchema>;

export const SessionDetailResponseSchema = z.object({
  sessionId: SessionIdSchema,
  provider: ProviderInstanceIdSchema,
  title: z.string().nullable(),
  inProgress: z.boolean(),
  requestCount: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  sourceId: z.string().nullable().optional(),
  sourceType: z.enum(["tunnel", "local"]).nullable().optional(),
  sourceFeature: z.string().nullable().optional(),
  actorKey: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().nullable().optional(),
  lastStatus: z.enum(["success", "error", "busy", "aborted", "blocked"]).nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  tts: TtsSessionMetaSchema.nullable().optional(),
  turns: z.array(SessionTurnSchema),
});

export type SessionDetailResponse = z.infer<typeof SessionDetailResponseSchema>;

export const SessionListItemSchema = z.object({
  sessionId: SessionIdSchema,
  provider: ProviderInstanceIdSchema,
  title: z.string().nullable(),
  inProgress: z.boolean(),
  requestCount: z.number().int().nonnegative(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  lastPromptPreview: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SessionListItem = z.infer<typeof SessionListItemSchema>;

export const SessionListResponseSchema = z.object({
  sessions: z.array(SessionListItemSchema),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

export type SessionListResponse = z.infer<typeof SessionListResponseSchema>;
