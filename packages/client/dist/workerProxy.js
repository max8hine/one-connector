function buildPassthroughHeaders(upstream, isStream = false) {
    const headers = new Headers();
    const contentType = upstream.headers.get("Content-Type");
    if (contentType)
        headers.set("Content-Type", contentType);
    const reqId = upstream.headers.get("X-Request-Id");
    if (reqId)
        headers.set("X-Request-Id", reqId);
    const sessionId = upstream.headers.get("X-Session-Id");
    if (sessionId)
        headers.set("X-Session-Id", sessionId);
    const retryAfter = upstream.headers.get("Retry-After");
    if (retryAfter)
        headers.set("Retry-After", retryAfter);
    if (isStream)
        headers.set("Cache-Control", "no-cache");
    return headers;
}
/**
 * Ready-to-drop Fetch handler helper for Cloudflare Workers, Next.js Route
 * Handlers, or Hono apps so credentials stay strictly server-side while
 * forwarding OpenAI-compatible chat, models, images, audio speech, and
 * conversations routes cleanly.
 */
export function createOneConnectorProxyHandler(options) {
    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    const prefix = (options.routePrefix ?? "/api/ai").replace(/\/+$/, "");
    const fetchImpl = options.fetchImpl ?? fetch;
    const buildUpstreamHeaders = (request, actor, includeJson) => {
        const headers = new Headers();
        if (includeJson)
            headers.set("Content-Type", "application/json");
        if (options.cfAccessClientId && options.cfAccessClientSecret) {
            headers.set("CF-Access-Client-Id", options.cfAccessClientId);
            headers.set("CF-Access-Client-Secret", options.cfAccessClientSecret);
        }
        if (options.bearerToken) {
            headers.set("Authorization", `Bearer ${options.bearerToken}`);
        }
        if (actor.requestId)
            headers.set("X-Request-Id", actor.requestId);
        const feature = actor.sourceFeature ?? options.sourceFeature;
        if (feature)
            headers.set("X-Source-Feature", feature);
        if (actor.endUserId)
            headers.set("X-End-User-Id", actor.endUserId);
        if (actor.endUserIp)
            headers.set("X-End-User-Ip", actor.endUserIp);
        const sessionId = request.headers.get("X-Session-Id");
        if (sessionId)
            headers.set("X-Session-Id", sessionId);
        return headers;
    };
    return async (request) => {
        const url = new URL(request.url);
        const subPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
        if (subPath === null) {
            return new Response("Not found", { status: 404 });
        }
        const defaultActor = {
            requestId: request.headers.get("X-Request-Id") ?? globalThis.crypto?.randomUUID?.(),
            endUserIp: request.headers.get("CF-Connecting-IP") ?? undefined,
        };
        const resolvedActor = options.resolveActor
            ? { ...defaultActor, ...(await options.resolveActor(request)) }
            : defaultActor;
        if (request.method === "POST" &&
            (subPath === "" || subPath === "/" || subPath === "/chat/completions")) {
            const upstream = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
                method: "POST",
                headers: buildUpstreamHeaders(request, resolvedActor, true),
                body: await request.text(),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream, true),
            });
        }
        if (request.method === "POST" && subPath === "/images/generations") {
            const upstream = await fetchImpl(`${baseUrl}/v1/images/generations`, {
                method: "POST",
                headers: buildUpstreamHeaders(request, resolvedActor, true),
                body: await request.text(),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        if (request.method === "POST" && subPath === "/audio/speech") {
            const upstream = await fetchImpl(`${baseUrl}/v1/audio/speech`, {
                method: "POST",
                headers: buildUpstreamHeaders(request, resolvedActor, true),
                body: await request.text(),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream, true),
            });
        }
        if (request.method === "GET" && subPath === "/models") {
            const upstream = await fetchImpl(`${baseUrl}/v1/models`, {
                method: "GET",
                headers: buildUpstreamHeaders(request, resolvedActor, false),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        const modelMatch = /^\/models\/([^/]+)$/.exec(subPath);
        if (modelMatch && request.method === "GET") {
            const upstream = await fetchImpl(`${baseUrl}/v1/models/${encodeURIComponent(modelMatch[1])}`, {
                method: "GET",
                headers: buildUpstreamHeaders(request, resolvedActor, false),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        if (subPath === "/conversations" && (request.method === "GET" || request.method === "POST")) {
            const upstream = await fetchImpl(`${baseUrl}/v1/conversations${url.search}`, {
                method: request.method,
                headers: buildUpstreamHeaders(request, resolvedActor, request.method === "POST"),
                ...(request.method === "POST" ? { body: await request.text() } : {}),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        const convItemsMatch = /^\/conversations\/([^/]+)\/items$/.exec(subPath);
        if (convItemsMatch && request.method === "GET") {
            const upstream = await fetchImpl(`${baseUrl}/v1/conversations/${encodeURIComponent(convItemsMatch[1])}/items${url.search}`, {
                method: "GET",
                headers: buildUpstreamHeaders(request, resolvedActor, false),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        const convMatch = /^\/conversations\/([^/]+)$/.exec(subPath);
        if (convMatch && (request.method === "GET" || request.method === "DELETE")) {
            const upstream = await fetchImpl(`${baseUrl}/v1/conversations/${encodeURIComponent(convMatch[1])}`, {
                method: request.method,
                headers: buildUpstreamHeaders(request, resolvedActor, false),
                signal: request.signal,
            });
            return new Response(upstream.body, {
                status: upstream.status,
                headers: buildPassthroughHeaders(upstream),
            });
        }
        return new Response("Method not allowed", { status: 405 });
    };
}
//# sourceMappingURL=workerProxy.js.map