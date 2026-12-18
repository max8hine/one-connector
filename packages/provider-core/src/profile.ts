import fs from "node:fs";
import path from "node:path";

export interface ResolvedProfile {
  readonly dir: string;
  readonly agentsPath?: string;
  readonly settingsPath?: string;
  readonly allowSystemContext: boolean;
}

export class ProfileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileNotFoundError";
  }
}

/**
 * Resolves the single global profile directory enforced across all projects.
 */
export function resolveGlobalProfile(profileDir: string): ResolvedProfile {
  const resolvedDir = path.resolve(profileDir);

  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new ProfileNotFoundError(`Global profile directory not found: ${resolvedDir}`);
  }

  const agentsCandidate = path.join(resolvedDir, "AGENTS.md");
  const settingsCandidate = path.join(resolvedDir, "agy-settings.json");

  return {
    dir: resolvedDir,
    agentsPath: fs.existsSync(agentsCandidate) ? agentsCandidate : undefined,
    settingsPath: fs.existsSync(settingsCandidate) ? settingsCandidate : undefined,
    allowSystemContext: false,
  };
}
