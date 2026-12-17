import { z } from "zod";
import {
  MAX_SYSTEM_CONTEXT_CHARS,
  MAX_USER_PROMPT_CHARS,
  ProfileIdSchema,
  ProviderInstanceIdSchema,
  SessionIdSchema,
} from "./identifiers.ts";

export const ChatStreamRequestSchema = z.object({
  profileId: ProfileIdSchema,
  provider: ProviderInstanceIdSchema,
  userPrompt: z
    .string()
    .trim()
    .min(1, "userPrompt must not be empty")
    .max(MAX_USER_PROMPT_CHARS, `userPrompt must be at most ${MAX_USER_PROMPT_CHARS} characters`),
  sessionId: SessionIdSchema.optional(),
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
});

export const StreamDeltaEventSchema = z.object({
  type: z.literal("delta"),
  text: z.string(),
});

export const StreamDoneEventSchema = z.object({
  type: z.literal("done"),
  sessionId: SessionIdSchema,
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
