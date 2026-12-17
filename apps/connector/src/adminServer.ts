import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { RequestStatusSchema } from "@one-connector/contracts";
import { resolveProfile } from "@one-connector/provider-core";
import { handleChatStreamRequest, type StreamDeps } from "./streamExecution.ts";

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export function createAdminApp(deps: StreamDeps): Hono {
  const app = new Hono();

  app.get("/admin/summary", (c) => {
    const rawWindow = c.req.query("window");
    const window = rawWindow === "7d" ? "7d" : "24h";
    const source = c.req.query("source") || undefined;
    const hideLocal = c.req.query("hideLocal") === "true";

    const summary = deps.db.querySummary({ window, source, hideLocal });
    return c.json(summary);
  });

  app.get("/admin/logs", (c) => {
    const source = c.req.query("source") || undefined;
    const profile = c.req.query("profile") || undefined;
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
      profile,
      status: parsedStatus?.data,
      limit,
      offset,
    });
    return c.json({ logs: rows, limit, offset });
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

    const profileId = c.req.query("profile") ?? "example";
    let profileDir: string;
    try {
      profileDir = resolveProfile(deps.config.profilesDir, profileId).dir;
    } catch {
      profileDir = deps.config.profilesDir;
    }

    const snapshot = await instance.activeProbe(profileDir);
    deps.registry.setCachedSnapshot(snapshot);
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

  app.post(
    "/admin/playground/stream",
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => c.json({ error: "Request body exceeds 16 KB limit" }, 413),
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
    const contentType =
      ext === ".js"
        ? "application/javascript; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".svg"
            ? "image/svg+xml"
            : "text/html; charset=utf-8";

    return c.body(fs.readFileSync(fileToServe), 200, { "Content-Type": contentType });
  });

  return app;
}
