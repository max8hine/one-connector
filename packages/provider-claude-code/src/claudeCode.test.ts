import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { buildClaudePrintArgs, claudeCodeProviderDriver } from "./driver.ts";
import { ClaudeStreamParser } from "./ndjsonParser.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockClaude(scriptBody: string): { binPath: string; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-claude-test-"));
  tmpDirs.push(tmpDir);
  const binPath = path.join(tmpDir, "mock-claude");
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return { binPath, tmpDir };
}

describe("ClaudeStreamParser", () => {
  it("streams partial deltas and suppresses duplicate summary assistant text", () => {
    const parser = new ClaudeStreamParser();
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-123" }),
      JSON.stringify({
        type: "stream_event",
        session_id: "sess-123",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "sess-123",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "world!" } },
      }),
      JSON.stringify({
        type: "assistant",
        session_id: "sess-123",
        message: { role: "assistant", content: [{ type: "text", text: "Hello world!" }] },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "sess-123",
        result: "Hello world!",
        usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
      }),
    ];

    const events = parser.push(lines.join("\n") + "\n");
    expect(events).toEqual([
      { type: "conversation", providerConversationId: "sess-123" },
      { type: "delta", text: "Hello " },
      { type: "delta", text: "world!" },
      { type: "result_success", usage: { inputTokens: 15, outputTokens: 3 } },
    ]);
  });

  it("falls back to assistant text when no partial deltas are emitted", () => {
    const parser = new ClaudeStreamParser();
    const events = parser.push(
      [
        JSON.stringify({
          type: "assistant",
          session_id: "sess-456",
          message: { role: "assistant", content: [{ type: "text", text: "Complete reply" }] },
        }),
        JSON.stringify({ type: "result", subtype: "success", is_error: false }),
      ].join("\n") + "\n",
    );

    expect(events).toEqual([
      { type: "conversation", providerConversationId: "sess-456" },
      { type: "delta", text: "Complete reply" },
      { type: "result_success", usage: undefined },
    ]);
  });

  it("classifies session errors and auth errors cleanly", () => {
    const parser = new ClaudeStreamParser();
    const events = parser.push(
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "No conversation found with session ID",
      }) + "\n",
    );
    expect(events).toEqual([
      {
        type: "result_error",
        code: "SESSION_EXPIRED",
        message: "No conversation found with session ID",
      },
    ]);
  });
});

describe("buildClaudePrintArgs", () => {
  it("disables tools, MCP servers, and setting sources while forwarding model, resume, and profile prompt", () => {
    const args = buildClaudePrintArgs({
      wrappedPrompt: "Hello",
      model: "claude-sonnet-4-5",
      providerConversationId: "sess-abc",
      systemPrompt: "Be concise.",
    });

    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--tools");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--setting-sources");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-4-5");
    expect(args[args.indexOf("--resume") + 1]).toBe("sess-abc");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("Be concise.");
  });
});

describe("claudeCodeProviderDriver (mocked claude binary)", () => {
  it("streams deltas, passes locked flags, forwards per-turn model, and honors envOverrides.HOME", async () => {
    const { binPath, tmpDir } = createMockClaude(`
      const fs = require("node:fs");
      const path = require("node:path");
      fs.writeFileSync(
        path.join(process.cwd(), "captured.json"),
        JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME }),
      );
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sess-1" }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hi from Claude" } }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        usage: { input_tokens: 12, output_tokens: 4 }
      }) + "\\n");
    `);

    const isolatedHome = path.join(tmpDir, "claude-home");
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "Stay safe.");

    const instance = claudeCodeProviderDriver.create({
      instanceId: "claude-code",
      timeoutMs: 5_000,
      envOverrides: { HOME: isolatedHome },
      defaultModel: "claude-sonnet-4-5",
      config: { binaryPath: binPath, extraArgs: [] },
    });

    const events = [];
    for await (const ev of instance.streamTurn({
      wrappedPrompt: "Ping",
      profileDir: tmpDir,
      model: "claude-opus-4-6",
      timeoutMs: 5_000,
      maxOutputChars: 1_000,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: "conversation", providerConversationId: "claude-sess-1" },
      { type: "delta", text: "Hi from Claude" },
      {
        type: "done",
        usage: { inputTokens: 12, outputTokens: 4 },
        exitCode: 0,
        stderrTail: undefined,
      },
    ]);

    const captured = JSON.parse(fs.readFileSync(path.join(tmpDir, "captured.json"), "utf8")) as {
      argv: string[];
      home: string;
    };
    expect(captured.home).toBe(isolatedHome);
    expect(captured.argv[captured.argv.indexOf("--model") + 1]).toBe("claude-opus-4-6");
    expect(captured.argv[captured.argv.indexOf("--append-system-prompt") + 1]).toBe("Stay safe.");
  });

  it("reports friendly authentication error when stderr mentions /login", async () => {
    const { binPath, tmpDir } = createMockClaude(`
      process.stderr.write("Not logged in. Please run /login\\n");
      process.exit(1);
    `);

    const instance = claudeCodeProviderDriver.create({
      instanceId: "claude-code",
      timeoutMs: 5_000,
      config: { binaryPath: binPath, extraArgs: [] },
    });

    const events = [];
    for await (const ev of instance.streamTurn({
      wrappedPrompt: "Ping",
      profileDir: tmpDir,
      timeoutMs: 5_000,
      maxOutputChars: 1_000,
      signal: new AbortController().signal,
    })) {
      events.push(ev);
    }

    expect(events[0]?.type).toBe("error");
    if (events[0]?.type === "error") {
      expect(events[0].message).toContain("claude login");
    }
  });
});
