import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProviderCapabilities, ProviderStatusSnapshot } from "@one-connector/contracts";
import {
  buildCleanChildEnv,
  terminateProcessGroup,
  type ProviderDriver,
  type ProviderTurnEvent,
  type ProviderTurnInput,
} from "@one-connector/provider-core";
import { AgyStreamParser, classifyProviderErrorCode } from "./ndjsonParser.ts";

const STDERR_TAIL_MAX_CHARS = 4_096;

export const AntigravityDriverConfigSchema = z.object({
  binaryPath: z.string().min(1).optional(),
  defaultModel: z.string().min(1).optional(),
  extraArgs: z.array(z.string()).default([]),
});

export type AntigravityDriverConfig = z.infer<typeof AntigravityDriverConfigSchema>;

const ANTIGRAVITY_CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  sessionResume: true,
  systemPromptFlag: false,
  compaction: false,
};

function resolveExecutableOnPath(command: string, pathEnv: string | undefined): string | undefined {
  if (command.includes(path.sep) || command.startsWith(".")) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return path.resolve(command);
    } catch {
      return undefined;
    }
  }

  if (!pathEnv) return undefined;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching.
    }
  }
  return undefined;
}

function appendTail(current: string, chunk: string, maxChars = STDERR_TAIL_MAX_CHARS): string {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  push(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      waiter?.({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.#items.length > 0) {
          const item = this.#items.shift()!;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise((resolve) => {
          this.#waiters.push(resolve);
        });
      },
    };
  }
}

