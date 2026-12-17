import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);

if (args[0] === "tunnel") {
  const child = spawn(
    process.execPath,
    [
      "--env-file-if-exists=.env",
      path.join(repoRoot, "scripts", "start-tunnel.ts"),
      ...args.slice(1),
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
      env: process.env,
    },
  );
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("exit", (code) => process.exit(code ?? 0));
} else {
  const webDistIndex = path.join(repoRoot, "apps", "web", "dist", "index.html");
  if (!fs.existsSync(webDistIndex)) {
    console.log("[one-connector] Building monitoring dashboard (apps/web)...");
    execFileSync("pnpm", ["--filter", "@one-connector/web", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }

  const child = spawn("pnpm", ["--filter", "@one-connector/connector", "start", ...args], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  process.on("SIGINT", () => child.kill("SIGINT"));
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("exit", (code) => process.exit(code ?? 0));
}
