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
 * forwarding streaming SSE, session sync, list, and delete routes cleanly.
 */
export function createOneConnectorProxyHandler(
  options: WorkerProxyOptions,
): (request: Request) => Promise<Response> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const prefix = (options.routePrefix ?? "/api/ai").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  const buildUpstreamHeaders = (actor: ActorContext, includeJson: boolean): Headers => {
    const headers = new Headers();
    if (includeJson) headers.set("Content-Type", "application/json");
    if (options.cfAccessClientId && options.cfAccessClientSecret) {
      headers.set("CF-Access-Client-Id", options.cfAccessClientId);
      headers.set("CF-Access-Client-Secret", options.cfAccessClientSecret);
    }
    if (options.bearerToken) {
      headers.set("Authorization", `Bearer ${options.bearerToken}`);
    }
    if (actor.requestId) headers.set("X-Request-Id", actor.requestId);
    const feature = actor.sourceFeature ?? options.sourceFeature;
    if (feature) headers.set("X-Source-Feature", feature);
    if (actor.endUserId) headers.set("X-End-User-Id", actor.endUserId);
    if (actor.endUserIp) headers.set("X-End-User-Ip", actor.endUserIp);
    return headers;
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const subPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
    if (subPath === null) {
      return new Response("Not found", { status: 404 });
    }

    const defaultActor: ActorContext = {
      requestId: request.headers.get("X-Request-Id") ?? globalThis.crypto?.randomUUID?.(),
      endUserIp: request.headers.get("CF-Connecting-IP") ?? undefined,
    };
    const resolvedActor = options.resolveActor
      ? { ...defaultActor, ...(await options.resolveActor(request)) }
      : defaultActor;

    if (request.method === "POST" && (subPath === "" || subPath === "/")) {
      const upstream = await fetchImpl(`${baseUrl}/v1/chat/stream`, {
        method: "POST",
        headers: buildUpstreamHeaders(resolvedActor, true),
        body: await request.text(),
        signal: request.signal,
      });

      const responseHeaders = new Headers();
      const contentType = upstream.headers.get("Content-Type");
      if (contentType) responseHeaders.set("Content-Type", contentType);
      const reqId = upstream.headers.get("X-Request-Id");
      if (reqId) responseHeaders.set("X-Request-Id", reqId);
      const retryAfter = upstream.headers.get("Retry-After");
      if (retryAfter) responseHeaders.set("Retry-After", retryAfter);
      responseHeaders.set("Cache-Control", "no-cache");

      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    }

    if (request.method === "GET" && subPath === "/sessions") {
      const upstream = await fetchImpl(`${baseUrl}/v1/sessions${url.search}`, {
        method: "GET",
        headers: buildUpstreamHeaders(resolvedActor, false),
        signal: request.signal,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
      });
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(subPath);
    if (sessionMatch && (request.method === "GET" || request.method === "DELETE")) {
      const sessionId = sessionMatch[1]!;
      const upstream = await fetchImpl(`${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, {
        method: request.method,
        headers: buildUpstreamHeaders(resolvedActor, false),
        signal: request.signal,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
      });
    }

    return new Response("Method not allowed", { status: 405 });
  };
}
