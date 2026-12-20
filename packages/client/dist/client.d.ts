import { type ActorContext, type HealthResponse, type OneConnectorClientOptions, type SessionDetail, type SessionListResponse, type StreamChatOptions, type StreamChatResult } from "./types.ts";
export declare class OneConnectorClient {
    #private;
    constructor(options: OneConnectorClientOptions);
    health(signal?: AbortSignal): Promise<HealthResponse>;
    listSessions(params?: ActorContext & {
        readonly limit?: number;
        readonly offset?: number;
        readonly signal?: AbortSignal;
    }): Promise<SessionListResponse>;
    getSession(sessionId: string, actor?: ActorContext & {
        readonly signal?: AbortSignal;
    }): Promise<SessionDetail>;
    deleteSession(sessionId: string, actor?: ActorContext & {
        readonly signal?: AbortSignal;
    }): Promise<{
        ok: boolean;
        sessionId: string;
    }>;
    streamChat(options: StreamChatOptions): Promise<StreamChatResult>;
}
//# sourceMappingURL=client.d.ts.map