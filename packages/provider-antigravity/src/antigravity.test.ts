import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { AgyStreamParser, antigravityProviderDriver, buildAgyPrintArgs } from "./index.ts";

describe("AgyStreamParser", () => {
  it("drops whitespace-only intermediate segments and handles partial NDJSON chunks", () => {
    const parser = new AgyStreamParser();

    const chunk1 =
      '{"type":"assistant","conversation_id":"conv-1","text":"   \\n\\t  "}\n{"type":"del';
    const chunk2 =
      'ta","text":"   "}\n{"type":"delta","text":"Hello"}\n{"type":"delta","text":" world"}\n';
    const chunk3 =
      '{"type":"result","status":"SUCCESS","usage":{"input_tokens":11,"output_tokens":7}}\n';

    const events = [
      ...parser.push(chunk1),
      ...parser.push(chunk2),
      ...parser.push(chunk3),
      ...parser.flush(),
    ];

    expect(events).toEqual([
      { type: "conversation", providerConversationId: "conv-1" },
      { type: "delta", text: "   Hello" },
      { type: "delta", text: " world" },
      { type: "result_success", usage: { inputTokens: 11, outputTokens: 7 } },
    ]);
  });

  it("parses real agy v1.5.29 event envelopes (init, step_update, result)", () => {
    const parser = new AgyStreamParser();
    const lines =
      [
        '{"event":"init","conversation_id":"conv-real-1","init":{"cwd":"/tmp"}}',
        '{"event":"step_update","step_update":{"conversation_id":"conv-real-1","step_index":0,"state":"DONE","step_type":"user_input"}}',
        '{"event":"step_update","step_update":{"conversation_id":"conv-real-1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"   \\n"}}',
        '{"event":"step_update","step_update":{"conversation_id":"conv-real-1","step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"\\n"}}',
        '{"event":"step_update","step_update":{"conversation_id":"conv-real-1","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}',
        '{"event":"step_update","step_update":{"conversation_id":"conv-real-1","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"\\n"}}',
        '{"event":"result","result":{"conversation_id":"conv-real-1","status":"SUCCESS","response":"OK\\n","usage":{"input_tokens":100,"output_tokens":5}}}',
      ].join("\n") + "\n";

    const events = [...parser.push(lines), ...parser.flush()];
    expect(events).toEqual([
      { type: "conversation", providerConversationId: "conv-real-1" },
      { type: "delta", text: "OK" },
      { type: "delta", text: "\n" },
      { type: "result_success", usage: { inputTokens: 100, outputTokens: 5 } },
    ]);
  });

  it("maps error results and expired conversations cleanly", () => {
    const parser = new AgyStreamParser();
    const events = parser.push(
      '{"type":"result","status":"ERROR","error":"Conversation not found: conv-old"}\n',
    );
    expect(events).toEqual([
      {
        type: "result_error",
        code: "SESSION_EXPIRED",
        message: "Conversation not found: conv-old",
      },
    ]);
  });
});

