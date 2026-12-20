import fs from "node:fs";
import path from "node:path";

export interface ResolvedProfile {
  readonly dir: string;
  readonly profileName: string;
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

function buildResolvedProfile(resolvedDir: string, profileName: string): ResolvedProfile {
  const agentsCandidate = path.join(resolvedDir, "AGENTS.md");
  const settingsCandidate = path.join(resolvedDir, "agy-settings.json");

  return {
    dir: resolvedDir,
    profileName,
    agentsPath: fs.existsSync(agentsCandidate) ? agentsCandidate : undefined,
    settingsPath: fs.existsSync(settingsCandidate) ? settingsCandidate : undefined,
    allowSystemContext: false,
  };
}

/**
 * Resolves the single global profile directory enforced across all projects.
 */
export function resolveGlobalProfile(profileDir: string): ResolvedProfile {
  const resolvedDir = path.resolve(profileDir);

  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new ProfileNotFoundError(`Global profile directory not found: ${resolvedDir}`);
  }

  return buildResolvedProfile(resolvedDir, "global");
}

/**
 * Resolves an optional per-source (or `sourceId:feature`) profile subdirectory
 * strictly confined inside `profilesDir`, falling back to `sourceId`, then to
 * the global profile when unmapped.
 * Settings files (`agy-settings.json`) always inherit from the global profile if
 * omitted in the source directory so locked-down tool permissions are preserved.
 */
export function resolveSourceProfile(
  profilesDir: string,
  sourceId: string,
  sourceProfileMap?: Readonly<Record<string, string>>,
  sourceFeature?: string | null,
): ResolvedProfile {
  const globalProfile = resolveGlobalProfile(profilesDir);
  const feature = sourceFeature?.trim();
  const featureKey = feature ? `${sourceId}:${feature}` : undefined;
  const mappedSubdir =
    sourceProfileMap && featureKey && Object.hasOwn(sourceProfileMap, featureKey)
      ? sourceProfileMap[featureKey]
      : sourceProfileMap && Object.hasOwn(sourceProfileMap, sourceId)
        ? sourceProfileMap[sourceId]
        : undefined;

  if (!mappedSubdir) {
    return globalProfile;
  }

  const normalized = path.normalize(mappedSubdir).trim();
  const resolvedCandidate = path.resolve(globalProfile.dir, normalized);
  const relative = path.relative(globalProfile.dir, resolvedCandidate);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ProfileNotFoundError(
      `Invalid profile mapping for source "${sourceId}": escapes profiles directory`,
    );
  }

  if (!fs.existsSync(resolvedCandidate) || !fs.statSync(resolvedCandidate).isDirectory()) {
    throw new ProfileNotFoundError(
      `Mapped profile directory not found for source "${sourceId}": ${normalized}`,
    );
  }

  const resolved = buildResolvedProfile(resolvedCandidate, normalized);
  return {
    ...resolved,
    settingsPath: globalProfile.settingsPath,
  };
}
