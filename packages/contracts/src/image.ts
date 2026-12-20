import { z } from "zod";
import { StreamErrorCodeSchema } from "./chat.ts";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export const ImageAspectRatioSchema = z.enum(["4:3", "16:9", "1:1"]);
export type ImageAspectRatio = z.infer<typeof ImageAspectRatioSchema>;

export const ImageContentTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type ImageContentType = z.infer<typeof ImageContentTypeSchema>;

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
