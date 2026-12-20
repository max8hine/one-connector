import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProviderCapabilities, ProviderStatusSnapshot } from "@one-connector/contracts";
import {
  AsyncEventQueue,
  appendTail,
  buildCleanChildEnv,
  resolveExecutableOnPath,
  terminateProcessGroup,
  type ProviderDriver,
  type ProviderTurnEvent,
  type ProviderTurnInput,
} from "@one-connector/provider-core";
import { ClaudeStreamParser, classifyClaudeErrorCode } from "./ndjsonParser.ts";

const MAX_SYSTEM_PROMPT_CHARS = 16_000;

export const ClaudeCodeDriverConfigSchema = z.object({
  binaryPath: z.string().min(1).optional(),
  defaultModel: z.string().min(1).optional(),
  extraArgs: z.array(z.string()).default([]),
});

export type ClaudeCodeDriverConfig = z.infer<typeof ClaudeCodeDriverConfigSchema>;

const CLAUDE_CODE_CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  sessionResume: true,
  systemPromptFlag: false,
  compaction: false,
};

export interface BuildClaudePrintArgsInput {
  readonly wrappedPrompt: string;
  readonly model?: string;
  readonly providerConversationId?: string;
  readonly systemPrompt?: string;
  readonly extraArgs?: readonly string[];
}

/**
 * Builds the official headless `claude -p` argument list with all tools, MCP
 * servers, and user/project settings disabled so OneConnector's profile rules
 * remain strictly enforced.
 */
export function buildClaudePrintArgs(input: BuildClaudePrintArgsInput): string[] {
  const args: string[] = [
    "-p",
    input.wrappedPrompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--strict-mcp-config",
    "--tools",
    "",
    "--setting-sources",
    "",
    "--permission-mode",
    "dontAsk",
  ];

  if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
    args.push(
      "--append-system-prompt",
      input.systemPrompt.trim().slice(0, MAX_SYSTEM_PROMPT_CHARS),
    );
  }
  if (input.model) {
    args.push("--model", input.model);
  }
  if (input.providerConversationId) {
    args.push("--resume", input.providerConversationId);
  }
  if (input.extraArgs && input.extraArgs.length > 0) {
    args.push(...input.extraArgs);
  }

  return args;
}

function readProfileAgentsPrompt(profileDir: string): string | undefined {
  const agentsPath = path.join(profileDir, "AGENTS.md");
  try {
    if (fs.existsSync(agentsPath) && fs.statSync(agentsPath).isFile()) {
      const content = fs.readFileSync(agentsPath, "utf8").trim();
      return content.length > 0 ? content.slice(0, MAX_SYSTEM_PROMPT_CHARS) : undefined;
    }
  } catch {
    // Best-effort profile rules loading.
  }
  return undefined;
}

function looksLikeClaudeAuthError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("not logged in") ||
    lower.includes("please run /login") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication required")
  );
}

export const claudeCodeProviderDriver: ProviderDriver<ClaudeCodeDriverConfig> = {
  driverKind: "claude-code",
  configSchema: ClaudeCodeDriverConfigSchema,
  defaultConfig: () => ({ extraArgs: [] }),

  create({ instanceId, envOverrides, defaultModel, config }) {
    const configuredBinary = config.binaryPath ?? "claude";
    const resolvedModel = config.defaultModel ?? defaultModel;

    const passiveCheck = async (): Promise<ProviderStatusSnapshot> => {
      const childEnv = buildCleanChildEnv({ envOverrides });
      const claudePath = resolveExecutableOnPath(configuredBinary, childEnv.PATH);
      const nodePath = resolveExecutableOnPath("node", childEnv.PATH);

      if (!claudePath) {
        return {
          instanceId,
          driverKind: "claude-code",
          status: "unavailable",
          capabilities: CLAUDE_CODE_CAPABILITIES,
          checkedAt: new Date().toISOString(),
          detail: `Claude Code binary not found or not executable: ${configuredBinary}`,
        };
      }

      if (!nodePath) {
        return {
          instanceId,
          driverKind: "claude-code",
          status: "degraded",
          capabilities: CLAUDE_CODE_CAPABILITIES,
          checkedAt: new Date().toISOString(),
          binaryPath: claudePath,
          detail: "node binary not resolvable on service PATH",
        };
      }

      return {
        instanceId,
        driverKind: "claude-code",
        status: "ready",
        capabilities: CLAUDE_CODE_CAPABILITIES,
        checkedAt: new Date().toISOString(),
        binaryPath: claudePath,
      };
    };

    const streamTurn = (input: ProviderTurnInput): AsyncIterable<ProviderTurnEvent> => {
      const queue = new AsyncEventQueue<ProviderTurnEvent>();
      const childEnv = buildCleanChildEnv({ envOverrides });
      const claudePath = resolveExecutableOnPath(configuredBinary, childEnv.PATH);

      if (!claudePath) {
        queue.push({
          type: "error",
          code: "PROVIDER_ERROR",
          message: `Claude Code binary not found or not executable: ${configuredBinary}`,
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

      const args = buildClaudePrintArgs({
        wrappedPrompt: input.wrappedPrompt,
        model: input.model ?? resolvedModel,
        providerConversationId: input.providerConversationId,
        systemPrompt: readProfileAgentsPrompt(input.profileDir),
        extraArgs: config.extraArgs,
      });

      const child = spawn(claudePath, args, {
        cwd: input.profileDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const parser = new ClaudeStreamParser();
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
        if (input.signal.aborted) {
          killChild();
        }
      }

      const emitParsed = (events: ReturnType<ClaudeStreamParser["push"]>) => {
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
            const message = looksLikeClaudeAuthError(ev.message)
              ? "Claude Code CLI is not authenticated. Run `claude login` interactively on the host."
              : ev.message;
            queue.push({
              type: "error",
              code: input.signal.aborted ? "CANCELLED" : ev.code,
              message,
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
        if (!finished && looksLikeClaudeAuthError(stderrTail)) {
          finished = true;
          killChild();
          queue.push({
            type: "error",
            code: "PROVIDER_ERROR",
            message:
              "Claude Code CLI is not authenticated. Run `claude login` interactively on the host.",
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
          message: `Failed to spawn claude: ${err.message}`,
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
          (signal ? `claude terminated by signal ${signal}` : `claude exited with code ${code}`);
        queue.push({
          type: "error",
          code: classifyClaudeErrorCode(detail),
          message: looksLikeClaudeAuthError(detail)
            ? "Claude Code CLI is not authenticated. Run `claude login` interactively on the host."
            : detail,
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
      driverKind: "claude-code",
      capabilities: CLAUDE_CODE_CAPABILITIES,
      passiveCheck,
      activeProbe,
      streamTurn,
    };
  },
};
