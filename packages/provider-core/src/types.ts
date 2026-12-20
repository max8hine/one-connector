import type {
  GeminiTtsVoice,
  ImageAspectRatio,
  ImageContentType,
  ImageGenerateErrorCode,
  ProviderCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderStatusSnapshot,
  StreamErrorCode,
  TtsErrorCode,
  Usage,
} from "@one-connector/contracts";
import type { ZodType, ZodTypeDef } from "zod";

export interface ProviderImageInput {
  readonly prompt: string;
  readonly aspectRatio: ImageAspectRatio;
  readonly settingsPath?: string;
  readonly model?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly onPid?: (pid: number) => void;
}

export type ProviderImageResult =
  | {
      readonly ok: true;
      readonly bytes: Uint8Array;
      readonly contentType: ImageContentType;
      readonly usage?: Usage;
      readonly exitCode?: number;
      readonly stderrTail?: string;
      readonly providerConversationId?: string;
    }
  | {
      readonly ok: false;
      readonly code: ImageGenerateErrorCode;
      readonly message: string;
      readonly exitCode?: number;
      readonly stderrTail?: string;
      readonly providerConversationId?: string;
    };

export interface ProviderTurnInput {
  readonly wrappedPrompt: string;
  readonly profileDir: string;
  readonly settingsPath?: string;
  readonly providerConversationId?: string;
  readonly model?: string;
  readonly timeoutMs: number;
  readonly maxOutputChars: number;
  readonly signal: AbortSignal;
  readonly onPid?: (pid: number) => void;
}

export type ProviderTurnEvent =
  | { readonly type: "conversation"; readonly providerConversationId: string }
  | { readonly type: "delta"; readonly text: string }
  | {
      readonly type: "done";
      readonly usage?: Usage;
      readonly exitCode?: number;
      readonly stderrTail?: string;
    }
  | {
      readonly type: "error";
      readonly code: StreamErrorCode;
      readonly message: string;
      readonly exitCode?: number;
      readonly stderrTail?: string;
    };

export interface ProviderTtsInput {
  readonly text: string;
  readonly voice: GeminiTtsVoice;
  readonly style?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type ProviderTtsEvent =
  | { readonly type: "audio"; readonly chunk: Uint8Array }
  | { readonly type: "done"; readonly usage?: Usage }
  | { readonly type: "error"; readonly code: TtsErrorCode; readonly message: string };

export interface ProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly capabilities: ProviderCapabilities;
  passiveCheck(): Promise<ProviderStatusSnapshot>;
  activeProbe(profileDir: string): Promise<ProviderStatusSnapshot>;
  streamTurn(input: ProviderTurnInput): AsyncIterable<ProviderTurnEvent>;
  generateImage?(input: ProviderImageInput): Promise<ProviderImageResult>;
  streamSpeech?(input: ProviderTtsInput): AsyncIterable<ProviderTtsEvent>;
  deleteConversations?(conversationIds: readonly string[]): Promise<void>;
}

export interface ProviderDriverCreateInput<TConfig> {
  readonly instanceId: ProviderInstanceId;
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly defaultModel?: string;
  readonly config: TConfig;
}

/**
 * Drivers are stateless factories. Multiple `create()` calls with different
 * `instanceId` or `config` values must share no mutable state.
 */
export interface ProviderDriver<TConfig = Record<string, never>> {
  readonly driverKind: ProviderDriverKind;
  readonly configSchema: ZodType<TConfig, ZodTypeDef, unknown>;
  defaultConfig(): TConfig;
  create(input: ProviderDriverCreateInput<TConfig>): ProviderInstance;
}
