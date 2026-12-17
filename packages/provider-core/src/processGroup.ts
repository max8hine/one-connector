/**
 * Signals an entire POSIX process group (`-pid`).
 * Guards `pid <= 1` because `kill(0)` signals this server's own group and
 * `kill(-1)` signals every process owned by the current user.
 */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`kill ESRCH: not a spawned process group (${pid})`), {
      code: "ESRCH",
    });
  }

  if (process.platform === "win32") {
    process.kill(pid, signal);
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    // Fallback to direct PID if child was not spawned as a process-group leader.
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") {
      process.kill(pid, signal);
      return;
    }
    throw error;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Gracefully terminates a spawned process group with SIGINT, escalating to
 * SIGKILL after `graceMs` if the process is still alive.
 */
export function terminateProcessGroup(pid: number, graceMs = 3_000): () => void {
  try {
    signalProcessGroup(pid, "SIGINT");
  } catch {
    return () => {};
  }

  const timer = setTimeout(() => {
    try {
      signalProcessGroup(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }, graceMs);
  timer.unref();

  return () => clearTimeout(timer);
}
