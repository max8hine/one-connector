import { z } from "zod";
import { MAX_USER_PROMPT_CHARS } from "./identifiers.ts";

export const OpenAIContentPartSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

export type OpenAIContentPart = z.infer<typeof OpenAIContentPartSchema>;

export const OpenAIChatMessageRoleSchema = z.enum([
  "system",
  "developer",
  "user",
  "assistant",
  "tool",
  "function",
]);

export type OpenAIChatMessageRole = z.infer<typeof OpenAIChatMessageRoleSchema>;

export const OpenAIChatMessageSchema = z.object({
  role: OpenAIChatMessageRoleSchema,
  content: z.union([z.string(), z.array(OpenAIContentPartSchema).min(1)]),
  name: z.string().trim().min(1).max(64).optional(),
});

export type OpenAIChatMessage = z.infer<typeof OpenAIChatMessageSchema>;

export const OpenAIStreamOptionsSchema = z.object({
  include_usage: z.boolean().optional(),
});

export type OpenAIStreamOptions = z.infer<typeof OpenAIStreamOptionsSchema>;

export const OpenAIChatCompletionRequestSchema = z.object({
  model: z.string().trim().min(1, "model must not be empty").max(128),
  messages: z.array(OpenAIChatMessageSchema).min(1, "messages must contain at least one message"),
  stream: z.boolean().optional().default(false),
  stream_options: OpenAIStreamOptionsSchema.optional(),
  store: z.boolean().optional(),
  user: z.string().trim().max(128).optional(),
  n: z.number().int().min(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
  tools: z.array(z.unknown()).optional(),
  functions: z.array(z.unknown()).optional(),
});

export type OpenAIChatCompletionRequest = z.infer<typeof OpenAIChatCompletionRequestSchema>;

export const OpenAIUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
});

export type OpenAIUsage = z.infer<typeof OpenAIUsageSchema>;

export const OpenAIFinishReasonSchema = z.enum(["stop", "length", "content_filter"]).nullable();

export type OpenAIFinishReason = z.infer<typeof OpenAIFinishReasonSchema>;

export const OpenAIChatCompletionChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  message: z.object({
    role: z.literal("assistant"),
    content: z.string(),
  }),
  logprobs: z.null(),
  finish_reason: OpenAIFinishReasonSchema,
});

export const OpenAIChatCompletionResponseSchema = z.object({
  id: z.string().min(1),
  object: z.literal("chat.completion"),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(OpenAIChatCompletionChoiceSchema),
  usage: OpenAIUsageSchema.optional(),
});

export type OpenAIChatCompletionResponse = z.infer<typeof OpenAIChatCompletionResponseSchema>;

export const OpenAIChatCompletionChunkChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  delta: z.object({
    role: z.literal("assistant").optional(),
    content: z.string().optional(),
  }),
  logprobs: z.null(),
  finish_reason: OpenAIFinishReasonSchema,
});

export const OpenAIChatCompletionChunkSchema = z.object({
  id: z.string().min(1),
  object: z.literal("chat.completion.chunk"),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(OpenAIChatCompletionChunkChoiceSchema),
  usage: OpenAIUsageSchema.nullable().optional(),
});

export type OpenAIChatCompletionChunk = z.infer<typeof OpenAIChatCompletionChunkSchema>;

export const OpenAIModelSchema = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  created: z.number().int().nonnegative(),
  owned_by: z.string().min(1),
});

export type OpenAIModel = z.infer<typeof OpenAIModelSchema>;

export const OpenAIModelListResponseSchema = z.object({
  object: z.literal("list"),
  data: z.array(OpenAIModelSchema),
});

export type OpenAIModelListResponse = z.infer<typeof OpenAIModelListResponseSchema>;

export const OpenAIErrorTypeSchema = z.enum([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "rate_limit_error",
  "server_error",
]);

export type OpenAIErrorType = z.infer<typeof OpenAIErrorTypeSchema>;

