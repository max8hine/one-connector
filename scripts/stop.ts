import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const pidPath = path.join(repoRoot, "data", "connector.pid");

function stopPid(pid: number, label: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, "SIGTERM");
    console.log(`[stop] Sent SIGTERM to ${label} (pid ${pid})`);
    return true;
  } catch {
    return false;
  }
}

let stoppedAny = false;

// 1. Stop connector via PID file if present.
if (fs.existsSync(pidPath)) {
  const raw = fs.readFileSync(pidPath, "utf8").trim();
  const pid = Number.parseInt(raw, 10);
  if (stopPid(pid, "one-connector")) {
    stoppedAny = true;
  } else {
    try {
      fs.unlinkSync(pidPath);
    } catch {
      // Ignore stale PID cleanup error.
    }
  }
}

// 2. Stop any matching `cf tunnels run` / `cloudflared` tunnel process.
if (process.platform !== "win32") {
  for (const pattern of ["cf tunnels run", "cloudflared.*--token"]) {
    try {
      const out = execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim();
      for (const line of out.split("\n")) {
        const pid = Number.parseInt(line.trim(), 10);
        if (pid !== process.pid && stopPid(pid, `tunnel (${pattern})`)) {
          stoppedAny = true;
        }
      }
    } catch {
      // pgrep exits 1 when no process matches.
    }
  }
}

if (!stoppedAny) {
  console.log("[stop] No running one-connector or tunnel processes found.");
}
