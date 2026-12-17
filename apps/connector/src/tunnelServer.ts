import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HealthResponse } from "@one-connector/contracts";
import { AuthError, type AuthService, type AuthenticatedSource } from "./auth.ts";
import { handleChatStreamRequest, type StreamDeps } from "./streamExecution.ts";

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export interface TunnelServerDeps extends StreamDeps {
  readonly auth: AuthService;
  readonly startedAtMs: number;
}

export function createTunnelApp(deps: TunnelServerDeps): Hono<{
  Variables: { source: AuthenticatedSource };
}> {
  const app = new Hono<{ Variables: { source: AuthenticatedSource } }>();

  // Strictly passive health endpoint: never spawns a provider turn or login flow.
  app.get("/health", (c) => {
    const providers = deps.registry.getCachedSnapshots();
    const anyUnavailable = providers.some((p) => p.status === "unavailable");

    const response: HealthResponse = {
      status: anyUnavailable ? "degraded" : "ok",
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - deps.startedAtMs) / 1_000)),
      activeJobs: deps.jobManager.activeCount,
      maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
      providers,
    };
    return c.json(response);
  });

  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => c.json({ error: "Request body exceeds 16 KB limit" }, 413),
    }),
  );

  app.use("/v1/*", async (c, next) => {
    try {
      const source = await deps.auth.authenticateRequest({
        accessJwt: c.req.header("cf-access-jwt-assertion"),
        authorization: c.req.header("authorization"),
      });
      c.set("source", source);
      await next();
    } catch (error) {
      if (error instanceof AuthError) {
        return c.json({ error: error.message }, error.statusCode);
      }
      return c.json({ error: "Authentication failed" }, 401);
    }
  });

  app.post("/v1/chat/stream", (c) => {
    const source = c.get("source");
    return handleChatStreamRequest(c, deps, source);
  });

  return app;
}
