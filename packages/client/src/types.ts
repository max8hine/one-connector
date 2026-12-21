export interface Usage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface OpenAIUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens: number;
}

export interface OpenAIChatCompletionChunk {
  readonly id: string;
  readonly object: "chat.completion.chunk";
  readonly created: number;
  readonly model: string;
  readonly choices: Array<{
    readonly index: number;
    readonly delta: {
      readonly role?: "assistant";
      readonly content?: string;
    };
    readonly logprobs: null;
    readonly finish_reason: "stop" | "length" | "content_filter" | null;
  }>;
  readonly usage?: OpenAIUsage | null;
}

export interface OpenAIErrorBody {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly param: string | null;
    readonly code: string | null;
  };
}

export interface Conversation {
  readonly id: string;
  readonly object: "conversation";
  readonly created_at: number;
  readonly metadata: Record<string, string>;
}

export interface ConversationDeleted {
  readonly id: string;
  readonly object: "conversation.deleted";
  readonly deleted: true;
}

export interface ConversationItemContent {
  readonly type: "input_text" | "output_text";
  readonly text: string;
}

export interface ConversationItem {
  readonly id: string;
  readonly object: "conversation.item";
  readonly type: "message";
  readonly status: "in_progress" | "completed" | "incomplete";
  readonly role: "user" | "assistant";
  readonly content: ConversationItemContent[];
}

export interface ConversationItemList {
  readonly object: "list";
  readonly data: ConversationItem[];
  readonly first_id: string | null;
  readonly last_id: string | null;
  readonly has_more: boolean;
}

export interface ConversationList {
  readonly object: "list";
  readonly data: Conversation[];
  readonly first_id: string | null;
  readonly last_id: string | null;
  readonly has_more: boolean;
}

export interface HealthResponse {
  readonly status: "ok" | "degraded";
  readonly uptimeSeconds: number;
  readonly activeJobs: number;
  readonly maxConcurrentJobs: number;
  readonly providers: Array<{
    readonly instanceId: string;
    readonly driverKind: string;
    readonly status: "ready" | "degraded" | "unavailable";
    readonly checkedAt: string;
    readonly detail?: string;
  }>;
}

export interface OneConnectorClientOptions {
  readonly baseUrl: string;
  readonly bearerToken?: string;
  readonly cfAccessClientId?: string;
  readonly cfAccessClientSecret?: string;
  readonly defaultModel?: string;
  readonly sourceFeature?: string;
  readonly fetchImpl?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly maxPollAttempts?: number;
}

export interface ActorContext {
  readonly endUserId?: string;
  readonly endUserIp?: string;
  readonly requestId?: string;
  readonly sourceFeature?: string;
}

export interface StreamChatOptions extends ActorContext {
  readonly userPrompt: string;
  readonly model?: string;
  readonly sessionId?: string;
  readonly store?: boolean;
  readonly includeUsage?: boolean;
  readonly signal?: AbortSignal;
  readonly recoverOnDisconnect?: boolean;
  readonly onSessionId?: (sessionId: string) => void;
  readonly onDelta?: (text: string) => void;
  readonly onDone?: (usage?: Usage) => void;
  readonly onRecovered?: (conversation: Conversation, items: ConversationItem[]) => void;
}

export interface StreamChatResult {
  readonly sessionId: string;
  readonly text: string;
  readonly usage?: Usage;
  readonly recovered: boolean;
}

export interface StatelessStreamChatResult {
  readonly sessionId?: undefined;
  readonly text: string;
  readonly usage?: Usage;
  readonly recovered: false;
}

export class OneConnectorError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly param?: string | null;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: {
      status: number;
      code?: string;
      type?: string;
      param?: string | null;
      retryAfterSeconds?: number;
    },
  ) {
    super(message);
    this.name = "OneConnectorError";
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
    this.param = options.param;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  get isNotFound(): boolean {
    return (
      this.status === 404 ||
      this.code === "session_not_found" ||
      this.code === "conversation_not_found" ||
      this.code === "model_not_found"
    );
  }

  get isSessionBusy(): boolean {
    return this.status === 409 || this.code === "session_busy";
  }

  get isRateLimited(): boolean {
    return this.status === 429 || this.code === "rate_limit_exceeded" || this.code === "busy";
  }
}