export const OpenAIErrorBodySchema = z.object({
  error: z.object({
    message: z.string().min(1),
    type: OpenAIErrorTypeSchema,
    param: z.string().nullable(),
    code: z.string().nullable(),
  }),
});

export type OpenAIErrorBody = z.infer<typeof OpenAIErrorBodySchema>;

export const OpenAIImageGenerationRequestSchema = z.object({
  prompt: z
    .string()
    .trim()
    .min(1, "prompt must not be empty")
    .max(MAX_USER_PROMPT_CHARS, `prompt must be at most ${MAX_USER_PROMPT_CHARS} characters`),
  model: z.string().trim().min(1, "model must not be empty").max(128).optional(),
  n: z.number().int().min(1).optional(),
  size: z.string().trim().min(1).max(32).optional(),
  response_format: z.enum(["url", "b64_json"]).optional(),
  output_format: z.enum(["png", "jpeg", "webp"]).optional(),
  user: z.string().trim().max(128).optional(),
});

export type OpenAIImageGenerationRequest = z.infer<typeof OpenAIImageGenerationRequestSchema>;

export const OpenAIImageDataSchema = z.object({
  b64_json: z.string().min(1),
  revised_prompt: z.string().optional(),
});

export type OpenAIImageData = z.infer<typeof OpenAIImageDataSchema>;

export const OpenAIImageGenerationResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  data: z.array(OpenAIImageDataSchema).min(1),
});

export type OpenAIImageGenerationResponse = z.infer<typeof OpenAIImageGenerationResponseSchema>;

export const OpenAIConversationCreateRequestSchema = z.object({
  metadata: z.record(z.string().max(64), z.string().max(512)).optional(),
  model: z.string().trim().min(1).max(128).optional(),
});

export type OpenAIConversationCreateRequest = z.infer<typeof OpenAIConversationCreateRequestSchema>;

export const OpenAIConversationSchema = z.object({
  id: z.string().min(1),
  object: z.literal("conversation"),
  created_at: z.number().int().nonnegative(),
  metadata: z.record(z.string(), z.string()),
});

export type OpenAIConversation = z.infer<typeof OpenAIConversationSchema>;

export const OpenAIConversationDeletedSchema = z.object({
  id: z.string().min(1),
  object: z.literal("conversation.deleted"),
  deleted: z.literal(true),
});

export type OpenAIConversationDeleted = z.infer<typeof OpenAIConversationDeletedSchema>;

export const OpenAIConversationItemContentSchema = z.object({
  type: z.enum(["input_text", "output_text"]),
  text: z.string(),
});

export type OpenAIConversationItemContent = z.infer<typeof OpenAIConversationItemContentSchema>;

export const OpenAIConversationItemStatusSchema = z.enum([
  "in_progress",
  "completed",
  "incomplete",
]);

export type OpenAIConversationItemStatus = z.infer<typeof OpenAIConversationItemStatusSchema>;

export const OpenAIConversationItemSchema = z.object({
  id: z.string().min(1),
  object: z.literal("conversation.item"),
  type: z.literal("message"),
  status: OpenAIConversationItemStatusSchema,
  role: z.enum(["user", "assistant"]),
  content: z.array(OpenAIConversationItemContentSchema).min(1),
});

export type OpenAIConversationItem = z.infer<typeof OpenAIConversationItemSchema>;

export const OpenAIConversationItemListSchema = z.object({
  object: z.literal("list"),
  data: z.array(OpenAIConversationItemSchema),
  first_id: z.string().nullable(),
  last_id: z.string().nullable(),
  has_more: z.boolean(),
});

export type OpenAIConversationItemList = z.infer<typeof OpenAIConversationItemListSchema>;

export const OpenAIConversationListSchema = z.object({
  object: z.literal("list"),
  data: z.array(OpenAIConversationSchema),
  first_id: z.string().nullable(),
  last_id: z.string().nullable(),
  has_more: z.boolean(),
});

export type OpenAIConversationList = z.infer<typeof OpenAIConversationListSchema>;
