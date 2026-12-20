import type { ActorContext, OneConnectorClientOptions } from "./types.ts";
export interface WorkerProxyOptions extends OneConnectorClientOptions {
    /** Base route prefix exposed by the consumer app (default: `"/api/ai"`). */
    readonly routePrefix?: string;
    /** Resolve authenticated actor identity from your app's session/auth context. */
    readonly resolveActor?: (request: Request) => ActorContext | Promise<ActorContext>;
}
/**
 * Ready-to-drop Fetch handler helper for Cloudflare Workers, Next.js Route
 * Handlers, or Hono apps so credentials stay strictly server-side while
 * forwarding OpenAI-compatible chat, models, images, audio speech, and
 * conversations routes cleanly.
 */
export declare function createOneConnectorProxyHandler(options: WorkerProxyOptions): (request: Request) => Promise<Response>;
//# sourceMappingURL=workerProxy.d.ts.map