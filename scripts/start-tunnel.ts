import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const webDistIndex = path.join(repoRoot, "apps", "web", "dist", "index.html");

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function isServerReady(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForServer(url: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isServerReady(url)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function openBrowser(url: string): void {
  try {
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { stdio: "ignore", detached: true });
      child.unref();
    } else if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { stdio: "ignore", detached: true });
      child.unref();
    }
  } catch {
    // Best-effort browser launch.
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const shouldOpenBrowser =
    !args.has("--no-open") && process.env.ONE_CONNECTOR_NO_OPEN !== "1" && !process.env.CI;

  const adminPort = parsePort(process.env.ADMIN_PORT, 4311);
  const tunnelName = process.env.CLOUDFLARED_TUNNEL_NAME?.trim() || "one-connector";
  const dashboardUrl = `http://127.0.0.1:${adminPort}`;
  const statusUrl = `${dashboardUrl}/admin/status`;

  if (!fs.existsSync(webDistIndex)) {
    console.log("[one-connector] Building monitoring dashboard (apps/web)...");
    execFileSync("pnpm", ["--filter", "@one-connector/web", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }

  let connectorChild: ChildProcess | null = null;
  let tunnelChild: ChildProcess | null = null;
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals | "EXIT", exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const termSignal: NodeJS.Signals = signal === "EXIT" ? "SIGTERM" : signal;
    if (tunnelChild && !tunnelChild.killed) {
      tunnelChild.kill(termSignal);
    }
    if (connectorChild && !connectorChild.killed) {
      connectorChild.kill(termSignal);
    }
    process.exit(exitCode);
  };

  process.on("SIGINT", () => shutdown("SIGINT", 0));
  process.on("SIGTERM", () => shutdown("SIGTERM", 0));

  const alreadyRunning = await isServerReady(statusUrl);
  if (alreadyRunning) {
    console.log(`[one-connector] Reusing running connector & dashboard at ${dashboardUrl}`);
  } else {
    console.log("[one-connector] Starting connector server & monitoring dashboard...");
    connectorChild = spawn("pnpm", ["--filter", "@one-connector/connector", "start"], {
      cwd: repoRoot,
      stdio: "inherit",
      env: process.env,
    });

    connectorChild.on("exit", (code) => {
      if (!shuttingDown) {
        console.error(`[one-connector] Connector exited unexpectedly (code ${code ?? "null"})`);
        shutdown("EXIT", code ?? 1);
      }
    });

    const ready = await waitForServer(statusUrl);
    if (!ready) {
      console.error(`[one-connector] Timed out waiting for dashboard at ${statusUrl}`);
      shutdown("EXIT", 1);
      return;
    }
  }

  console.log(`[one-connector] Live Dashboard (logs & sessions): ${dashboardUrl}`);
  if (shouldOpenBrowser) {
    openBrowser(dashboardUrl);
  }

  console.log(`[one-connector] Starting Cloudflare Tunnel "${tunnelName}"...`);
  tunnelChild = spawn("cf", ["tunnels", "run", tunnelName], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });

  tunnelChild.on("error", (err) => {
    console.error(`[one-connector] Failed to launch cf tunnels run: ${err.message}`);
    shutdown("EXIT", 1);
  });

  tunnelChild.on("exit", (code) => {
    if (!shuttingDown) {
      shutdown("EXIT", code ?? 0);
    }
  });
}

await main();
