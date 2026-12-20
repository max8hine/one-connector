import { z } from "zod";
import { StreamErrorCodeSchema } from "./chat.ts";
import { MAX_USER_PROMPT_CHARS, ProviderInstanceIdSchema } from "./identifiers.ts";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const ImageAspectRatioSchema = z.enum(["4:3", "16:9", "1:1"]);
export type ImageAspectRatio = z.infer<typeof ImageAspectRatioSchema>;

export const ImageContentTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type ImageContentType = z.infer<typeof ImageContentTypeSchema>;

export const ImageGenerateRequestSchema = z.object({
  provider: ProviderInstanceIdSchema,
  prompt: z
    .string()
    .trim()
    .min(1, "prompt must not be empty")
    .max(MAX_USER_PROMPT_CHARS, `prompt must be at most ${MAX_USER_PROMPT_CHARS} characters`),
  aspectRatio: ImageAspectRatioSchema,
});

export type ImageGenerateRequest = z.infer<typeof ImageGenerateRequestSchema>;

export const ImageGenerateErrorCodeSchema = z.enum([
  ...StreamErrorCodeSchema.options,
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "PAYLOAD_TOO_LARGE",
  "UNKNOWN_PROVIDER",
  "IMAGE_GEN_UNSUPPORTED",
  "IMAGE_TOO_LARGE",
  "NO_IMAGE_GENERATED",
]);

export type ImageGenerateErrorCode = z.infer<typeof ImageGenerateErrorCodeSchema>;

export const ImageGenerateErrorResponseSchema = z.object({
  type: z.literal("error"),
  code: ImageGenerateErrorCodeSchema,
  message: z.string().min(1),
});

export type ImageGenerateErrorResponse = z.infer<typeof ImageGenerateErrorResponseSchema>;
