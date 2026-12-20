export type StreamErrorCode =
  | "BUSY"
  | "TIMEOUT"
  | "PROVIDER_ERROR"
  | "SESSION_EXPIRED"
  | "SESSION_NOT_FOUND"
  | "SESSION_BUSY"
  | "CANCELLED"
  | "RATE_LIMITED"
  | "CUTOFF"
  | "UNSAFE_PROMPT";

export interface Usage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export type StreamEvent =
  | {
      readonly type: "meta";
      readonly requestId: string;
      readonly sessionId: string;
      readonly provider: string;
      readonly title?: string;
    }
  | { readonly type: "delta"; readonly text: string }
  | {
      readonly type: "done";
      readonly sessionId: string;
      readonly title?: string;
      readonly followUps?: string[];
      readonly usage?: Usage;
    }
  | {
      readonly type: "error";
      readonly code: StreamErrorCode;
      readonly message: string;
    };

export interface SessionTurn {
  readonly requestId: string;
  readonly userPrompt: string;
  readonly assistantResponse: string | null;
  readonly followUps?: string[];
  readonly status: "running" | "success" | "error" | "busy" | "aborted" | "blocked";
  readonly createdAt: string;
}

export interface SessionDetail {
  readonly sessionId: string;
  readonly provider: string;
  readonly title: string | null;
  readonly inProgress: boolean;
  readonly requestCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly turns: SessionTurn[];
}

export interface SessionListItem {
  readonly sessionId: string;
  readonly provider: string;
  readonly title: string | null;
  readonly inProgress: boolean;
  readonly requestCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly lastPromptPreview: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionListResponse {
  readonly sessions: SessionListItem[];
  readonly limit: number;
  readonly offset: number;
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
  readonly defaultProvider?: string;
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
  readonly provider?: string;
  readonly sessionId?: string;
  readonly generateTitle?: boolean;
  readonly generateFollowUps?: boolean;
  readonly signal?: AbortSignal;
  readonly recoverOnDisconnect?: boolean;
  readonly onMeta?: (meta: Extract<StreamEvent, { type: "meta" }>) => void;
  readonly onDelta?: (text: string) => void;
  readonly onDone?: (done: Extract<StreamEvent, { type: "done" }>) => void;
  readonly onRecovered?: (session: SessionDetail) => void;
}

export interface StreamChatResult {
  readonly sessionId: string;
  readonly text: string;
  readonly title?: string;
  readonly followUps?: string[];
  readonly usage?: Usage;
  readonly recovered: boolean;
}

export class OneConnectorError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: { status: number; code?: string; retryAfterSeconds?: number },
  ) {
    super(message);
    this.name = "OneConnectorError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  get isSessionNotFound(): boolean {
    return (
      this.status === 404 || this.code === "SESSION_NOT_FOUND" || this.code === "SESSION_EXPIRED"
    );
  }

  get isSessionBusy(): boolean {
    return this.status === 409 || this.code === "SESSION_BUSY";
  }

  get isRateLimited(): boolean {
    return this.status === 429 || this.code === "RATE_LIMITED" || this.code === "BUSY";
  }
}
