const ALLOWED_HOST_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
  "TERM",
] as const;

export interface BuildCleanChildEnvOptions {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly envOverrides?: Readonly<Record<string, string>>;
}

/**
 * Constructs an allowlisted environment for CLI subprocesses so unrelated host
 * secrets (API keys, Cloudflare tokens, etc.) never leak into child processes.
 */
export function buildCleanChildEnv(
  options: BuildCleanChildEnvOptions = {},
): Record<string, string> {
  const baseEnv = options.baseEnv ?? process.env;
  const clean: Record<string, string> = {};

  for (const key of ALLOWED_HOST_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === "string" && value.length > 0) {
      clean[key] = value;
    }
  }

  if (options.envOverrides) {
    for (const [key, value] of Object.entries(options.envOverrides)) {
      clean[key] = value;
    }
  }

  return clean;
}
