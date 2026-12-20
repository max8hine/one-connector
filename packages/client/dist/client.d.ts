import { type ActorContext, type Conversation, type ConversationDeleted, type ConversationItemList, type ConversationList, type HealthResponse, type OneConnectorClientOptions, type StreamChatOptions, type StreamChatResult } from "./types.ts";
export declare class OneConnectorClient {
    #private;
    constructor(options: OneConnectorClientOptions);
    health(signal?: AbortSignal): Promise<HealthResponse>;
    createConversation(params?: ActorContext & {
        readonly model?: string;
        readonly metadata?: Record<string, string>;
        readonly signal?: AbortSignal;
    }): Promise<Conversation>;
    listConversations(params?: ActorContext & {
        readonly limit?: number;
        readonly offset?: number;
        readonly signal?: AbortSignal;
    }): Promise<ConversationList>;
    getConversation(conversationId: string, actor?: ActorContext & {
        readonly signal?: AbortSignal;
    }): Promise<Conversation>;
    listConversationItems(conversationId: string, params?: ActorContext & {
        readonly order?: "asc" | "desc";
        readonly limit?: number;
        readonly signal?: AbortSignal;
    }): Promise<ConversationItemList>;
    deleteConversation(conversationId: string, actor?: ActorContext & {
        readonly signal?: AbortSignal;
    }): Promise<ConversationDeleted>;
    streamChat(options: StreamChatOptions): Promise<StreamChatResult>;
}
//# sourceMappingURL=client.d.ts.map