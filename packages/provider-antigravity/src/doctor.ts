import fs from "node:fs";
import path from "node:path";
import { resolveGlobalProfile, wrapUntrustedPrompt } from "@one-connector/provider-core";
import { AgyEffortSchema, antigravityProviderDriver } from "./driver.ts";

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const profilesDir = process.env.PROFILES_DIR
    ? path.resolve(repoRoot, process.env.PROFILES_DIR)
    : path.join(repoRoot, "profiles");
  const agyHome = process.env.AGY_HOME?.trim()
    ? path.resolve(repoRoot, process.env.AGY_HOME.trim())
    : undefined;
  const rawEffort = process.env.AGY_EFFORT?.trim() || undefined;
  const effort = rawEffort ? AgyEffortSchema.parse(rawEffort) : undefined;

  if (agyHome) {
    fs.mkdirSync(agyHome, { recursive: true });
    console.log(`[doctor:antigravity] Using isolated AGY_HOME: ${agyHome}`);
  }

  console.log(`[doctor:antigravity] Checking global profile in ${profilesDir}...`);
  const profile = resolveGlobalProfile(profilesDir);

  const instance = antigravityProviderDriver.create({
    instanceId: "antigravity",
    timeoutMs: 30_000,
    envOverrides: agyHome ? { HOME: agyHome } : undefined,
    defaultModel: process.env.AGY_DEFAULT_MODEL || undefined,
    config: {
      binaryPath: process.env.AGY_BINARY_PATH || undefined,
      effort,
      extraArgs: [],
    },
  });

  const passive = await instance.passiveCheck();
  console.log("[doctor:antigravity] Passive check:", JSON.stringify(passive, null, 2));
  if (passive.status === "unavailable") {
    process.exitCode = 1;
    return;
  }

  console.log("[doctor:antigravity] Running minimal live turn with isolated env & cwd...");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  timeout.unref();

  let output = "";
  let conversationId: string | undefined;
  let failed = false;

  for await (const event of instance.streamTurn({
    wrappedPrompt: wrapUntrustedPrompt("Reply with the single word OK."),
    profileDir: profile.dir,
    settingsPath: profile.settingsPath,
    timeoutMs: 30_000,
    maxOutputChars: 4_000,
    signal: controller.signal,
  })) {
    if (event.type === "conversation") {
      conversationId = event.providerConversationId;
    } else if (event.type === "delta") {
      output += event.text;
    } else if (event.type === "error") {
      failed = true;
      console.error("[doctor:antigravity] Turn error:", event.code, event.message);
      if (event.stderrTail) {
        console.error("[doctor:antigravity] stderr tail:\n", event.stderrTail);
      }
    } else if (event.type === "done") {
      console.log("[doctor:antigravity] Turn completed.", {
        conversationId,
        usage: event.usage,
        outputPreview: output.trim().slice(0, 120),
      });
    }
  }

  clearTimeout(timeout);
  if (failed || output.trim().length === 0) {
    process.exitCode = 1;
  }
}

await main();