describe("antigravityProviderDriver (mocked agy binary)", () => {
  function createFakeBinary(scriptBody: string): { dir: string; binPath: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-fake-agy-"));
    const binPath = path.join(dir, "agy");
    fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
    return { dir, binPath };
  }

  it("streams deltas, suppresses whitespace-only segments, and captures conversation_id", async () => {
    const { dir, binPath } = createFakeBinary(`
      const chunks = [
        JSON.stringify({ type: "assistant", conversation_id: "conv-abc", text: "   \\n" }) + "\\n",
        JSON.stringify({ type: "delta", text: "We are " }).slice(0, 12),
        JSON.stringify({ type: "delta", text: "We are " }).slice(12) + "\\n",
        JSON.stringify({ type: "delta", text: "open daily." }) + "\\n",
        JSON.stringify({ type: "result", status: "SUCCESS", usage: { input_tokens: 20, output_tokens: 9 } }) + "\\n",
      ];
      for (const c of chunks) process.stdout.write(c);
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: binPath, extraArgs: [] },
      });

      const passive = await instance.passiveCheck();
      expect(passive.status).toBe("ready");

      const events = [];
      for await (const ev of instance.streamTurn({
        wrappedPrompt: "Opening hours?",
        profileDir: dir,
        timeoutMs: 10_000,
        maxOutputChars: 10_000,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(events).toEqual([
        { type: "conversation", providerConversationId: "conv-abc" },
        { type: "delta", text: "We are " },
        { type: "delta", text: "open daily." },
        {
          type: "done",
          usage: { inputTokens: 20, outputTokens: 9 },
          exitCode: 0,
          stderrTail: undefined,
        },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows per-turn model override over instance defaultModel", async () => {
    const capturedDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-model-override-"));
    const argsPath = path.join(capturedDir, "argv.json");
    const { dir, binPath } = createFakeBinary(`
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({ type: "result", status: "SUCCESS" }) + "\\n");
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        defaultModel: "gemini-helium-low",
        config: { binaryPath: binPath, defaultModel: "gemini-helium-low", extraArgs: [] },
      });

      const events = [];
      for await (const ev of instance.streamTurn({
        wrappedPrompt: "Hello",
        profileDir: dir,
        model: "gemini-helium-medium",
        timeoutMs: 10_000,
        maxOutputChars: 10_000,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      const argv = JSON.parse(fs.readFileSync(argsPath, "utf8")) as string[];
      const modelIdx = argv.indexOf("--model");
      expect(modelIdx).toBeGreaterThanOrEqual(0);
      expect(argv[modelIdx + 1]).toBe("gemini-helium-medium");
      expect(events.at(-1)?.type).toBe("done");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(capturedDir, { recursive: true, force: true });
    }
  });

  it("reports non-zero exit codes with stderr tail", async () => {
    const { dir, binPath } = createFakeBinary(`
      process.stderr.write("Quota exceeded for account\\n");
      process.exit(2);
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: binPath, extraArgs: [] },
      });

      const events = [];
      for await (const ev of instance.streamTurn({
        wrappedPrompt: "Hello",
        profileDir: dir,
        timeoutMs: 10_000,
        maxOutputChars: 10_000,
        signal: new AbortController().signal,
      })) {
        events.push(ev);
      }

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "error",
        code: "PROVIDER_ERROR",
        exitCode: 2,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds official agy -p print arguments and passes --settings on activeProbe", async () => {
    expect(
      buildAgyPrintArgs({
        wrappedPrompt: "Hello",
        timeoutMs: 12_500,
        settingsPath: "/tmp/profiles/agy-settings.json",
        model: "gemini-4-neon",
        effort: "none",
        providerConversationId: "conv-123",
      }),
    ).toEqual([
      "-p",
      "Hello",
      "--output-format",
      "stream-json",
      "--sandbox",
      "--disable-slash-commands",
      "--print-timeout",
      "13s",
      "--settings",
      "/tmp/profiles/agy-settings.json",
      "--model",
      "gemini-4-neon",
      "--effort",
      "none",
      "--conversation",
      "conv-123",
    ]);

    const capturedArgsDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-probe-args-"));
    const argsLogPath = path.join(capturedArgsDir, "argv.json");
    const { dir, binPath } = createFakeBinary(`
      const fs = require("node:fs");
      if (process.env.SECRET_API_TOKEN) {
        process.stderr.write("Leaked host secret env\\n");
        process.exit(3);
      }
      fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "OK" }
      }) + "\\n");
    `);
    const settingsPath = path.join(dir, "agy-settings.json");
    fs.writeFileSync(settingsPath, '{"permissions":{"deny":["Bash(*)"]}}');

    const prevSecret = process.env.SECRET_API_TOKEN;
    process.env.SECRET_API_TOKEN = "should-not-leak";
    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: binPath, extraArgs: [] },
      });

      const snapshot = await instance.activeProbe(dir);
      expect(snapshot.status).toBe("ready");

      const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
      expect(recordedArgs).toContain("-p");
      expect(recordedArgs).toContain("--sandbox");
      expect(recordedArgs).toContain("--disable-slash-commands");
      expect(recordedArgs).toContain("--settings");
      expect(recordedArgs[recordedArgs.indexOf("--settings") + 1]).toBe(settingsPath);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.SECRET_API_TOKEN;
      } else {
        process.env.SECRET_API_TOKEN = prevSecret;
      }
      fs.rmSync(capturedArgsDir, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a directory matching binaryPath as unavailable in passiveCheck", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-dir-agy-"));
    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: dir, extraArgs: [] },
      });
      const passive = await instance.passiveCheck();
      expect(passive.status).toBe("unavailable");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps interrupted result_error during signal abort to CANCELLED", async () => {
    const { dir, binPath } = createFakeBinary(`
      process.on("SIGINT", () => {
        process.stdout.write(
          JSON.stringify({ event: "error", message: "interrupted" }) + "\\n",
          () => process.exit(1),
        );
      });
      process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-ready-1" }) + "\\n");
      setInterval(() => {}, 1000);
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: binPath, extraArgs: [] },
      });

      const controller = new AbortController();
      const events = [];
      for await (const ev of instance.streamTurn({
        wrappedPrompt: "Long turn",
        profileDir: dir,
        timeoutMs: 10_000,
        maxOutputChars: 10_000,
        signal: controller.signal,
      })) {
        events.push(ev);
        if (ev.type === "conversation") {
          controller.abort();
        }
      }

      expect(events).toEqual([
        { type: "conversation", providerConversationId: "conv-ready-1" },
        expect.objectContaining({
          type: "error",
          code: "CANCELLED",
          message: "interrupted",
        }),
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invokes agy conversations clean --yes with validated, deduplicated IDs", async () => {
    const capturedDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-clean-args-"));
    const argsLogPath = path.join(capturedDir, "clean-argv.json");
    const { dir, binPath } = createFakeBinary(`
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(process.argv.slice(2)));
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        config: { binaryPath: binPath, extraArgs: [] },
      });

      await instance.deleteConversations?.([
        "6b71b18e-980f-40ff-ad47-6f193aa23f17",
        "6b71b18e-980f-40ff-ad47-6f193aa23f17",
        "--bad-flag",
        "short",
        "conv_valid_12345678",
      ]);

      const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
      expect(recordedArgs).toEqual([
        "conversations",
        "clean",
        "--yes",
        "6b71b18e-980f-40ff-ad47-6f193aa23f17",
        "conv_valid_12345678",
      ]);
    } finally {
      fs.rmSync(capturedDir, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("overrides child HOME when envOverrides.HOME is configured (AGY_HOME isolation)", async () => {
    const capturedDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-home-env-"));
    const homeLogPath = path.join(capturedDir, "home.txt");
    const customHome = path.join(capturedDir, "agy-home");
    fs.mkdirSync(customHome, { recursive: true });

    const { dir, binPath } = createFakeBinary(`
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(homeLogPath)}, process.env.HOME || "");
      process.stdout.write(JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "OK" }
      }) + "\\n");
    `);

    try {
      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        envOverrides: { HOME: customHome },
        config: { binaryPath: binPath, effort: "low", extraArgs: [] },
      });

      for await (const _ev of instance.streamTurn({
        wrappedPrompt: "Hi",
        profileDir: dir,
        timeoutMs: 10_000,
        maxOutputChars: 10_000,
        signal: new AbortController().signal,
      })) {
        // drain
      }

      expect(fs.readFileSync(homeLogPath, "utf8")).toBe(customHome);
    } finally {
      fs.rmSync(capturedDir, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
