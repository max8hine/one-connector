import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { AgyStreamParser, antigravityProviderDriver } from "./index.ts";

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
});
