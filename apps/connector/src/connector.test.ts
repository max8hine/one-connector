import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ProviderRegistry, mockProviderDriver } from "@one-connector/provider-core";
import { createAdminApp } from "./adminServer.ts";
import { AuthService } from "./auth.ts";
import type { ConnectorConfig } from "./config.ts";
import { ConnectorDatabase } from "./db.ts";
import { JobManager } from "./jobManager.ts";
import { createTunnelApp } from "./tunnelServer.ts";

function setupFixture(options?: {
  maxConcurrentJobs?: number;
  chunkDelayMs?: number;
  verifyAccessJwt?: (token: string) => Promise<{ common_name?: string }>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-connector-test-"));
  const profilesDir = path.join(tmpDir, "profiles");
  fs.mkdirSync(path.join(profilesDir, "example"), { recursive: true });
  fs.writeFileSync(path.join(profilesDir, "example", "AGENTS.md"), "# Test profile");

  const config: ConnectorConfig = {
    tunnelPort: 4310,
    adminPort: 4311,
    maxConcurrentJobs: options?.maxConcurrentJobs ?? 2,
    defaultTurnTimeoutMs: 10_000,
    maxOutputChars: 10_000,
    dbPath: ":memory:",
    profilesDir,
    webDistDir: path.join(tmpDir, "web-dist"),
    logRetentionDays: 30,
    sessionTtlDays: 7,
    localApiKey: "test-local-key",
    sourceMap: { "svc-client-1.access": "web-app-prod" },
    enableMockProvider: true,
  };

  const db = new ConnectorDatabase(":memory:");
  const registry = new ProviderRegistry();
  registry.registerDriver(mockProviderDriver);
  registry.registerInstance({
    instanceId: "mock",
    driverKind: "mock",
    timeoutMs: 10_000,
    config: { chunkDelayMs: options?.chunkDelayMs ?? 0 },
  });

  const jobManager = new JobManager({ maxConcurrentJobs: config.maxConcurrentJobs });
  const auth = new AuthService({
    localApiKey: config.localApiKey,
    sourceMap: config.sourceMap,
    verifyAccessJwt:
      options?.verifyAccessJwt ??
      (async (token) => {
        if (token === "valid-jwt") {
          return { common_name: "svc-client-1.access" };
        }
        throw new Error("Invalid signature");
      }),
  });

  const tunnelApp = createTunnelApp({
    config,
    db,
    registry,
    jobManager,
    auth,
    startedAtMs: Date.now(),
  });
  const adminApp = createAdminApp({ config, db, registry, jobManager });

  return {
    tmpDir,
    db,
    registry,
    jobManager,
    tunnelApp,
    adminApp,
    cleanup: () => {
      jobManager.shutdown();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("apps/connector integration", () => {
  it("fails closed when Cf-Access-Jwt-Assertion is invalid even with a valid Bearer key", async () => {
    const fx = setupFixture();
    cleanups.push(fx.cleanup);

    const res = await fx.tunnelApp.request("/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cf-Access-Jwt-Assertion": "tampered-jwt",
        Authorization: "Bearer test-local-key",
      },
      body: JSON.stringify({
        profileId: "example",
        provider: "mock",
        userPrompt: "Hello",
      }),
    });

    expect(res.status).toBe(401);
  });

  it("streams SSE, logs to SQLite, and rejects cross-source session resume with 403", async () => {
    const fx = setupFixture();
    cleanups.push(fx.cleanup);
    await fx.registry.refreshPassiveSnapshots();

    const healthRes = await fx.tunnelApp.request("/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; activeJobs: number };
    expect(health.status).toBe("ok");
    expect(health.activeJobs).toBe(0);

    // 1. Tunnel request creates a session scoped to `web-app-prod`.
    const tunnelRes = await fx.tunnelApp.request("/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cf-Access-Jwt-Assertion": "valid-jwt",
        "X-Request-Id": "req-trace-123",
        "X-Source-Feature": "chat-widget",
      },
      body: JSON.stringify({
        profileId: "example",
        provider: "mock",
        userPrompt: "What are your hours?",
      }),
    });

    expect(tunnelRes.status).toBe(200);
    expect(tunnelRes.headers.get("x-request-id")).toBe("req-trace-123");
    const sseText = await tunnelRes.text();
    const events = sseText
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()) as { type: string; sessionId?: string });

    const meta = events.find((e) => e.type === "meta");
    expect(meta?.sessionId).toBeTruthy();
    expect(events.some((e) => e.type === "delta")).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(true);

    // 2. Local dev caller trying to resume `web-app-prod`'s sessionId gets 403.
    const hijackRes = await fx.tunnelApp.request("/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-local-key",
      },
      body: JSON.stringify({
        profileId: "example",
        provider: "mock",
        userPrompt: "Continue",
        sessionId: meta!.sessionId,
      }),
    });

    expect(hijackRes.status).toBe(403);

    // 3. Admin summary reflects the logged tunnel request.
    const summaryRes = await fx.adminApp.request("/admin/summary?window=24h");
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      totalRequests: number;
      successCount: number;
      bySource: Array<{ sourceId: string; sourceType: string }>;
    };
    expect(summary.totalRequests).toBe(1);
    expect(summary.successCount).toBe(1);
    expect(summary.bySource[0]).toMatchObject({
      sourceId: "web-app-prod",
      sourceType: "tunnel",
    });

    // 4. Execution log stores both OneConnector session_id and provider_conversation_id (agy session ID).
    const logsRes = await fx.adminApp.request("/admin/logs?limit=10");
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as {
      logs: Array<{ session_id: string | null; provider_conversation_id: string | null }>;
    };
    expect(logsBody.logs).toHaveLength(1);
    expect(logsBody.logs[0]?.session_id).toBe(meta!.sessionId);
    expect(logsBody.logs[0]?.provider_conversation_id).toMatch(/^mock-/);
  });

  it("returns 429 BUSY when concurrency semaphore is full", async () => {
    const fx = setupFixture({ maxConcurrentJobs: 1, chunkDelayMs: 40 });
    cleanups.push(fx.cleanup);

    const first = fx.tunnelApp.request("/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-local-key",
      },
      body: JSON.stringify({
        profileId: "example",
        provider: "mock",
        userPrompt: "First request",
      }),
    });

    // Wait briefly so the first request acquires the single semaphore slot.
    await new Promise((r) => setTimeout(r, 15));

    const secondRes = await fx.tunnelApp.request("/v1/chat/stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-local-key",
      },
      body: JSON.stringify({
        profileId: "example",
        provider: "mock",
        userPrompt: "Second request",
      }),
    });

    expect(secondRes.status).toBe(429);
    const body = (await secondRes.json()) as { code: string };
    expect(body.code).toBe("BUSY");

    const firstRes = await first;
    await firstRes.text();
  });

  it("latches early-stop cancellation when cancelled in starting state", () => {
    const jobManager = new JobManager({ maxConcurrentJobs: 2 });
    const handle = jobManager.tryAcquire({
      id: "job-early-stop",
      sourceId: "local-dev",
      sourceType: "local",
      sourceFeature: null,
      profileId: "example",
      providerInstanceId: "mock",
      sessionId: null,
      maxDurationMs: 10_000,
    });

    expect(handle).not.toBeNull();
    expect(jobManager.cancel("job-early-stop")).toBe(true);
    expect(handle!.signal.aborted).toBe(true);

    handle!.finish("cancelled");
    expect(jobManager.activeCount).toBe(0);
    jobManager.shutdown();
  });
});
