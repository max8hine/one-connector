import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { antigravityProviderDriver } from "@one-connector/provider-antigravity";
import { claudeCodeProviderDriver } from "@one-connector/provider-claude-code";
import { ProviderRegistry, mockProviderDriver } from "@one-connector/provider-core";
import { ollamaTtsProviderDriver } from "@one-connector/provider-tts";
import { createAdminApp } from "./adminServer.ts";
import { AlertService } from "./alerting.ts";
import { AuthService } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { ConnectorDatabase } from "./db.ts";
import { JobManager } from "./jobManager.ts";
import { SecurityGuard } from "./security/securityGuard.ts";
import { deleteProviderConversations } from "./sessionHelpers.ts";
import { TtsConcurrencyPool } from "./ttsExecution.ts";
import { createTunnelApp } from "./tunnelServer.ts";

const PRUNE_INTERVAL_MS = 3_600_000;

async function main() {
  const config = loadConfig();
  const startedAtMs = Date.now();

  const db = new ConnectorDatabase(config.dbPath);
  const reconciledTurns = db.reconcileInterruptedTurns();
  if (reconciledTurns > 0) {
    console.log(`[one-connector] Reconciled ${reconciledTurns} interrupted turn(s) on startup`);
  }
  const initialExpired = db.pruneExpired(config.logRetentionDays, config.sessionTtlDays);

  if (config.agyHome) {
    fs.mkdirSync(config.agyHome, { recursive: true });
    console.log(`[one-connector] Using isolated AGY_HOME at ${config.agyHome}`);
  }

  const registry = new ProviderRegistry();
  registry.registerDriver(antigravityProviderDriver);
  registry.registerInstance({
    instanceId: "antigravity",
    driverKind: "antigravity",
    timeoutMs: config.defaultTurnTimeoutMs,
    envOverrides: config.agyHome ? { HOME: config.agyHome } : undefined,
    defaultModel: config.agyDefaultModel,
    config: {
      binaryPath: config.agyBinaryPath,
      defaultModel: config.agyDefaultModel,
      effort: config.agyEffort,
      extraArgs: [],
    },
  });

  if (config.enableClaudeProvider) {
    if (config.claudeHome) {
      fs.mkdirSync(config.claudeHome, { recursive: true });
      console.log(`[one-connector] Using isolated CLAUDE_HOME at ${config.claudeHome}`);
    }
    registry.registerDriver(claudeCodeProviderDriver);
    registry.registerInstance({
      instanceId: "claude-code",
      driverKind: "claude-code",
      timeoutMs: config.defaultTurnTimeoutMs,
      envOverrides: config.claudeHome ? { HOME: config.claudeHome } : undefined,
      defaultModel: config.claudeDefaultModel,
      config: {
        binaryPath: config.claudeBinaryPath,
        defaultModel: config.claudeDefaultModel,
        extraArgs: [],
      },
    });
  }

  if (config.enableTtsProvider) {
    registry.registerDriver(ollamaTtsProviderDriver);
    registry.registerInstance({
      instanceId: "tts",
      driverKind: "tts",
      timeoutMs: config.ttsTimeoutMs ?? 30_000,
      config: {
        baseUrl: config.ollamaBaseUrl,
        model: config.ollamaTtsModel,
        defaultVoice: config.ttsDefaultVoice,
        voiceAliases: config.ttsVoiceAliasMap,
      },
    });
  }

  if (config.enableMockProvider) {
    registry.registerDriver(mockProviderDriver);
    registry.registerInstance({
      instanceId: "mock",
      driverKind: "mock",
      timeoutMs: config.defaultTurnTimeoutMs,
      config: { chunkDelayMs: 15 },
    });
  }

  await registry.refreshPassiveSnapshots();

  if (initialExpired.length > 0) {
    void deleteProviderConversations(registry, initialExpired);
  }

  const jobManager = new JobManager({
    maxConcurrentJobs: config.maxConcurrentJobs,
  });
  const ttsConcurrencyPool = new TtsConcurrencyPool(config.ttsMaxConcurrentJobs);

  const alertService = new AlertService({
    config: config.alerts,
  });
  const detachAlerts = alertService.attachJobManager(jobManager);
  for (const snapshot of registry.getCachedSnapshots()) {
    void alertService.notifyProviderStatus(snapshot);
  }
  if (alertService.enabled) {
    const status = alertService.getStatus();
    console.log(
      `[one-connector] Alerting   enabled (${status.format} -> ${status.webhookHost ?? "webhook"})`,
    );
  }

  const pruneTimer = setInterval(() => {
    const expired = db.pruneExpired(
      config.logRetentionDays,
      config.sessionTtlDays,
      jobManager.getActiveSessionIds(),
    );
    if (expired.length > 0) {
      void deleteProviderConversations(registry, expired);
    }
  }, PRUNE_INTERVAL_MS);
  pruneTimer.unref();

  const securityGuard = new SecurityGuard({
    db,
    jobManager,
    config: config.security,
  });

  const auth = new AuthService({
    localApiKey: config.localApiKey,
    tunnelApiKey: config.tunnelApiKey,
    cfAccessTeamDomain: config.cfAccessTeamDomain,
    cfAccessAud: config.cfAccessAud,
    sourceMap: config.sourceMap,
  });

  const tunnelApp = createTunnelApp({
    config,
    db,
    registry,
    jobManager,
    auth,
    securityGuard,
    ttsConcurrencyPool,
    startedAtMs,
  });

  const adminApp = createAdminApp({
    config,
    db,
    registry,
    jobManager,
    securityGuard,
    alertService,
    startedAtMs,
  });

  const tunnelServer = serve({
    fetch: tunnelApp.fetch,
    hostname: "127.0.0.1",
    port: config.tunnelPort,
  });

  const adminServer = serve({
    fetch: adminApp.fetch,
    hostname: "127.0.0.1",
    port: config.adminPort,
  });

  console.log(`[one-connector] Tunnel API listening on http://127.0.0.1:${config.tunnelPort}`);
  console.log(`[one-connector] Admin API  listening on http://127.0.0.1:${config.adminPort}`);
  if (fs.existsSync(path.join(config.webDistDir, "index.html"))) {
    console.log(`[one-connector] Dashboard  available at http://127.0.0.1:${config.adminPort}`);
  }

  const pidPath = path.join(path.dirname(config.dbPath), "connector.pid");
  if (config.dbPath !== ":memory:") {
    fs.writeFileSync(pidPath, String(process.pid), "utf8");
  }

  const cleanupPid = () => {
    try {
      if (
        fs.existsSync(pidPath) &&
        fs.readFileSync(pidPath, "utf8").trim() === String(process.pid)
      ) {
        fs.unlinkSync(pidPath);
      }
    } catch {
      // Best-effort cleanup.
    }
  };

  const shutdown = (signal: string) => {
    console.log(`[one-connector] Received ${signal}, shutting down...`);
    clearInterval(pruneTimer);
    detachAlerts();
    ttsConcurrencyPool.shutdown();
    jobManager.shutdown();
    tunnelServer.close();
    adminServer.close();
    db.close();
    cleanupPid();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

await main();
