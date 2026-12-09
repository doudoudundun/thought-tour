import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmCallTelemetry, TourStep } from "@thought-tour/shared";
import { discoverAcpAgents, resolveAcpPresetCommand } from "./acp-registry.js";
import { AcpSessionPool, disposeAcpTextPool, probeAcpAgentModels, runAcpAgentTask, runAcpTextPrompt } from "./acp-runner.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

async function makeCliWrapper(root: string, name: string, scriptPath: string): Promise<string> {
  if (process.platform === "win32") {
    const cmdPath = join(root, `${name}.cmd`);
    await writeFile(cmdPath, `@echo off\r\n"%_prog%" "%dp0%\\${basename(scriptPath)}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = join(root, name);
  await writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  await chmod(shPath, 0o755);
  return shPath;
}

async function makeFixtureRepo() {
  const root = await mkdtemp(join(import.meta.dirname, ".acp-fx-"));
  tempDirs.push(root);
  const repoRoot = join(root, "repo");
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(join(repoRoot, "src", "app.ts"), "export const answer = 42;\nexport function greet() { return 'hi'; }\n");
  await writeFile(join(repoRoot, ".env"), "SECRET=do-not-read\n");
  await writeFile(join(root, "outside.txt"), "top secret outside repo\n");
  return { root, repoRoot };
}

async function writeMockAcpScript(root: string): Promise<string> {
  const scriptPath = join(root, "mock-acp.mjs");
  const code = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let reqId = 100;
const pendingClient = new Map();
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function callClient(method, params) {
  const id = reqId++;
  return new Promise((resolve, reject) => {
    pendingClient.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClient.get(msg.id);
    if (!p) return;
    pendingClient.delete(msg.id);
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess-1",
        models: {
          currentModelId: "acp-default",
          availableModels: [
            { modelId: "acp-default", name: "Default Model" },
            { modelId: "acp-reasoner", name: "Reasoner Pro" }
          ]
        }
      }
    });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true, modelId: msg.params?.modelId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Inspecting src/app.ts..." } } }
    });
    const readRes = await callClient("fs/read_text_file", { sessionId: sid, path: "src/app.ts", line: 1, limit: 2 });
    let rejectedOutside = false;
    try {
      await callClient("fs/read_text_file", { sessionId: sid, path: "../outside.txt" });
    } catch {
      rejectedOutside = true;
    }
    const readPerm = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "perm-read", kind: "read", title: "Read file" },
      options: [{ optionId: "allow_1", kind: "allow_once" }, { optionId: "deny_1", kind: "reject_once" }]
    });
    const editPerm = await callClient("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "perm-edit", kind: "edit", title: "Modify file" },
      options: [{ optionId: "allow_2", kind: "allow_once" }, { optionId: "deny_2", kind: "reject_once" }]
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Read src/app.ts",
          kind: "read",
          status: "in_progress",
          locations: [{ path: "src/app.ts", line: 1 }]
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          rawInput: { path: "src/app.ts", startLine: 1 },
          rawOutput: JSON.stringify({
            content: readRes.content,
            rejectedOutside,
            readPerm: readPerm.outcome?.optionId,
            editPerm: editPerm.outcome?.optionId
          })
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: {
        sessionUpdate: "tool_call", toolCallId: "tc-edit", kind: "edit", title: "Apply plan", status: "in_progress",
        content: [{ type: "diff", path: "src/app.ts", oldText: "private-acp-token", newText: "export function greet() { return 'hi'; }" }]
      } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: {
        sessionUpdate: "tool_call_update", toolCallId: "tc-edit", status: "completed",
        content: [{ type: "diff", path: "src/app.ts", oldText: "private-acp-token", newText: "export function greet() { return 'hi'; }" }],
        rawOutput: { content: [{ type: "diff", path: "src/new.ts", oldText: null, newText: "export const value = 1;" }] }
      } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: {
        sessionUpdate: "tool_call", toolCallId: "tc-exec", kind: "execute", title: "Run plan tests", status: "failed",
        rawInput: { command: "pnpm vitest run" },
        rawOutput: { exitCode: 1, output: "FAIL src/greet.test.ts\\n ❯ src/greet.test.ts:4:5" }
      } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Analyzed src/app.ts cleanly." } } }
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 32, thoughtTokens: 16 } }
    });
  }
});
`;
  await writeFile(scriptPath, code, "utf8");
  return scriptPath;
}

describe("ACP Agent registry & runner", () => {
  it("discovers ACP binaries on a scoped PATH", async () => {
    const binDir = await mkdtemp(join(import.meta.dirname, ".acp-bin-"));
    tempDirs.push(binDir);

    const binaryName = process.platform === "win32" ? "dsh.cmd" : "dsh";
    const binaryPath = join(binDir, binaryName);
    await writeFile(binaryPath, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(binaryPath, 0o755);
    }

    const agents = await discoverAcpAgents({
      env: { PATH: [binDir, process.env.PATH ?? ""].filter(Boolean).join(delimiter) }
    });
    const dsh = agents.find((a) => a.id === "dsh");
    const custom = agents.find((a) => a.id === "custom");
    expect(dsh?.available).toBe(true);
    expect(dsh?.resolvedCommand).toBe(binaryPath);
    expect(custom?.available).toBe(true);
    expect(agents.some((a) => a.t3ProviderId === "claudeAgent")).toBe(true);
    expect(agents.some((a) => a.t3ProviderId === "codex")).toBe(true);
    expect(agents.some((a) => a.t3ProviderId === "antigravity")).toBe(true);
  });

  it("discovers T3-managed Antigravity ACP only as an optional fallback when agy is absent on PATH", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".acp-t3-"));
    tempDirs.push(root);

    const t3Home = join(root, "t3");
    const platformKey = `${process.platform}-${process.arch}`;
    const releaseId = "rel-test-001";
    const binName = process.platform === "win32" ? "antigravity.exe" : "antigravity";
    const managedDir = join(t3Home, "tools", "antigravity-acp", platformKey, "versions", releaseId);
    const managedBin = join(managedDir, binName);
    const providerDir = join(t3Home, "userdata", "providers", "antigravity", "acct-1");
    await mkdir(managedDir, { recursive: true });
    await mkdir(join(providerDir, "antigravity-acp"), { recursive: true });
    await writeFile(
      join(t3Home, "tools", "antigravity-acp", platformKey, "active.json"),
      JSON.stringify({ releaseId }),
      "utf8"
    );
    await writeFile(managedBin, process.platform === "win32" ? "" : "#!/bin/sh\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(managedBin, 0o755);
    }

    // 1. No agy on PATH + T3 binary present -> fallback activates
    const emptyBinDir = join(root, "empty-bin");
    await mkdir(emptyBinDir, { recursive: true });
    const fallbackAgents = await discoverAcpAgents({
      env: { PATH: emptyBinDir },
      t3Home
    });
    const fallbackAgy = fallbackAgents.find((a) => a.id === "antigravity");
    expect(fallbackAgy).toMatchObject({
      available: true,
      command: "agy",
      resolvedCommand: managedBin,
      args: ["acp", "--gemini-dir", providerDir, "--app-data-dir", "antigravity-acp"]
    });
    expect(resolveAcpPresetCommand(fallbackAgy)).toBe(managedBin);
    expect(resolveAcpPresetCommand(fallbackAgy, "agy")).toBe(managedBin);
    expect(resolveAcpPresetCommand(fallbackAgy, "/custom/bin/agy")).toBe("/custom/bin/agy");

    // 2. Real agy on PATH + T3 binary ALSO present -> PATH agy wins
    const pathBinDir = join(root, "path-bin");
    await mkdir(pathBinDir, { recursive: true });
    const agyName = process.platform === "win32" ? "agy.cmd" : "agy";
    const pathAgy = join(pathBinDir, agyName);
    await writeFile(pathAgy, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", "utf8");
    if (process.platform !== "win32") {
      await chmod(pathAgy, 0o755);
    }
    const pathAgents = await discoverAcpAgents({
      env: { PATH: pathBinDir },
      t3Home
    });
    const pathResolvedAgy = pathAgents.find((a) => a.id === "antigravity");
    expect(pathResolvedAgy).toMatchObject({
      available: true,
      command: "agy",
      resolvedCommand: pathAgy,
      args: ["acp"]
    });

    // 3. Neither agy on PATH nor T3 binary exists -> unavailable with default args
    const emptyT3 = join(root, "empty-t3");
    await mkdir(emptyT3, { recursive: true });
    const missingAgents = await discoverAcpAgents({
      env: { PATH: emptyBinDir },
      t3Home: emptyT3
    });
    expect(missingAgents.find((a) => a.id === "antigravity")).toMatchObject({
      available: false,
      command: "agy",
      resolvedCommand: undefined,
      args: ["acp"]
    });
  });

  it("probes models and runs full ACP stdio CoT + permission + path-guarded exploration", async () => {
    const { root, repoRoot } = await makeFixtureRepo();
    const scriptPath = await writeMockAcpScript(root);

    const probe = await probeAcpAgentModels({
      agentId: "custom",
      command: process.execPath,
      args: [scriptPath],
      transport: "acp-stdio",
      cwd: repoRoot
    });
    expect(probe.ok).toBe(true);
    expect(probe.models).toEqual([
      { id: "acp-default", name: "Default Model" },
      { id: "acp-reasoner", name: "Reasoner Pro" }
    ]);

    const steps: TourStep[] = [];
    const telemetry: LlmCallTelemetry[] = [];
    let streamedReasoning = "";
    let streamedText = "";

    const result = await runAcpAgentTask({
      agentId: "custom",
      command: process.execPath,
      args: [scriptPath],
      transport: "acp-stdio",
      model: "acp-reasoner",
      permissionMode: "read-only",
      task: "Analyze src/app.ts",
      repoRoot,
      redact: (text) => text.replaceAll("private-acp-token", "[redacted]"),
      onStep: (step) => {
        steps.push(step);
      },
      onDelta: ({ reasoningDelta, textDelta }) => {
        if (reasoningDelta) streamedReasoning += reasoningDelta;
        if (textDelta) streamedText += textDelta;
      },
      onTelemetry: (entry) => telemetry.push(entry)
    });

    expect(result.length).toBeGreaterThanOrEqual(1);
    expect(streamedReasoning).toContain("Inspecting src/app.ts");
    expect(streamedText).toContain("Analyzed src/app.ts cleanly.");

    const readStep = steps.find((s) => s.primaryFile === "src/app.ts");
    expect(readStep).toBeTruthy();
    expect(readStep?.rawReasoning).toContain("Inspecting src/app.ts");
    expect(readStep?.toolOutputPreview).toContain('"rejectedOutside":true');
    expect(readStep?.toolOutputPreview).toContain('"readPerm":"allow_1"');
    expect(readStep?.toolOutputPreview).toContain('"editPerm":"deny_2"');
    const editStep = steps.find((s) => s.actionKind === "edit");
    expect(editStep).toMatchObject({
      targetFiles: ["src/app.ts", "src/new.ts"],
      focusRange: { startLine: 2, endLine: 2 },
      editDiff: { totalAdditions: 2, totalDeletions: 1, files: [
        { filePath: "src/app.ts", additions: 1, deletions: 1 },
        { filePath: "src/new.ts", changeKind: "create" }
      ] }
    });
    expect(editStep?.editDiff?.files[0]?.hunks[0]?.lines).toContainEqual({ kind: "del", oldLine: 2, text: "[redacted]" });
    expect(JSON.stringify(editStep)).not.toContain("private-acp-token");
    const commandStep = steps.find((s) => s.actionKind === "bash");
    expect(commandStep).toMatchObject({
      commandVerification: { command: "pnpm vitest run", kind: "test", status: "failed", exitCode: 1,
        failureLocations: [{ file: "src/greet.test.ts", line: 4, column: 5 }] },
      discoveredFiles: [{ file: "src/greet.test.ts", line: 4, role: "candidate" }]
    });

    expect(telemetry[0]).toMatchObject({
      role: "actor",
      model: "acp-reasoner",
      apiStyle: "acp",
      promptTokens: 120,
      completionTokens: 32,
      reasoningTokens: 16,
      status: "ok"
    });

    // Also test runAcpTextPrompt (used by Narrator customTransport)
    let narratorDelta = "";
    const promptRes = await runAcpTextPrompt({
      agentId: "custom",
      command: process.execPath,
      args: [scriptPath],
      transport: "acp-stdio",
      cwd: repoRoot,
      messages: [
        { role: "system", content: "You are narrator." },
        { role: "user", content: "Explain src/app.ts" }
      ],
      onDelta: (d) => {
        narratorDelta += d;
      }
    });
    expect(promptRes.text).toBe("Analyzed src/app.ts cleanly.");
    expect(narratorDelta).toContain("Analyzed src/app.ts cleanly.");
    expect(promptRes.usage.completionTokens).toBe(32);
  });

  it("parses claude-stream-json and codex-exec-jsonl fallback transports", async () => {
    const { root, repoRoot } = await makeFixtureRepo();

  const claudeMock = join(root, "mock-claude.mjs");
    await writeFile(
      claudeMock,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  const lines = [
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Claude reasoning..." } } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "src/app.ts", startLine: 1 } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: "export const answer = 42;" }] } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Answer is 42." } } },
    { type: "result", usage: { input_tokens: 80, cache_read_input_tokens: 10, output_tokens: 20 } }
  ];
  for (const item of lines) process.stdout.write(JSON.stringify(item) + "\\n");
});
`,
      "utf8"
    );
    const claudeCmd = await makeCliWrapper(root, "mock-claude", claudeMock);

    const claudeSteps: TourStep[] = [];
    let claudeThought = "";
    await runAcpAgentTask({
      agentId: "claude",
      command: claudeCmd,
      args: [],
      transport: "claude-stream-json",
      task: "Check answer",
      repoRoot,
      onStep: (s) => {
        claudeSteps.push(s);
      },
      onDelta: ({ reasoningDelta }) => {
        if (reasoningDelta) claudeThought += reasoningDelta;
      }
    });
    expect(claudeThought).toContain("Claude reasoning...");
    expect(claudeSteps.some((s) => s.primaryFile === "src/app.ts")).toBe(true);

    const codexMock = join(root, "mock-codex.mjs");
    await writeFile(
      codexMock,
      `
