import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import {
  type AdminSecurityResponse,
  type AdminStatusResponse,
  RequestStatusSchema,
  SessionIdSchema,
} from "@one-connector/contracts";
import { resolveGlobalProfile } from "@one-connector/provider-core";
import { AlertService } from "./alerting.ts";
import { SessionNotFoundError } from "./db.ts";
import { SecurityGuard } from "./security/securityGuard.ts";
import { attachLiveTurnState, deleteProviderConversations } from "./sessionHelpers.ts";
import { buildEffectiveConfigSummary, resolveMaxRequestBodyBytes } from "./sourcePolicy.ts";
import { handleChatStreamRequest, type StreamDeps } from "./streamExecution.ts";

export interface AdminServerDeps extends StreamDeps {
  readonly startedAtMs?: number;
  readonly alertService?: AlertService;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export function createAdminApp(deps: AdminServerDeps): Hono {
  const app = new Hono();
  const startedAtMs = deps.startedAtMs ?? Date.now();
  const securityGuard =
    deps.securityGuard ??
    new SecurityGuard({
      db: deps.db,
      jobManager: deps.jobManager,
      config: deps.config.security,
    });
  const alertService =
    deps.alertService ??
    new AlertService({
      config: deps.config.alerts,
    });

  app.get("/admin/status", (c) => {
    const response: AdminStatusResponse = {
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1_000)),
      activeJobs: deps.jobManager.activeCount,
      maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
      providers: deps.registry.getCachedSnapshots(),
    };
    return c.json(response);
  });

  app.get("/admin/security", (c) => {
    const limit = Math.min(
      200,
      Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50),
    );
    const response: AdminSecurityResponse = {
      state: securityGuard.getState(),
      events: securityGuard.getRecentEvents(limit),
    };
    return c.json(response);
  });

  app.post("/admin/security/cutoff", async (c) => {
    let reason = "Manual emergency cutoff triggered by operator";
    try {
      const body = (await c.req.json()) as { reason?: unknown };
      if (typeof body?.reason === "string" && body.reason.trim().length > 0) {
        reason = body.reason.trim().slice(0, 200);
      }
    } catch {
      // Optional JSON body.
    }
    const state = securityGuard.tripCutoff({ reason, by: "manual" });
    return c.json({ ok: true, state });
  });

  app.post("/admin/security/resume", (c) => {
    const state = securityGuard.manualResume();
    return c.json({ ok: true, state });
  });

  app.get("/admin/summary", (c) => {
    const rawWindow = c.req.query("window");
    const window = rawWindow === "7d" ? "7d" : "24h";
    const source = c.req.query("source") || undefined;
    const hideLocal = c.req.query("hideLocal") === "true";

    const summary = deps.db.querySummary({ window, source, hideLocal });
    return c.json(summary);
  });

  app.get("/admin/timeseries", (c) => {
    const rawWindow = c.req.query("window");
    const window = rawWindow === "7d" ? "7d" : "24h";
    const source = c.req.query("source") || undefined;
    const hideLocal = c.req.query("hideLocal") === "true";

    return c.json(deps.db.queryTimeSeries({ window, source, hideLocal }));
  });

  app.get("/admin/config", (c) => {
    return c.json(buildEffectiveConfigSummary(deps.config));
  });

  app.get("/admin/alerts/status", (c) => {
    return c.json(alertService.getStatus());
  });

  app.post("/admin/alerts/test", async (c) => {
    const result = await alertService.sendTestAlert();
    return c.json(
      { ...result, status: alertService.getStatus() },
      result.ok ? 200 : alertService.enabled ? 502 : 400,
    );
  });

  app.get("/admin/logs", (c) => {
    const source = c.req.query("source") || undefined;
    const sessionId = c.req.query("sessionId") || undefined;
    const hideLocal = c.req.query("hideLocal") === "true";
    const rawStatus = c.req.query("status");
    const parsedStatus = rawStatus ? RequestStatusSchema.safeParse(rawStatus) : undefined;
    if (parsedStatus && !parsedStatus.success) {
      return c.json({ error: `Invalid status filter: ${rawStatus}` }, 400);
    }

    const limit = Math.min(
      200,
      Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50),
    );
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    const rows = deps.db.queryLogs({
      source,
      status: parsedStatus?.data,
      sessionId,
      hideLocal,
      limit,
      offset,
    });
    return c.json({ logs: rows, limit, offset });
  });

  app.get("/admin/sessions", (c) => {
    const source = c.req.query("source") || undefined;
    const hideLocal = c.req.query("hideLocal") === "true";
    const limit = Math.min(
      200,
      Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50),
    );
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    const sessions = deps.db.querySessions({
      source,
      hideLocal,
      limit,
      offset,
    });
    return c.json({ sessions, limit, offset });
  });

  app.get("/admin/sessions/:sessionId", (c) => {
    const parsedId = SessionIdSchema.safeParse(c.req.param("sessionId"));
    if (!parsedId.success) {
      return c.json({ error: "Invalid sessionId: must be a valid UUID" }, 400);
    }

    try {
      const detail = deps.db.getSessionDetail({ sessionId: parsedId.data });
      return c.json(attachLiveTurnState(detail, deps.jobManager));
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      throw error;
    }
  });

  app.delete("/admin/sessions/:sessionId", (c) => {
    const parsedId = SessionIdSchema.safeParse(c.req.param("sessionId"));
    if (!parsedId.success) {
      return c.json({ error: "Invalid sessionId: must be a valid UUID" }, 400);
    }

    try {
      const deleted = deps.db.deleteSession({ sessionId: parsedId.data });
      deps.jobManager.cancelBySession(parsedId.data);
      void deleteProviderConversations(deps.registry, [deleted]);
      return c.json({ ok: true, sessionId: deleted.sessionId });
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        return c.json({ error: error.message }, 404);
      }
      throw error;
    }
  });

  app.get("/admin/jobs", (c) => {
    return c.json({
      activeCount: deps.jobManager.activeCount,
      maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
      jobs: deps.jobManager.listJobs(),
    });
  });

  app.post("/admin/jobs/:id/cancel", (c) => {
    const id = c.req.param("id");
    const cancelled = deps.jobManager.cancel(id);
    if (!cancelled) {
      return c.json({ error: `Active job not found: ${id}` }, 404);
    }
    return c.json({ ok: true, jobId: id });
  });

  app.post("/admin/providers/:id/probe", async (c) => {
    const id = c.req.param("id");
    const instance = deps.registry.getInstance(id);
    if (!instance) {
      return c.json({ error: `Provider instance not found: ${id}` }, 404);
    }

    let profileDir: string;
    try {
      profileDir = resolveGlobalProfile(deps.config.profilesDir).dir;
    } catch {
      profileDir = deps.config.profilesDir;
    }

    const snapshot = await instance.activeProbe(profileDir);
    deps.registry.setCachedSnapshot(snapshot);
    void alertService.notifyProviderStatus(snapshot);
    return c.json(snapshot);
  });

  app.get("/admin/events", (c) => {
    return streamSSE(c, async (stream) => {
      const keepalive = setInterval(() => {
        void stream.write(": keepalive\n\n").catch(() => {});
      }, 15_000);
      keepalive.unref();

      const unsubscribe = deps.jobManager.subscribe((event) => {
        void stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {});
      });

      await new Promise<void>((resolve) => {
        c.req.raw.signal.addEventListener("abort", () => resolve(), { once: true });
      });

      clearInterval(keepalive);
      unsubscribe();
    });
  });

  const maxRequestBodyBytes = resolveMaxRequestBodyBytes(deps.config);
  const maxRequestBodyKb = Math.round(maxRequestBodyBytes / 1024);

  app.post(
    "/admin/playground/stream",
    bodyLimit({
      maxSize: maxRequestBodyBytes,
      onError: (c) => c.json({ error: `Request body exceeds ${maxRequestBodyKb} KB limit` }, 413),
    }),
    (c) =>
      handleChatStreamRequest(c, deps, {
        sourceId: "local-playground",
        sourceType: "local",
      }),
  );

  // Phase 1B: serve built static dashboard if present on disk.
  app.get("*", (c) => {
    const indexPath = path.join(deps.config.webDistDir, "index.html");
    if (!fs.existsSync(indexPath)) {
      return c.json(
        {
          message: "OneConnector Admin Server (Phase 1A). Dashboard UI (Phase 1B) not built yet.",
          endpoints: [
            "GET /admin/summary",
            "GET /admin/logs",
            "GET /admin/jobs",
            "POST /admin/jobs/:id/cancel",
            "POST /admin/providers/:id/probe",
            "GET /admin/events",
            "POST /admin/playground/stream",
          ],
        },
        200,
      );
    }

    const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const candidate = path.resolve(deps.config.webDistDir, reqPath);
    const fileToServe =
      candidate.startsWith(deps.config.webDistDir) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
        ? candidate
        : indexPath;

    const ext = path.extname(fileToServe);
    const contentType = CONTENT_TYPES[ext] ?? "text/html; charset=utf-8";

    return c.body(fs.readFileSync(fileToServe), 200, { "Content-Type": contentType });
  });

  return app;
}
