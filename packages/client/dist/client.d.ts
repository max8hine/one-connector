import { type ActorContext, type Conversation, type ConversationDeleted, type ConversationItemList, type ConversationList, type HealthResponse, type OneConnectorClientOptions, type StatelessStreamChatResult, type StreamChatOptions, type StreamChatResult } from "./types.ts";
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
    streamChat(options: StreamChatOptions & {
        readonly store: false;
    }): Promise<StatelessStreamChatResult>;
    streamChat(options: StreamChatOptions & {
        readonly store?: true;
    }): Promise<StreamChatResult>;
    streamChat(options: StreamChatOptions): Promise<StreamChatResult | StatelessStreamChatResult>;
}
//# sourceMappingURL=client.d.ts.map