process.stdin.resume();
process.stdin.on("end", () => {
  const lines = [
    { type: "item.completed", item: { id: "r1", type: "reasoning", text: "Codex thought block" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", command: "cat src/app.ts", aggregated_output: "src/app.ts: export const answer = 42;", exit_code: 0 } },
    { type: "item.completed", item: { id: "a1", type: "agent_message", text: "Done checking src/app.ts." } },
    { type: "turn.completed", usage: { input_tokens: 60, cached_input_tokens: 5, output_tokens: 15 } }
  ];
  for (const item of lines) process.stdout.write(JSON.stringify(item) + "\\n");
});
`,
      "utf8"
    );
    const codexCmd = await makeCliWrapper(root, "mock-codex", codexMock);

    const codexSteps: TourStep[] = [];
    let codexThought = "";
    await runAcpAgentTask({
      agentId: "codex",
      command: codexCmd,
      args: [],
      transport: "codex-exec-jsonl",
      task: "Check answer",
      repoRoot,
      onStep: (s) => {
        codexSteps.push(s);
      },
      onDelta: ({ reasoningDelta }) => {
        if (reasoningDelta) codexThought += reasoningDelta;
      }
    });
    expect(codexThought).toContain("Codex thought block");
    expect(codexSteps[0]?.toolName).toBe("codex_command");
    expect(codexSteps.some((s) => s.assistantText?.includes("Done checking src/app.ts."))).toBe(true);
  });

  it("reuses pooled ACP sessions across turns and gates fs/write_text_file by permissionMode", async () => {
    const { root, repoRoot } = await makeFixtureRepo();
    const statefulAcp = join(root, "stateful-acp.mjs");
    await writeFile(
      statefulAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let reqId = 10;
let sessionNewCount = 0;
let turnCount = 0;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function callClient(method, params) {
  const id = reqId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, supportsWrite: Boolean(msg.params?.clientCapabilities?.fs?.writeTextFile) } });
  } else if (msg.method === "session/new") {
    sessionNewCount++;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "pool-sess-" + sessionNewCount } });
  } else if (msg.method === "session/prompt") {
    turnCount++;
    const sid = msg.params?.sessionId;
    let writeResult = "skipped";
    let outsideRejected = false;
    if (turnCount === 1) {
      try {
        await callClient("fs/write_text_file", { sessionId: sid, path: "src/generated.ts", content: "export const ok = 123;\\n" });
        writeResult = "wrote";
      } catch (err) {
        writeResult = "rejected:" + (err?.message || "unknown");
      }
      try {
        await callClient("fs/write_text_file", { sessionId: sid, path: "../escape.txt", content: "bad" });
      } catch {
        outsideRejected = true;
      }
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ pid: process.pid, sessionNewCount, turnCount, sid, writeResult, outsideRejected }) }
        }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
rl.on("close", () => process.exit(0));
`,
      "utf8"
    );

    const pool = new AcpSessionPool(60_000);
    try {
      const turn1Steps: TourStep[] = [];
      await runAcpAgentTask({
        agentId: "custom",
        command: process.execPath,
        args: [statefulAcp],
        transport: "acp-stdio",
        permissionMode: "yolo",
        sessionPool: pool,
        sessionHandleKey: "conv-1",
        task: "Turn 1 write file",
        repoRoot,
        onStep: (s) => {
          turn1Steps.push(s);
        }
      });
      const written = await readFile(join(repoRoot, "src", "generated.ts"), "utf8");
      expect(written).toBe("export const ok = 123;\n");

      const meta1 = JSON.parse(turn1Steps[0]?.assistantText ?? "{}");
      expect(meta1).toMatchObject({ sessionNewCount: 1, turnCount: 1, writeResult: "wrote", outsideRejected: true });

      const turn2Steps: TourStep[] = [];
      await runAcpAgentTask({
        agentId: "custom",
        command: process.execPath,
        args: [statefulAcp],
        transport: "acp-stdio",
        permissionMode: "yolo",
        sessionPool: pool,
        sessionHandleKey: "conv-1",
        task: "Turn 2 follow up",
        repoRoot,
        onStep: (s) => {
          turn2Steps.push(s);
        }
      });
      const meta2 = JSON.parse(turn2Steps[0]?.assistantText ?? "{}");
      expect(meta2).toMatchObject({ pid: meta1.pid, sessionNewCount: 1, turnCount: 2, sid: meta1.sid });
    } finally {
      pool.disposeAll();
    }

    // Verify read-only rejects fs/write_text_file cleanly over JSON-RPC
    const roSteps: TourStep[] = [];
    await runAcpAgentTask({
      agentId: "custom",
      command: process.execPath,
      args: [statefulAcp],
      transport: "acp-stdio",
      permissionMode: "read-only",
      task: "Turn 1 read-only cannot write",
      repoRoot,
      onStep: (s) => {
        roSteps.push(s);
      }
    });
    const metaRo = JSON.parse(roSteps[0]?.assistantText ?? "{}");
    expect(metaRo.writeResult).toContain("rejected:Write operations are disabled");
  });

  it("sends multimodal image and file attachments via ACP session/prompt and falls back to text-only if rejected", async () => {
    const { root, repoRoot } = await makeFixtureRepo();
    const attachmentAcp = join(root, "mock-att-acp.mjs");
    await writeFile(
      attachmentAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const seenPrompts = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "att-1" } });
  } else if (msg.method === "session/prompt") {
    const blocks = msg.params?.prompt ?? [];
    seenPrompts.push(blocks);
    if (blocks.some((b) => b.type === "image")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "image blocks unsupported" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "att-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify({ attempts: seenPrompts.length, hasImageOnFirst: seenPrompts[0].some((b) => b.type === "image"), text: blocks[0]?.text ?? "" }) }
        }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
rl.on("close", () => process.exit(0));
`,
      "utf8"
    );

    const pngUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const steps: TourStep[] = [];
    await runAcpAgentTask({
      agentId: "custom",
      command: process.execPath,
      args: [attachmentAcp],
      transport: "acp-stdio",
      permissionMode: "read-only",
      task: "Analyze attached image and notes",
      repoRoot,
      attachments: [
        { id: "img-1", kind: "image", name: "view.png", mimeType: "image/png", size: pngUrl.length, dataUrl: pngUrl },
        { id: "file-1", kind: "file", name: "notes.txt", mimeType: "text/plain", size: 17, relPath: "notes.txt", startLine: 1, endLine: 2, textContent: "line one\nline two" }
      ],
      onStep: (s) => {
        steps.push(s);
      }
    });

    const parsed = JSON.parse(steps[0]?.assistantText ?? "{}") as { attempts: number; hasImageOnFirst: boolean; text: string };
    expect(parsed.attempts).toBe(2);
    expect(parsed.hasImageOnFirst).toBe(true);
    expect(parsed.text).toContain("[附件文件: notes.txt (L1-2)]");
    expect(parsed.text).toContain("line one");
  });

  it("passes mapped model_reasoning_effort to codex-exec-jsonl ACP prompts", async () => {
    const { root, repoRoot } = await makeFixtureRepo();
    const mockCodexScript = join(root, "mock-codex-effort.mjs");
    await writeFile(
      mockCodexScript,
      `
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk.toString("utf8"); });
process.stdin.on("end", () => {
  console.log(JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: JSON.stringify({ argv: process.argv.slice(2), hasStdin: stdin.length > 0 }) }
  }));
});
`,
      "utf8"
    );
    const mockCodex = await makeCliWrapper(root, "mock-codex-effort", mockCodexScript);

    const highRes = await runAcpTextPrompt({
      agentId: "codex",
      command: mockCodex,
      args: [],
      transport: "codex-exec-jsonl",
      cwd: repoRoot,
      reasoningEffort: "high",
      messages: [{ role: "user", content: "Summarize step" }]
    });
    const highParsed = JSON.parse(highRes.text ?? "{}") as { argv: string[]; hasStdin: boolean };
    expect(highParsed.hasStdin).toBe(true);
    expect(highParsed.argv).toContain('model_reasoning_effort="high"');

    const offRes = await runAcpTextPrompt({
      agentId: "codex",
      command: mockCodex,
      args: [],
      transport: "codex-exec-jsonl",
      cwd: repoRoot,
      reasoningEffort: "off",
      messages: [{ role: "user", content: "Summarize step" }]
    });
    const offParsed = JSON.parse(offRes.text ?? "{}") as { argv: string[]; hasStdin: boolean };
    expect(offParsed.argv).toContain('model_reasoning_effort="low"');
  });

  it("reuses warm ACP processes and sessions via poolKey and applies reasoningEffort config option", async () => {
    const { root, repoRoot } = await makeFixtureRepo();
    const pooledScript = join(root, "mock-pooled-acp.mjs");
    await writeFile(
      pooledScript,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessionCounter = 0;
let appliedEffort = null;
let promptCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    sessionCounter += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "warm-" + sessionCounter,
        configOptions: [
          { id: "thought_level", category: "thought_level", currentValue: "high", options: ["low", "medium", "high"] }
        ]
      }
    });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "thought_level") appliedEffort = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    promptCount += 1;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({
              pid: process.pid,
              sessionId: msg.params.sessionId,
              promptCount,
              appliedEffort,
              compactSecondTurn: text.includes("exact same system instructions")
            })
          }
        }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: promptCount > 1 ? 80 : 0, outputTokens: 20 } } });
  }
});
rl.on("close", () => process.exit(0));
`,
      "utf8"
    );

    try {
      const first = await runAcpTextPrompt({
        agentId: "custom",
        command: process.execPath,
        args: [pooledScript],
        transport: "acp-stdio",
        cwd: repoRoot,
        poolKey: "test-pool",
        reasoningEffort: "low",
        messages: [
          { role: "system", content: "SYSTEM_PROMPT_V2" },
          { role: "user", content: "step 1 payload" }
        ]
      });
      const second = await runAcpTextPrompt({
        agentId: "custom",
        command: process.execPath,
        args: [pooledScript],
        transport: "acp-stdio",
        cwd: repoRoot,
        poolKey: "test-pool",
        reasoningEffort: "low",
        messages: [
          { role: "system", content: "SYSTEM_PROMPT_V2" },
          { role: "user", content: "step 2 payload" }
        ]
      });
      const p1 = JSON.parse(first.text ?? "{}") as { pid: number; sessionId: string; promptCount: number; appliedEffort: string; compactSecondTurn: boolean };
      const p2 = JSON.parse(second.text ?? "{}") as { pid: number; sessionId: string; promptCount: number; appliedEffort: string; compactSecondTurn: boolean };
      expect(p1.appliedEffort).toBe("low");
      expect(p2.pid).toBe(p1.pid);
      expect(p2.sessionId).toBe(p1.sessionId);
      expect(p2.promptCount).toBe(2);
      expect(p2.compactSecondTurn).toBe(true);
      expect(second.usage.cachedTokens).toBe(80);
    } finally {
      disposeAcpTextPool("test-pool");
    }
  });
});
