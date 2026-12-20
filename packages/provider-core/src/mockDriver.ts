import crypto from "node:crypto";
import { z } from "zod";
import type { ProviderCapabilities, ProviderStatusSnapshot } from "@one-connector/contracts";
import type {
  ProviderDriver,
  ProviderImageInput,
  ProviderImageResult,
  ProviderTurnEvent,
  ProviderTurnInput,
} from "./types.ts";

// Valid 1x1 transparent PNG (67 bytes) for deterministic mock image generation.
const MOCK_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const MockDriverConfigSchema = z.object({
  chunkDelayMs: z.number().int().nonnegative().default(15),
});

export type MockDriverConfig = z.infer<typeof MockDriverConfigSchema>;

const MOCK_CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  sessionResume: true,
  systemPromptFlag: false,
  compaction: false,
  imageGeneration: true,
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export const mockProviderDriver: ProviderDriver<MockDriverConfig> = {
  driverKind: "mock",
  configSchema: MockDriverConfigSchema,
  defaultConfig: () => ({ chunkDelayMs: 15 }),
  create({ instanceId, config }) {
    const makeSnapshot = (): ProviderStatusSnapshot => ({
      instanceId,
      driverKind: "mock",
      status: "ready",
      capabilities: MOCK_CAPABILITIES,
      checkedAt: new Date().toISOString(),
      detail: "Deterministic in-memory mock provider (dev/test only)",
    });

    return {
      instanceId,
      driverKind: "mock",
      capabilities: MOCK_CAPABILITIES,
      async passiveCheck() {
        return makeSnapshot();
      },
      async activeProbe() {
        return makeSnapshot();
      },
      async *streamTurn(input: ProviderTurnInput): AsyncIterable<ProviderTurnEvent> {
        const conversationId = input.providerConversationId ?? `mock-${crypto.randomUUID()}`;
        yield { type: "conversation", providerConversationId: conversationId };

        const chunks = ["Hello ", "from ", "OneConnector ", "mock ", "provider."];
        if (input.wrappedPrompt.includes("<session_title>")) {
          const isFollowUp = Boolean(input.providerConversationId);
          const mockTitle = isFollowUp ? "Mock Follow-Up · Updated Context" : "Mock Context Title";
          chunks.push("\n<session_", `title>${mockTitle}</session_title>`);
        }
        if (input.wrappedPrompt.includes("<follow_ups>")) {
          const isFollowUp = Boolean(input.providerConversationId);
          const mockFollowUps = isFollowUp
            ? [
                "How do I handle reconnect edge cases?",
                "Can I inspect session logs locally?",
                "What rate limits apply per user?",
              ]
            : [
                "How do sessions persist across turns?",
                "How are rate limits enforced?",
                "Can I resume an interrupted stream?",
              ];
          chunks.push("\n<follow_", `ups>\n${mockFollowUps.join("\n")}\n</follow_`, "ups>");
        }
        let totalChars = 0;

        for (const chunk of chunks) {
          if (input.signal.aborted) {
            yield { type: "error", code: "CANCELLED", message: "Turn cancelled" };
            return;
          }
          try {
            if (config.chunkDelayMs > 0) {
              await sleep(config.chunkDelayMs, input.signal);
            }
          } catch {
            yield { type: "error", code: "CANCELLED", message: "Turn cancelled" };
            return;
          }
          totalChars += chunk.length;
          if (totalChars > input.maxOutputChars) {
            yield {
              type: "error",
              code: "PROVIDER_ERROR",
              message: "Response exceeded maximum output limit",
            };
            return;
          }
          yield { type: "delta", text: chunk };
        }

        yield {
          type: "done",
          usage: { inputTokens: 12, outputTokens: chunks.length },
          exitCode: 0,
        };
      },
      async generateImage(input: ProviderImageInput): Promise<ProviderImageResult> {
        if (input.signal.aborted) {
          return { ok: false, code: "CANCELLED", message: "Image generation cancelled" };
        }
        try {
          if (config.chunkDelayMs > 0) {
            await sleep(config.chunkDelayMs, input.signal);
          }
        } catch {
          return { ok: false, code: "CANCELLED", message: "Image generation cancelled" };
        }
        if (MOCK_PNG_BYTES.byteLength > input.maxBytes) {
          return {
            ok: false,
            code: "IMAGE_TOO_LARGE",
            message: `Generated image exceeded ${input.maxBytes} byte limit`,
          };
        }
        return {
          ok: true,
          bytes: new Uint8Array(MOCK_PNG_BYTES),
          contentType: "image/png",
          usage: { inputTokens: 12, outputTokens: 1 },
          exitCode: 0,
          providerConversationId: `mock-img-${crypto.randomUUID()}`,
        };
      },
    };
  },
};
