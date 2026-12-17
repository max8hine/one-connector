import fs from "node:fs";
import path from "node:path";
import type { ProfileId } from "@one-connector/contracts";

export const GLOBAL_PROFILE_ID: ProfileId = "global";

export interface ResolvedProfile {
  readonly profileId: ProfileId;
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
    profileId: GLOBAL_PROFILE_ID,
    dir: resolvedDir,
    agentsPath: fs.existsSync(agentsCandidate) ? agentsCandidate : undefined,
    settingsPath: fs.existsSync(settingsCandidate) ? settingsCandidate : undefined,
    allowSystemContext: false,
  };
}
