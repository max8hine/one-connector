import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { HealthResponse } from "@one-connector/contracts";
import type { AuthService } from "./auth.ts";
import type { SecurityGuard } from "./security/securityGuard.ts";
import {
  createAuthMiddleware,
  createCutoffMiddleware,
  createRequestGuardMiddleware,
  type TunnelVariables,
} from "./security/securityMiddleware.ts";
import { handleChatStreamRequest, type StreamDeps } from "./streamExecution.ts";

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export interface TunnelServerDeps extends StreamDeps {
  readonly auth: AuthService;
  readonly securityGuard: SecurityGuard;
  readonly startedAtMs: number;
}

export function createTunnelApp(deps: TunnelServerDeps): Hono<{
  Variables: TunnelVariables;
}> {
  const app = new Hono<{ Variables: TunnelVariables }>();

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

  app.use("/v1/*", createCutoffMiddleware(deps.securityGuard));

  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => c.json({ error: "Request body exceeds 16 KB limit" }, 413),
    }),
  );

  app.use("/v1/*", createAuthMiddleware({ auth: deps.auth, securityGuard: deps.securityGuard }));

  app.use(
    "/v1/chat/stream",
    createRequestGuardMiddleware({
      db: deps.db,
      jobManager: deps.jobManager,
      securityGuard: deps.securityGuard,
    }),
  );

  app.post("/v1/chat/stream", (c) => {
    const source = c.get("source");
    return handleChatStreamRequest(c, deps, {
      ...source,
      requestId: c.get("requestId"),
      actorKey: c.get("actorKey"),
      parsedRequest: c.get("parsedChatRequest"),
    });
  });

  return app;
}
