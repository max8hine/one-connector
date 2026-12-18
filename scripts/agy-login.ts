import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const agyBinary = process.env.AGY_BINARY_PATH?.trim() || "agy";
const rawAgyHome = process.env.AGY_HOME?.trim() || "./data/agy-home";
const agyHome = path.resolve(repoRoot, rawAgyHome);

fs.mkdirSync(agyHome, { recursive: true });
console.log(`[one-connector] Logging into isolated AGY_HOME: ${agyHome}`);

const child = spawn(agyBinary, ["login"], {
  cwd: repoRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    HOME: agyHome,
  },
});

child.on("error", (err) => {
  console.error(`[one-connector] Failed to run "${agyBinary} login": ${err.message}`);
  process.exit(1);
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
