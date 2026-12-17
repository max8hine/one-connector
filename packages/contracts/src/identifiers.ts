import { z } from "zod";

export const SLUG_MAX_CHARS = 64;
export const SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
export const MAX_USER_PROMPT_CHARS = 4_000;
export const MAX_SYSTEM_CONTEXT_CHARS = 4_000;

export const SlugIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier must not be empty")
  .max(SLUG_MAX_CHARS, `Identifier must be at most ${SLUG_MAX_CHARS} characters`)
  .regex(
    SLUG_PATTERN,
    "Identifier must start with a letter and contain only letters, digits, _ or -",
  );

export const ProfileIdSchema = SlugIdSchema;
export const ProviderDriverKindSchema = SlugIdSchema;
export const ProviderInstanceIdSchema = SlugIdSchema;
export const SessionIdSchema = z.string().uuid("sessionId must be a valid UUID");

export type ProfileId = z.infer<typeof ProfileIdSchema>;
export type ProviderDriverKind = z.infer<typeof ProviderDriverKindSchema>;
export type ProviderInstanceId = z.infer<typeof ProviderInstanceIdSchema>;
export type SessionId = z.infer<typeof SessionIdSchema>;
