import fs from "node:fs";
import path from "node:path";
import { ProfileIdSchema, type ProfileId } from "@one-connector/contracts";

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

export function resolveProfile(profilesRoot: string, rawProfileId: string): ResolvedProfile {
  const parsed = ProfileIdSchema.safeParse(rawProfileId);
  if (!parsed.success) {
    throw new ProfileNotFoundError(`Invalid profileId: ${rawProfileId}`);
  }

  const profileId = parsed.data;
  const resolvedRoot = path.resolve(profilesRoot);
  const candidateDir = path.resolve(resolvedRoot, profileId);

  if (!candidateDir.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new ProfileNotFoundError(`Profile path escapes root: ${profileId}`);
  }

  if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) {
    throw new ProfileNotFoundError(`Profile directory not found: ${profileId}`);
  }

  const agentsCandidate = path.join(candidateDir, "AGENTS.md");
  const settingsCandidate = path.join(candidateDir, "agy-settings.json");

  return {
    profileId,
    dir: candidateDir,
    agentsPath: fs.existsSync(agentsCandidate) ? agentsCandidate : undefined,
    settingsPath: fs.existsSync(settingsCandidate) ? settingsCandidate : undefined,
    allowSystemContext: false,
  };
}
