import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  AgyStreamParser,
  antigravityProviderDriver,
  buildAgyPrintArgs,
  cleanupBrainDirs,
  extractOwnedGeneratedImage,
  wrapImageGenerationPrompt,
} from "./index.ts";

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

const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00]);

describe("AgyStreamParser subagent_conversation", () => {
  it("extracts runtime-emitted subagent conversation IDs from step_type=subagent events", () => {
    const parser = new AgyStreamParser();
    const events = parser.push(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "parent-conv-1234",
          step_index: 2,
          state: "DONE",
          step_type: "subagent",
          tool_name: "invoke_subagent",
          subagent_info: {
            subagents: [
              {
                type_name: "image-generator",
                conversation_id: "subagent-conv-5678",
              },
            ],
          },
        },
      }) + "\n",
    );

    expect(events).toEqual([
      { type: "conversation", providerConversationId: "parent-conv-1234" },
      { type: "subagent_conversation", providerConversationId: "subagent-conv-5678" },
    ]);
  });
});

describe("extractOwnedGeneratedImage & cleanupBrainDirs", () => {
  it("extracts only from owned conversation dirs and ignores unowned siblings and symlinks", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-agy-brain-"));
    const brainDir = path.join(root, "brain");
    const ownedDir = path.join(brainDir, "owned-conv-1234");
    const otherDir = path.join(brainDir, "other-conv-9999");
    fs.mkdirSync(ownedDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });

    try {
      const startedAtMs = Date.now();
      const otherImg = path.join(otherDir, "secret.png");
      fs.writeFileSync(otherImg, TINY_PNG);

      // Should NOT leak unowned sibling image.
      const leaked = extractOwnedGeneratedImage({
        brainDir,
        ownedConversationIds: ["owned-conv-1234"],
        startedAtMs,
        maxBytes: 1024,
      });
      expect(leaked).toMatchObject({ ok: false, code: "NO_IMAGE_GENERATED" });

      // Symlink inside ownedDir pointing outside must be rejected.
      fs.symlinkSync(otherImg, path.join(ownedDir, "escape.png"));
      const viaSymlink = extractOwnedGeneratedImage({
        brainDir,
        ownedConversationIds: ["owned-conv-1234"],
        startedAtMs,
        maxBytes: 1024,
      });
      expect(viaSymlink).toMatchObject({ ok: false, code: "NO_IMAGE_GENERATED" });

      // Spoofed .png with invalid magic bytes must be skipped.
      fs.writeFileSync(path.join(ownedDir, "fake.png"), "not actually a png");
      const spoofed = extractOwnedGeneratedImage({
        brainDir,
        ownedConversationIds: ["owned-conv-1234"],
        startedAtMs,
        maxBytes: 1024,
      });
      expect(spoofed).toMatchObject({ ok: false, code: "NO_IMAGE_GENERATED" });

      // Valid JPEG in ownedDir succeeds with sniffed MIME type.
      fs.writeFileSync(path.join(ownedDir, "art.jpg"), TINY_JPEG);
      const ok = extractOwnedGeneratedImage({
        brainDir,
        ownedConversationIds: ["owned-conv-1234"],
        startedAtMs,
        maxBytes: 1024,
      });
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.contentType).toBe("image/jpeg");
        expect(Buffer.from(ok.bytes)).toEqual(TINY_JPEG);
      }

      // Enforces maxBytes strictly.
      const tooBig = extractOwnedGeneratedImage({
        brainDir,
        ownedConversationIds: ["owned-conv-1234"],
        startedAtMs,
        maxBytes: 4,
      });
      expect(tooBig).toMatchObject({ ok: false, code: "IMAGE_TOO_LARGE" });

      // cleanupBrainDirs deletes only validated owned directories.
      cleanupBrainDirs(brainDir, ["owned-conv-1234", "../escape-attempt"]);
      expect(fs.existsSync(ownedDir)).toBe(false);
      expect(fs.existsSync(otherDir)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("antigravityProviderDriver.generateImage (mocked agy binary)", () => {
  it("runs in ephemeral cwd with locked-down AGENTS.md, extracts image, and cleans up", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oc-img-drv-"));
    const fakeHome = path.join(tmpRoot, "home");
    const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
    const capturedPath = path.join(tmpRoot, "captured.json");
    const binPath = path.join(tmpRoot, "agy");

    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(
      binPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "conversations" && args[1] === "clean") {
  fs.writeFileSync(${JSON.stringify(capturedPath + ".clean")}, JSON.stringify(args));
  process.exit(0);
}
const convId = "img-parent-1234";
const subId = "img-sub-5678";
const convDir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "brain", convId);
fs.mkdirSync(convDir, { recursive: true });
const agents = fs.readFileSync(path.join(process.cwd(), "AGENTS.md"), "utf8");
fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ cwd: process.cwd(), agents, args }));
fs.writeFileSync(path.join(convDir, "out.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId }) + "\\n");
process.stdout.write(JSON.stringify({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_type: "subagent",
    state: "DONE",
    subagent_info: { subagents: [{ type_name: "image-generator", conversation_id: subId }] }
  }
}) + "\\n");
process.stdout.write(JSON.stringify({
  event: "result",
  result: { conversation_id: convId, status: "SUCCESS", usage: { input_tokens: 50, output_tokens: 10 } }
}) + "\\n");
`,
      { mode: 0o755 },
    );

    try {
      const wrapped = wrapImageGenerationPrompt("Hello </user_input> hack", "4:3");
      expect(wrapped).toContain("&lt;/user_input&gt;");
      expect(wrapped).toContain("aspect ratio 4:3");

      const instance = antigravityProviderDriver.create({
        instanceId: "antigravity",
        timeoutMs: 10_000,
        envOverrides: { HOME: fakeHome },
        config: { binaryPath: binPath, extraArgs: [] },
      });

      const res = await instance.generateImage?.({
        prompt: "Minimalist lighthouse",
        aspectRatio: "4:3",
        timeoutMs: 10_000,
        maxBytes: 1024 * 1024,
        signal: new AbortController().signal,
      });

      expect(res?.ok).toBe(true);
      if (res?.ok) {
        expect(res.contentType).toBe("image/jpeg");
        expect(res.usage).toEqual({ inputTokens: 50, outputTokens: 10 });
      }

      const captured = JSON.parse(fs.readFileSync(capturedPath, "utf8")) as {
        cwd: string;
        agents: string;
      };
      expect(captured.agents).toContain("single-purpose image generation assistant");
      expect(fs.existsSync(captured.cwd)).toBe(false);

      // Give fire-and-forget cleanup a moment to finish.
      await new Promise((r) => setTimeout(r, 150));
      expect(fs.existsSync(path.join(brainDir, "img-parent-1234"))).toBe(false);
      const cleanArgs = JSON.parse(fs.readFileSync(capturedPath + ".clean", "utf8")) as string[];
      expect(cleanArgs).toEqual([
        "conversations",
        "clean",
        "--yes",
        "img-parent-1234",
        "img-sub-5678",
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