export const antigravityProviderDriver: ProviderDriver<AntigravityDriverConfig> = {
  driverKind: "antigravity",
  configSchema: AntigravityDriverConfigSchema,
  defaultConfig: () => ({ extraArgs: [] }),

  create({ instanceId, envOverrides, defaultModel, config }) {
    const configuredBinary = config.binaryPath ?? "agy";
    const resolvedModel = config.defaultModel ?? defaultModel;

    const passiveCheck = async (): Promise<ProviderStatusSnapshot> => {
      const childEnv = buildCleanChildEnv({ envOverrides });
      const agyPath = resolveExecutableOnPath(configuredBinary, childEnv.PATH);
      const nodePath = resolveExecutableOnPath("node", childEnv.PATH);

      if (!agyPath) {
        return {
          instanceId,
          driverKind: "antigravity",
          status: "unavailable",
          capabilities: ANTIGRAVITY_CAPABILITIES,
          checkedAt: new Date().toISOString(),
          detail: `Antigravity binary not found or not executable: ${configuredBinary}`,
        };
      }

      if (!nodePath) {
        return {
          instanceId,
          driverKind: "antigravity",
          status: "degraded",
          capabilities: ANTIGRAVITY_CAPABILITIES,
          checkedAt: new Date().toISOString(),
          binaryPath: agyPath,
          detail: "node binary not resolvable on service PATH",
        };
      }

      return {
        instanceId,
        driverKind: "antigravity",
        status: "ready",
        capabilities: ANTIGRAVITY_CAPABILITIES,
        checkedAt: new Date().toISOString(),
        binaryPath: agyPath,
      };
    };

    const streamTurn = (input: ProviderTurnInput): AsyncIterable<ProviderTurnEvent> => {
      const queue = new AsyncEventQueue<ProviderTurnEvent>();
      const childEnv = buildCleanChildEnv({ envOverrides });
      const agyPath = resolveExecutableOnPath(configuredBinary, childEnv.PATH);

      if (!agyPath) {
        queue.push({
          type: "error",
          code: "PROVIDER_ERROR",
          message: `Antigravity binary not found or not executable: ${configuredBinary}`,
        });
        queue.close();
        return queue;
      }

      if (input.signal.aborted) {
        queue.push({
          type: "error",
          code: "CANCELLED",
          message: "Turn cancelled before process start",
        });
        queue.close();
        return queue;
      }

      const timeoutSeconds = Math.max(1, Math.ceil(input.timeoutMs / 1_000));
      const args: string[] = [
        "-p",
        input.wrappedPrompt,
        "--output-format",
        "stream-json",
        "--sandbox",
        "--disable-slash-commands",
        "--print-timeout",
        `${timeoutSeconds}s`,
      ];

      if (input.settingsPath) {
        args.push("--settings", input.settingsPath);
      }
      if (resolvedModel) {
        args.push("--model", resolvedModel);
      }
      if (input.providerConversationId) {
        args.push("--conversation", input.providerConversationId);
      }
      if (config.extraArgs.length > 0) {
        args.push(...config.extraArgs);
      }

      const child = spawn(agyPath, args, {
        cwd: input.profileDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const parser = new AgyStreamParser();
      let stderrTail = "";
      let totalOutputChars = 0;
      let finished = false;
      let cancelEscalation: (() => void) | undefined;

      const killChild = () => {
        if (child.pid && !cancelEscalation) {
          cancelEscalation = terminateProcessGroup(child.pid, 3_000);
        }
      };

      const onAbort = () => {
        killChild();
      };

      input.signal.addEventListener("abort", onAbort, { once: true });

      if (child.pid) {
        input.onPid?.(child.pid);
        // Early-stop gating: if abort raced with spawn, terminate immediately.
        if (input.signal.aborted) {
          killChild();
        }
      }

      const emitParsed = (events: ReturnType<AgyStreamParser["push"]>) => {
        for (const ev of events) {
          if (finished) return;
          if (ev.type === "conversation") {
            queue.push(ev);
          } else if (ev.type === "delta") {
            totalOutputChars += ev.text.length;
            if (totalOutputChars > input.maxOutputChars) {
              finished = true;
              killChild();
              queue.push({
                type: "error",
                code: "PROVIDER_ERROR",
                message: `Provider output exceeded limit (${input.maxOutputChars} chars)`,
                stderrTail: stderrTail || undefined,
              });
              queue.close();
              return;
            }
            queue.push(ev);
          } else if (ev.type === "result_success") {
            finished = true;
            queue.push({
              type: "done",
              usage: ev.usage,
              exitCode: 0,
              stderrTail: stderrTail || undefined,
            });
            queue.close();
            return;
          } else if (ev.type === "result_error") {
            finished = true;
            queue.push({
              type: "error",
              code: ev.code,
              message: ev.message,
              stderrTail: stderrTail || undefined,
            });
            queue.close();
            return;
          }
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        emitParsed(parser.push(chunk));
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrTail = appendTail(stderrTail, chunk);
        if (
          !finished &&
          (stderrTail.includes("Authentication required") ||
            stderrTail.includes("paste the authorization code"))
        ) {
          finished = true;
          killChild();
          queue.push({
            type: "error",
            code: "PROVIDER_ERROR",
            message:
              "Antigravity CLI is not authenticated. Run `agy login` interactively on the host.",
            stderrTail,
          });
          queue.close();
        }
      });

      child.on("error", (err) => {
        input.signal.removeEventListener("abort", onAbort);
        cancelEscalation?.();
        if (finished) return;
        finished = true;
        queue.push({
          type: "error",
          code: "PROVIDER_ERROR",
          message: `Failed to spawn agy: ${err.message}`,
          stderrTail: stderrTail || undefined,
        });
        queue.close();
      });

      child.on("close", (code, signal) => {
        input.signal.removeEventListener("abort", onAbort);
        cancelEscalation?.();

        if (!finished) {
          emitParsed(parser.flush());
        }
        if (finished) return;
        finished = true;

        if (input.signal.aborted) {
          queue.push({
            type: "error",
            code: "CANCELLED",
            message: "Turn cancelled",
            exitCode: code ?? undefined,
            stderrTail: stderrTail || undefined,
          });
          queue.close();
          return;
        }

        if (code === 0 && !signal) {
          queue.push({
            type: "done",
            exitCode: 0,
            stderrTail: stderrTail || undefined,
          });
          queue.close();
          return;
        }

        const detail =
          stderrTail.trim() ||
          (signal ? `agy terminated by signal ${signal}` : `agy exited with code ${code}`);
        queue.push({
          type: "error",
          code: classifyProviderErrorCode(detail),
          message: detail,
          exitCode: code ?? undefined,
          stderrTail: stderrTail || undefined,
        });
        queue.close();
      });

      return queue;
    };

    const activeProbe = async (profileDir: string): Promise<ProviderStatusSnapshot> => {
      const passive = await passiveCheck();
      if (passive.status === "unavailable") {
        return passive;
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20_000);
      timeout.unref();

      try {
        let lastError: string | undefined;
        for await (const event of streamTurn({
          wrappedPrompt: "Reply with the single word OK.",
          profileDir,
          timeoutMs: 20_000,
          maxOutputChars: 2_000,
          signal: controller.signal,
        })) {
          if (event.type === "error") {
            lastError = event.message;
          }
        }

        if (lastError) {
          return {
            ...passive,
            status: "degraded",
            checkedAt: new Date().toISOString(),
            detail: lastError,
          };
        }

        return {
          ...passive,
          status: "ready",
          checkedAt: new Date().toISOString(),
          detail: "Active probe succeeded",
        };
      } finally {
        clearTimeout(timeout);
      }
    };

    return {
      instanceId,
      driverKind: "antigravity",
      capabilities: ANTIGRAVITY_CAPABILITIES,
      passiveCheck,
      activeProbe,
      streamTurn,
    };
  },
};
