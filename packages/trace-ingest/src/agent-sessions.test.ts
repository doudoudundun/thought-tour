import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanCodeGraph } from "@thought-tour/code-graph";
import {
  AgentSessionWatcher,
  buildModelsListUrl,
  discoverAgentSessions,
  discoverDshSessions,
  discoverProviders,
  fetchRemoteProviderModels,
  getDefaultDshConfig,
  getProviderRedactions,
  loadSubagentTrajectory,
  parseClaudeSessionFile,
  parseCodexSessionFile,
  parseDshSessionFile,
  parseGeminiSessionFile,
  resolveAllowedAgentSessionPath,
  resolveProviderConnection,
  resolveProviderEndpoint
} from "./index.js";

const roots: string[] = [];

async function tryFileSymlink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") {
      return false;
    }
    throw err;
  }
}

async function fixture() {
  const root = await mkdtemp(join(import.meta.dirname, ".agent-fixture-"));
  roots.push(root);
  return root;
}

function stubEmptyProviderEnvs() {
  for (const key of [
    "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
    "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
  ]) {
    vi.stubEnv(key, "");
  }
}

async function createRepo(root: string) {
  const repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src/index.ts"), 'import { load } from "./loader.js";\nexport const run = () => load();\n');
  await writeFile(join(repo, "src/loader.ts"), 'export function load() {\n  return "ok";\n}\nexport function helper() {\n  return 1;\n}\n');
  return repo;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

describe("Multi-agent sessions & provider discovery", () => {
  it("keeps DSH injected messages out of real turns and lazily reads a multi-frame subagent log", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const home = join(root, "dsh");
    const workspace = join(home, "sessions", "work");
    const parentId = "11111111-1111-1111-1111-111111111111";
    const childId = "22222222-2222-2222-2222-222222222222";
    const parentDir = join(workspace, parentId);
    const childDir = join(workspace, childId);
    await Promise.all([mkdir(parentDir, { recursive: true }), mkdir(childDir, { recursive: true })]);
    const parent = join(parentDir, "session.jsonl");
    const child = join(childDir, "session.v2.jsonl.zstd");
    await writeFile(child, Buffer.concat([
      zstdCompressSync(Buffer.from(jsonl(
        { type: "session", id: childId, cwd: repo, origin: "subagent", parentSession: `session-${parentId}`, delegationDepth: 1 },
        { type: "subagent/descriptor", label: "补充实现", mode: "async", agentModel: "child-model" }
      ))),
      zstdCompressSync(Buffer.from(jsonl(
        { type: "user/message", content: "修改 src/loader.ts" },
        { type: "tool/call", toolCallId: "child-write", toolName: "write_file", args: { path: "src/child.ts", content: "export const child = 1;\n" } },
        { type: "tool/result", toolCallId: "child-write", output: "written" },
        { type: "assistant/message", content: "已经写入测试文件。" }
      )))
    ]));
    await writeFile(parent, jsonl(
      { type: "session", id: parentId, cwd: repo },
      { type: "user/message", content: "请核对实现。" },
      { type: "tool/call", toolCallId: "spawn", toolName: "subagent", args: { label: "检查加载模块" } },
      { type: "tool/result", toolCallId: "spawn", output: `started subagent ${childId}` },
      { type: "user/message", content: "<system-reminder>后台通知</system-reminder>" },
      { type: "assistant/message", content: "继续处理。" },
      { type: "user/message", content: "请补充检查结果。" }
    ));
    const before = await parseDshSessionFile(parent);
    expect(before.subagentRuns?.[0].status).toBe("running");
    const onSteps = vi.fn();
    const watcher = new AgentSessionWatcher(parent, { agent: "dsh", initialSteps: before.steps, onSteps });
    watcher.start();
    try {
      await expect.poll(() => watcher.tailStats.byteOffset).toBeGreaterThan(0);
      const report = "完成结果。" + "甲".repeat(2500);
      await appendFile(parent, jsonl(
        { type: "agent/inbox/spliced", payload: { content: `Background subagent ${childId} reported: ${report}` } },
        { type: "user/message", content: `subagent ${childId} reported: ${report}` }
      ));
      await expect.poll(() => onSteps.mock.lastCall?.[1]?.subagentRuns?.[0]?.status, { timeout: 3500 }).toBe("completed");
      expect(onSteps.mock.lastCall?.[0]).toEqual([]);
    } finally {
      watcher.stop();
    }
    await appendFile(parent, jsonl({ type: "assistant/message", content: "结果已补充。" }));
    const parsed = await parseDshSessionFile(parent);
    expect(parsed.userPrompts).toEqual(["请核对实现。", "请补充检查结果。"]);
    expect(parsed.steps.map((step) => step.turnIndex)).toEqual([1, 1, 2]);
    const run = parsed.subagentRuns?.[0];
    expect(run).toMatchObject({
      id: childId, parentStepId: "tool:spawn", label: "补充实现", mode: "async", agentModel: "child-model",
      status: "completed", logPath: child, loaded: false, stepCount: 2, fileCount: 1,
      editedFiles: ["src/child.ts"], totalAdditions: 1, totalDeletions: 0
    });
    expect(run?.summary).toHaveLength(2000);
    expect(run).not.toHaveProperty("steps");
    expect(parsed.steps[0]).toMatchObject({ actionKind: "delegate", delegation: { runId: childId, status: "completed", childStepCount: 2 } });
    const lazy = await loadSubagentTrajectory(run!, null, { maxSteps: 1, redact: (value) => value.replace("written", "REDACTED") });
    expect(lazy).toMatchObject({ run: { loaded: true, stepCount: 2 }, truncated: true, steps: [{ toolOutputPreview: "REDACTED" }] });
    expect(await discoverDshSessions(home, { limit: 1 })).toMatchObject([{ sessionId: parentId, subagentCount: 1 }]);
    expect(await discoverDshSessions(home, { includeSubagents: true })).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: childId, parentSessionId: parentId, isSubagent: true })
    ]));
  });

  it("links Claude Agent and Task results to child JSONL and sidechain metadata", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const claudeHome = join(root, "claude");
    const project = join(claudeHome, "projects", "workspace");
    const sessionId = "same-session-id";
    const children = join(project, sessionId, "subagents");
    await mkdir(children, { recursive: true });
    const parent = join(project, `${sessionId}.jsonl`);
    const agentResult = (id: string) => ({
      type: "user", sessionId, cwd: repo, message: { content: [{ type: "tool_result", tool_use_id: id, content: "完成" }] }
    });
    await writeFile(parent, jsonl(
      { type: "user", sessionId, cwd: repo, message: { content: "检查两个实现" } },
      { type: "assistant", sessionId, cwd: repo, message: { content: [
        { type: "tool_use", name: "Agent", id: "u1", input: { description: "检查加载" } },
        { type: "tool_use", name: "Task", id: "u2", input: { description: "检查入口" } }
      ] } },
      { ...agentResult("u1"), toolUseResult: { agentId: "abc123", resolvedModel: "resolved-model", isAsync: true } },
      agentResult("u2")
    ));
    for (const [id, toolUseId] of [["abc123", "u1"], ["xyz789", "u2"]]) {
      await writeFile(join(children, `agent-${id}.meta.json`), JSON.stringify({
        toolUseId, agentType: "Explore", description: `检查 ${id}`, spawnDepth: 1, pickedEffortModel: "picked-model"
      }));
      await writeFile(join(children, `agent-${id}.jsonl`), jsonl(
        { type: "user", cwd: repo, sessionId, isSidechain: true, message: { content: "读取实现" } },
        { type: "assistant", cwd: repo, sessionId, isSidechain: true, message: { stop_reason: "end_turn", content: [
          { type: "text", text: "已经读取实现。" }
        ] } }
      ));
    }
    const parsed = await parseClaudeSessionFile(parent);
    expect(parsed.subagentRuns).toMatchObject([
      { id: "abc123", parentStepId: "tool:u1", agentModel: "resolved-model", status: "completed", mode: "async", stepCount: 1, loaded: false },
      { id: "xyz789", parentStepId: "tool:u2", agentType: "Explore", agentModel: "picked-model", status: "completed", summary: "已经读取实现。" }
    ]);
    expect(parsed.steps.map((step) => [step.actionKind, step.delegation?.runId])).toEqual([["delegate", "abc123"], ["delegate", "xyz789"]]);
    expect(await discoverAgentSessions({ claudeHome }, { includeEmpty: true })).toMatchObject([{ sessionId, subagentCount: 2 }]);
    expect(await loadSubagentTrajectory(parsed.subagentRuns![1])).toMatchObject({ steps: [{ assistantText: "已经读取实现。" }] });
  });

  it("links Codex spawn_agent and list_agents status while excluding subagent rollouts", async () => {
    const root = await fixture();
    const codexHome = join(root, "codex");
    const sessions = join(codexHome, "sessions", "2026", "12", "09");
    await mkdir(sessions, { recursive: true });
    const parentId = "11111111-1111-1111-1111-111111111111";
    const childId = "22222222-2222-2222-2222-222222222222";
    const parent = join(sessions, `rollout-parent-${parentId}.jsonl`);
    const child = join(sessions, `rollout-child-${childId}.jsonl`);
    const entry = (payload: unknown) => ({ type: "response_item", payload });
    const secret = "ZW5jcnlwdGVkLWNoaWxkLXByb21wdA==";
    await writeFile(parent, jsonl(
      { type: "session_meta", payload: { id: parentId } },
      entry({ type: "function_call", name: "spawn_agent", call_id: "spawn", arguments: JSON.stringify({ message: secret, agent_type: "explorer", task_name: "reader" }) }),
      entry({ type: "function_call_output", call_id: "spawn", output: JSON.stringify({ agent_id: childId }) }),
      entry({ type: "function_call", name: "list_agents", call_id: "list", arguments: "{}" }),
      entry({ type: "function_call_output", call_id: "list", output: JSON.stringify({ agents: [
        { agent_name: "/root/reader", agent_status: { completed: "核对完成。" + "甲".repeat(2500) } }
      ] }) })
    ));
    await writeFile(child, jsonl(
      { type: "session_meta", payload: { id: childId, thread_source: "subagent", model: "child-model" } },
      entry({ type: "message", role: "assistant", content: [{ type: "output_text", text: "结果已核对。" }] })
    ));
    const parsed = await parseCodexSessionFile(parent);
    expect(parsed.subagentRuns).toMatchObject([{
      id: childId, label: "reader", agentType: "explorer", agentModel: "child-model",
      status: "completed", logFormat: "codex-rollout", logPath: child, stepCount: 1, parentStepId: "tool:spawn"
    }]);
    expect(parsed.subagentRuns?.[0].summary).toHaveLength(2000);
    expect(parsed.steps.map((step) => step.delegation?.runId)).toEqual([childId, childId]);
    expect(JSON.stringify(parsed)).not.toContain(secret);
    expect(await discoverAgentSessions({ codexHome }, { includeEmpty: true })).toMatchObject([{ sessionId: parentId, subagentCount: 1 }]);
    expect((await parseCodexSessionFile(child)).meta.isSubagent).toBe(true);
  });

  it("parses Claude Code sessions with thinking, Grep, Read, Edit patches, and live tailing", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const claudeHome = join(root, "claude");
    const sessionDir = join(claudeHome, "projects", "-tmp-repo");
    await mkdir(sessionDir, { recursive: true });
    const log = join(sessionDir, "claude-session-1.jsonl");

    await writeFile(log, jsonl(
      {
        type: "user",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:00.000Z",
        message: { role: "user", content: "<command-name>/clear</command-name>" }
      },
      {
        type: "user",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:05.000Z",
        message: { role: "user", content: "检查 loader 函数并更新返回值" }
      },
      {
        type: "assistant",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:07.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "thinking", thinking: "先检索 load 定义位置" },
            { type: "tool_use", id: "toolu_1", name: "Grep", input: { pattern: "export function load" } }
          ]
        }
      },
      {
        type: "user",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:08.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: `${join(repo, "src/loader.ts")}:1:export function load() {` }]
        }
      },
      {
        type: "assistant",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:10.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [
            { type: "thinking", thinking: "读取 loader.ts 第 1~5 行" },
            { type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: join(repo, "src/loader.ts"), offset: 1, limit: 5 } }
          ]
        }
      },
      {
        type: "user",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:11.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_2", content: '     1→export function load() {\n     2→  return "ok";\n     3→}' }]
        }
      },
      {
        type: "assistant",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:14.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_3", name: "Edit", input: { file_path: "src/loader.ts", old_string: '"ok"', new_string: '"updated"' } }
          ]
        }
      },
      {
        type: "user",
        sessionId: "claude-session-1",
        cwd: repo,
        timestamp: "2026-12-05T10:00:15.000Z",
        toolUseResult: {
          filePath: join(repo, "src/loader.ts"),
          structuredPatch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ['-  return "ok";', '+  return "updated";'] }]
        },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_3", content: "The file src/loader.ts has been updated." }]
        }
      }
    ));

    const graph = await scanCodeGraph(repo);
    const parsed = await parseClaudeSessionFile(log, graph);
    expect(parsed.meta).toMatchObject({
      agent: "claude-code",
      sessionId: "claude-session-1",
      model: "claude-sonnet-4-5",
      title: "检查 loader 函数并更新返回值",
      stepCountHint: 3
    });
    expect(parsed.userPrompts).toEqual(["检查 loader 函数并更新返回值"]);
    expect(parsed.steps[0]).toMatchObject({
      actionKind: "grep",
      primaryFile: "src/loader.ts",
      focusRange: { startLine: 1, endLine: 1 }
    });
    expect(parsed.steps[1]).toMatchObject({
      actionKind: "read",
      primaryFile: "src/loader.ts",
      rawReasoning: "读取 loader.ts 第 1~5 行",
      focusRange: { startLine: 1, endLine: 3, symbolName: "load" }
    });
    expect(parsed.steps[2]).toMatchObject({
      actionKind: "edit",
      primaryFile: "src/loader.ts",
      focusRange: { startLine: 2, endLine: 2 },
      editDiff: { totalAdditions: 1, totalDeletions: 1, files: [{
        filePath: "src/loader.ts",
        hunks: [{ lines: [
          { kind: "del", oldLine: 2, text: '  return "ok";' },
          { kind: "add", newLine: 2, text: '  return "updated";' }
        ] }]
      }] }
    });

    const added: string[] = [];
    const watcher = new AgentSessionWatcher(log, {
      agent: "claude-code",
      graph,
      initialSteps: parsed.steps,
      onSteps: (steps) => added.push(...steps.map((s) => s.toolSummary))
    });
    watcher.start();
    try {
      await appendFile(log, jsonl(
        {
          type: "assistant",
          sessionId: "claude-session-1",
          cwd: repo,
          timestamp: "2026-12-05T10:00:20.000Z",
          message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_4", name: "Bash", input: { command: "pnpm test" } }] }
        },
        {
          type: "user",
          sessionId: "claude-session-1",
          cwd: repo,
          timestamp: "2026-12-05T10:00:21.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_4", content: "ok" }] }
        }
      ));
      await expect.poll(() => added.length, { timeout: 3500 }).toBe(1);
      expect(added[0]).toBe("Bash pnpm test");
    } finally {
      watcher.stop();
    }
  });

  it("anchors Claude replacements without patches and captures whole-file writes and command outcomes", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const log = join(root, "claude-edits.jsonl");
    await writeFile(log, jsonl(
      { type: "user", cwd: repo, message: { role: "user", content: "修复 loader 并运行测试" } },
      ...[
        { id: "e1", name: "Edit", input: { file_path: join(repo, "src/loader.ts"), old_string: "  return 0;", new_string: "  return 1;" }, output: "Updated" },
        { id: "e2", name: "Write", input: { file_path: "src/new.ts", content: "export const created = true;\n" }, output: "Written" },
        { id: "c1", name: "Bash", input: { command: "pnpm vitest run" }, output: "FAIL src/loader.test.ts\n ❯ src/loader.test.ts:12:3\n ❯ src/loader.test.ts:15:3\n ❯ ../outside.ts:3:1\nTests 1 failed | 2 passed" },
        { id: "c2", name: "Bash", input: { command: "pnpm vitest run" }, output: "Tests 3 passed\nProcess exited with code 0" }
      ].flatMap(({ id, name, input, output }) => [
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] } }
      ])
    ));
    const [edit, write, fail, pass] = (await parseClaudeSessionFile(log)).steps;
    expect(edit).toMatchObject({ actionKind: "edit", focusRange: { startLine: 5, endLine: 5 } });
    expect(edit.editDiff?.files[0]?.hunks[0]?.lines).toContainEqual({ kind: "add", text: "  return 1;", newLine: 5 });
    expect(write.editDiff?.files[0]).toMatchObject({ filePath: "src/new.ts", changeKind: "create", additions: 1 });
    expect(fail.commandVerification).toMatchObject({
      command: "pnpm vitest run", kind: "test", status: "failed", failedCount: 1, passedCount: 2,
      failureLocations: [
        { file: "src/loader.test.ts", line: 12, column: 3 },
        { file: "src/loader.test.ts", line: 15, column: 3 }
      ]
    });
    expect(fail.discoveredFiles).toEqual([{ file: "src/loader.test.ts", role: "candidate", line: 12 }]);
    expect(pass.commandVerification).toMatchObject({ kind: "test", status: "passed", exitCode: 0, passedCount: 3 });
    expect(pass.commandVerification?.failureLocations).toBeUndefined();
  });

  it("parses Codex CLI rollout logs including custom_tool_call apply_patch and boilerplate skipping", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const codexHome = join(root, "codex");
    const dayDir = join(codexHome, "sessions/2026/12/05");
    await mkdir(dayDir, { recursive: true });
    const log = join(dayDir, "rollout-2026-12-05T18-00-00-abcd1234.jsonl");

    await writeFile(log, jsonl(
      { timestamp: "2026-12-05T18:00:00.000Z", type: "session_meta", payload: { id: "codex-1", cwd: repo, model_provider: "openai" } },
      { timestamp: "2026-12-05T18:00:01.000Z", type: "turn_context", payload: { cwd: repo, model: "gpt-5.4" } },
      { timestamp: "2026-12-05T18:00:01.100Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>/repo</cwd></environment_context>" }] } },
      { timestamp: "2026-12-05T18:00:02.000Z", type: "event_msg", payload: { type: "user_message", message: "阅读 index.ts 并修补 loader.ts" } },
      { timestamp: "2026-12-05T18:00:03.000Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "检查入口导入关系" }], encrypted_content: "opaque-secret" } },
      { timestamp: "2026-12-05T18:00:04.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "call_1", arguments: JSON.stringify({ cmd: "nl -ba src/index.ts" }) } },
      { timestamp: "2026-12-05T18:00:04.200Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ output: '1\timport { load } from "./loader.js";', metadata: { exit_code: 0 } }) } },
      {
        timestamp: "2026-12-05T18:00:05.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "call_2",
          input: `*** Begin Patch\n*** Update File: ${join(repo, "src/loader.ts")}\n@@ -1,3 +1,3 @@\n export function load() {\n-  return "ok";\n+  return "codex";\n }\n*** End Patch`
        }
      },
      { timestamp: "2026-12-05T18:00:05.200Z", type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call_2", output: "Done" } }
    ));

    const graph = await scanCodeGraph(repo);
    const parsed = await parseCodexSessionFile(log, graph);
    expect(parsed.meta).toMatchObject({
      agent: "codex",
      sessionId: "codex-1",
      model: "gpt-5.4",
      title: "阅读 index.ts 并修补 loader.ts",
      stepCountHint: 2
    });
    expect(parsed.steps[0]).toMatchObject({
      actionKind: "bash",
      toolSummary: "exec_command nl -ba src/index.ts",
      rawReasoning: "检查入口导入关系"
    });
    expect(parsed.steps[0].toolOutputPreview).toContain("./loader.js");
    expect(parsed.steps[0].commandVerification).toMatchObject({ exitCode: 0, kind: "command" });
    expect(parsed.steps[1]).toMatchObject({
      actionKind: "edit",
      primaryFile: "src/loader.ts",
      focusRange: { startLine: 1, endLine: 3 },
      editDiff: { files: [{ filePath: "src/loader.ts", additions: 1, deletions: 1 }] }
    });
  });

  it("anchors Codex bare hunks, tracks added and moved files, and skips oversized or secret content", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    await writeFile(join(repo, "src/moved.ts"), '// preface\nexport const moved = true;\n');
    await writeFile(join(repo, "src/large.ts"), "\n".repeat(512 * 1024) + "large\n");
    await writeFile(join(repo, ".env"), "SENSITIVE_CONTEXT\nvisible\n");
    const log = join(root, "codex-patches.jsonl");
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/loader.ts", "@@", " export function helper() {", "-  return 0;", "+  return 1;",
      "*** Add File: src/new.ts", "+export const added = true;",
      "*** Update File: src/old.ts", "*** Move to: src/moved.ts", "@@", "-export const moved = false;", "+export const moved = true;",
      "*** Update File: src/large.ts", "@@", "-previous", "+large",
      "*** Update File: .env", "@@", "-old", "+visible",
      "*** Update File: ../outside.ts", "@@", "-old", "+outside",
      "*** End Patch"
    ].join("\n");
    await writeFile(log, jsonl(
      { type: "session_meta", payload: { cwd: repo } },
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "apply", name: "apply_patch", input: { input: patch } } },
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "apply", output: "Done" } }
    ));
    const [step] = (await parseCodexSessionFile(log)).steps;
    expect(step).toMatchObject({ focusRange: { startLine: 5, endLine: 5 } });
    expect(step.targetFiles).toEqual(expect.arrayContaining(["src/new.ts", "src/moved.ts"]));
    expect(step.editDiff?.files).toMatchObject([
      { filePath: "src/loader.ts", hunks: [{ newStart: 4 }] },
      { filePath: "src/new.ts", changeKind: "create" },
      { filePath: "src/moved.ts", oldFilePath: "src/old.ts", changeKind: "rename", hunks: [{ newStart: 2 }] },
      { filePath: "src/large.ts", hunks: [{ newStart: 1 }] }
    ]);
    expect(step.editDiff?.unifiedDiff).not.toContain("SENSITIVE_CONTEXT");
  });

  it("parses Gemini CLI chat JSON logs with thoughts, toolCalls, and .project_root fallback", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const geminiHome = join(root, "gemini");
    const hashDir = join(geminiHome, "tmp", "hash-123");
    const chatsDir = join(hashDir, "chats");
    await mkdir(chatsDir, { recursive: true });
    await writeFile(join(hashDir, ".project_root"), repo + "\n");
    const log = join(chatsDir, "session-2026-12-05-abc.json");

    await writeFile(log, JSON.stringify({
      sessionId: "gemini-sess-1",
      timestamp: "2026-12-05T12:00:00.000Z",
      messages: [
        { role: "user", content: "查看 src/loader.ts 中的导出符号" },
        {
          role: "model",
          model: "gemini-2.5-pro",
          thoughts: [{ subject: "定位目标", description: "直接读取 loader.ts 全文" }],
          content: "我先查看 src/loader.ts。",
          toolCalls: [
            {
              id: "gc_1",
              name: "read_file",
              args: { path: "src/loader.ts", startLine: 1, endLine: 5 },
              result: [{ functionResponse: { response: { output: '1: export function load() {\n2:   return "ok";\n3: }' } } }]
            },
            {
              id: "gc_2", name: "replace", args: { file_path: "src/loader.ts", old_string: "  return 0;", new_string: "  return 1;" },
              result: [{ functionResponse: { response: { output: "Updated" } } }]
            },
            {
              id: "gc_3", name: "write_file", args: { file_path: "src/new.ts", content: "export const gemini = true;" },
              result: [{ functionResponse: { response: { output: "Written" } } }]
            },
            {
              id: "gc_4", name: "run_shell_command", args: { command: "pnpm build" },
              result: [{ functionResponse: { response: { output: "Done", exitCode: 0 } } }]
            }
          ]
        }
      ]
    }, null, 2));

    const graph = await scanCodeGraph(repo);
    const parsed = await parseGeminiSessionFile(log, graph);
    expect(parsed.meta).toMatchObject({
      agent: "gemini-cli",
      sessionId: "gemini-sess-1",
      cwd: repo,
      model: "gemini-2.5-pro",
      title: "查看 src/loader.ts 中的导出符号",
      stepCountHint: 4
    });
    expect(parsed.steps[0]).toMatchObject({
      actionKind: "read",
      primaryFile: "src/loader.ts",
      rawReasoning: "定位目标: 直接读取 loader.ts 全文",
      focusRange: { startLine: 1, endLine: 5, symbolName: "load" }
    });
    expect(parsed.steps[1]).toMatchObject({ actionKind: "edit", focusRange: { startLine: 5, endLine: 5 }, editDiff: { totalAdditions: 1 } });
    expect(parsed.steps[2]).toMatchObject({ actionKind: "write", editDiff: { files: [{ filePath: "src/new.ts", changeKind: "create" }] } });
    expect(parsed.steps[3]).toMatchObject({ actionKind: "bash", commandVerification: { kind: "build", status: "passed", exitCode: 0 } });

    const discovered = await discoverAgentSessions({ claudeHome: join(root, "none"), geminiHome });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({ agent: "gemini-cli", sessionId: "gemini-sess-1" });
  });

  it("discovers multi-agent sessions sorted by recency and enforces allowlisted directories", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const dshHome = join(root, "dsh");
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    const geminiHome = join(root, "gemini");

    await mkdir(join(dshHome, "sessions/w/s1"), { recursive: true });
    await mkdir(join(claudeHome, "projects/p1"), { recursive: true });
    await mkdir(join(codexHome, "sessions/2026/12/05"), { recursive: true });
    await mkdir(join(geminiHome, "tmp/h1/chats"), { recursive: true });

    const dshLog = join(dshHome, "sessions/w/s1/session.jsonl");
    const claudeLog = join(claudeHome, "projects/p1/c1.jsonl");
    const codexLog = join(codexHome, "sessions/2026/12/05/rollout-c2.jsonl");
    const geminiLog = join(geminiHome, "tmp/h1/chats/session-g1.json");
    const secretFile = join(root, "secret.jsonl");
    await writeFile(secretFile, jsonl({ type: "user", message: { content: "nope" } }));
    const escapedLink = join(claudeHome, "projects/p1/escaped.jsonl");
    const createdEscapedLink = await tryFileSymlink(secretFile, escapedLink);

    await writeFile(dshLog, jsonl(
      { type: "user", cwd: repo, text: "DSH step" },
      { type: "tool/call", toolCallId: "d1", toolName: "read_file", args: { path: "src/index.ts" } },
      { type: "tool/result", toolCallId: "d1", result: "1: ok" }
    ));
    await writeFile(claudeLog, jsonl(
      { type: "user", cwd: repo, message: { role: "user", content: "Claude step" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "Read", input: { file_path: "src/index.ts" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: "1: ok" }] } }
    ));
    await writeFile(codexLog, jsonl(
      { type: "session_meta", payload: { id: "c2", cwd: repo } },
      { type: "event_msg", payload: { type: "user_message", message: "Codex step" } },
      { type: "response_item", payload: { type: "function_call", call_id: "x1", name: "read_file", arguments: '{"path":"src/index.ts"}' } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "x1", output: "ok" } }
    ));
    await writeFile(geminiLog, JSON.stringify({
      sessionId: "g1", cwd: repo,
      messages: [
        { role: "user", content: "Gemini step" },
        { role: "model", content: "Done", toolCalls: [{ id: "g1", name: "read_file", args: { path: "src/index.ts" }, result: "ok" }] }
      ]
    }));

    const homes = { dshHome, claudeHome, codexHome, geminiHome };
    const all = await discoverAgentSessions(homes);
    expect(new Set(all.map((s) => s.agent))).toEqual(new Set(["dsh", "claude-code", "codex", "gemini-cli"]));
    expect(await discoverAgentSessions(homes, { agents: ["codex"] })).toMatchObject([{ agent: "codex" }]);

    expect(await resolveAllowedAgentSessionPath(claudeLog, homes)).toMatchObject({ agent: "claude-code" });
    expect(await resolveAllowedAgentSessionPath(codexLog, homes)).toMatchObject({ agent: "codex" });
    expect(await resolveAllowedAgentSessionPath(geminiLog, homes)).toMatchObject({ agent: "gemini-cli" });
    if (createdEscapedLink) {
      expect(await resolveAllowedAgentSessionPath(escapedLink, homes)).toBeNull();
    }
    expect(await resolveAllowedAgentSessionPath(secretFile, homes)).toBeNull();
  });

  it("discovers and redacts Codex TOML/auth.json and environment providers alongside DSH", async () => {
    stubEmptyProviderEnvs();
    const root = await fixture();
    const dshHome = join(root, "dsh");
    const codexHome = join(root, "codex");
    await mkdir(dshHome, { recursive: true });
    await mkdir(codexHome, { recursive: true });

    const CODEX_SECRET = "sk-fixture-codex-secret";
    const RELAY_SECRET = "bearer-fixture-relay-token";
    const GEMINI_ENV_SECRET = "AIza-fixture-env-key";
    vi.stubEnv("GEMINI_API_KEY", GEMINI_ENV_SECRET);

    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: CODEX_SECRET }));
    await writeFile(join(codexHome, "config.toml"), [
      'model = "o4-mini"',
      'model_provider = "relay"',
      "",
      "[model_providers.relay]",
      'name = "Team Relay"',
      'base_url = "https://relay.invalid/v1"',
      'wire_api = "responses"',
      `experimental_bearer_token = "${RELAY_SECRET}"`
    ].join("\n"));

    const providers = await discoverProviders({ dshHome, codexHome });
    const serialized = JSON.stringify(providers);
    expect(serialized).not.toContain(CODEX_SECRET);
    expect(serialized).not.toContain(RELAY_SECRET);
    expect(serialized).not.toContain(GEMINI_ENV_SECRET);

    expect(providers.find((p) => p.providerId === "relay")).toMatchObject({
      sourceKind: "codex",
      sourceLabel: "Codex CLI",
      hasCredential: true,
      apiStyle: "openai-responses"
    });
    expect(providers.find((p) => p.providerId === "codex-openai")).toMatchObject({
      sourceKind: "codex",
      hasCredential: true
    });
    expect(providers.find((p) => p.providerId === "gemini")).toMatchObject({
      sourceKind: "env",
      sourceLabel: "环境变量",
      hasCredential: true
    });
    expect(providers.find((p) => p.providerId === "moonshot")).toMatchObject({
      sourceKind: "preset",
      sourceLabel: "内置预设",
      hasCredential: false
    });

    const redactions = await getProviderRedactions({ dshHome, codexHome });
    expect(redactions).toEqual(expect.arrayContaining([CODEX_SECRET, RELAY_SECRET, GEMINI_ENV_SECRET]));

    expect(await resolveProviderEndpoint("relay", undefined, { dshHome, codexHome })).toMatchObject({
      baseUrl: "https://relay.invalid/v1",
      apiKey: RELAY_SECRET,
      model: "o4-mini",
      apiStyle: "openai-responses"
    });

    vi.unstubAllEnvs();
    stubEmptyProviderEnvs();
    expect((await getDefaultDshConfig({ dshHome })).actor.source).toBe("manual");
  });

  it("discovers Claude Code, Gemini CLI, Codex headers/auth keys, and DSH anthropic-messages with redaction", async () => {
    stubEmptyProviderEnvs();
    const root = await fixture();
    const dshHome = join(root, "dsh");
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    const geminiHome = join(root, "gemini");
    await Promise.all([
      mkdir(dshHome, { recursive: true }),
      mkdir(claudeHome, { recursive: true }),
      mkdir(codexHome, { recursive: true }),
      mkdir(geminiHome, { recursive: true })
    ]);

    const CLAUDE_TOKEN = "sk-ant-oat-fixture-claude-token";
    const CLAUDE_HEADER = "claude-header-secret";
    const CLAUDE_IGNORED = "oauth-secret-must-not-be-read";
    const GEMINI_KEY = "AIza-fixture-gemini-cli-key";
    const CODEX_KEY = "sk-fixture-codex-custom-key";
    const CODEX_INLINE_HEADER = "codex-inline-secret";
    const CODEX_ENV_HEADER = "codex-env-header-secret";
    const DSH_ANTHROPIC_KEY = "sk-ant-fixture-dsh-key";
    vi.stubEnv("CODEX_HEADER_ENV", CODEX_ENV_HEADER);

    await writeFile(join(claudeHome, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: CLAUDE_IGNORED } }));
    await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
      model: "sonnet",
      env: {
        ANTHROPIC_AUTH_TOKEN: CLAUDE_TOKEN,
        ANTHROPIC_BASE_URL: "https://claude-proxy.invalid/anthropic",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6-custom",
        ANTHROPIC_CUSTOM_HEADERS: `X-Claude-Org: ${CLAUDE_HEADER}\nInvalid Header: ignored`
      }
    }));
    await writeFile(join(claudeHome, "settings.local.json"), JSON.stringify({
      env: {
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-local"
      }
    }));

    await writeFile(join(geminiHome, ".env"), [
      "# Gemini CLI config",
      `GEMINI_API_KEY="${GEMINI_KEY}"`,
      "export GOOGLE_GEMINI_BASE_URL=https://gemini-proxy.invalid # trailing comment"
    ].join("\n"));
    await writeFile(join(geminiHome, "settings.json"), JSON.stringify({
      model: { name: "gemini-2.5-pro-exp" },
      security: { auth: { selectedType: "gemini-api-key" } }
    }));

    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ CUSTOM_RELAY_KEY: CODEX_KEY }));
    await writeFile(join(codexHome, "config.toml"), [
      'model = "gpt-5.4"',
      "",
      "[model_providers.openai]",
      'base_url = "https://api.openai.com/v1"',
      "",
      "[model_providers.customrelay]",
      'name = "Custom Relay"',
      'base_url = "https://codex-relay.invalid/v1"',
      'env_key = "CUSTOM_RELAY_KEY"',
      'wire_api = "chat"',
      `http_headers = { "X-Inline" = "${CODEX_INLINE_HEADER}" }`,
      "",
      "[model_providers.customrelay.env_http_headers]",
      'X-Env-Header = "CODEX_HEADER_ENV"'
    ].join("\n"));

    await writeFile(join(dshHome, ".credentials.yaml"), `refs:\n  DSH_CLAUDE_KEY: ${DSH_ANTHROPIC_KEY}\n`);
    await mkdir(join(dshHome, "profiles/default"), { recursive: true });
    await writeFile(join(dshHome, "profiles/default/cordis.patch.yml"), [
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      dsh-claude:",
      "        apiStyle: anthropic-messages",
      "        baseUrl: https://dsh-claude.invalid",
      "        apiKey: DSH_CLAUDE_KEY",
      "        models:",
      "          - id: claude-sonnet-4-6"
    ].join("\n"));

    const homes = { dshHome, claudeHome, codexHome, geminiHome };
    const providers = await discoverProviders(homes);
    const serialized = JSON.stringify(providers);
    for (const secret of [CLAUDE_TOKEN, CLAUDE_HEADER, GEMINI_KEY, CODEX_KEY, CODEX_INLINE_HEADER, CODEX_ENV_HEADER, DSH_ANTHROPIC_KEY]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain(CLAUDE_IGNORED);

    expect(providers.find((p) => p.providerId === "claude-code")).toMatchObject({
      sourceKind: "claude-code",
      sourceLabel: "Claude Code",
      apiStyle: "anthropic-messages",
      hasCredential: true,
      hasCustomHeaders: true,
      models: expect.arrayContaining([
        expect.objectContaining({ id: "claude-sonnet-4-6-custom" }),
        expect.objectContaining({ id: "claude-haiku-local" })
      ])
    });
    expect(providers.find((p) => p.providerId === "gemini-cli")).toMatchObject({
      sourceKind: "gemini-cli",
      sourceLabel: "Gemini CLI",
      apiStyle: "openai-completions",
      baseUrl: "https://gemini-proxy.invalid/v1beta/openai",
      hasCredential: true
    });
    expect(providers.find((p) => p.providerId === "gemini-cli")?.models[0]?.id).toBe("gemini-2.5-pro-exp");
    expect(providers.find((p) => p.providerId === "codex-openai")?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(["gpt-5.4", "o4-mini"])
    );
    expect(providers.find((p) => p.providerId === "dsh-claude")).toMatchObject({
      sourceKind: "dsh",
      apiStyle: "anthropic-messages",
      hasCredential: true
    });

    const claudeResolved = await resolveProviderEndpoint("claude-code", undefined, homes);
    expect(claudeResolved).toMatchObject({
      baseUrl: "https://claude-proxy.invalid/anthropic",
      apiKey: CLAUDE_TOKEN,
      model: "claude-sonnet-4-6-custom",
      apiStyle: "anthropic-messages",
      headers: {
        "x-claude-org": CLAUDE_HEADER,
        authorization: `Bearer ${CLAUDE_TOKEN}`
      }
    });

    const codexResolved = await resolveProviderEndpoint("customrelay", "gpt-4.1", homes);
    expect(codexResolved).toMatchObject({
      apiKey: CODEX_KEY,
      apiStyle: "openai-completions",
      headers: {
        "x-inline": CODEX_INLINE_HEADER,
        "x-env-header": CODEX_ENV_HEADER
      }
    });

    const geminiResolved = await resolveProviderEndpoint("gemini-cli", undefined, homes);
    expect(geminiResolved).toMatchObject({
      apiKey: GEMINI_KEY,
      baseUrl: "https://gemini-proxy.invalid/v1beta/openai",
      model: "gemini-2.5-pro-exp"
    });

    const redactions = await getProviderRedactions(homes);
    expect(redactions).toEqual(
      expect.arrayContaining([
        CLAUDE_TOKEN,
        `Bearer ${CLAUDE_TOKEN}`,
        CLAUDE_HEADER,
        GEMINI_KEY,
        CODEX_KEY,
        CODEX_INLINE_HEADER,
        CODEX_ENV_HEADER,
        DSH_ANTHROPIC_KEY
      ])
    );
    expect(redactions).not.toContain(CLAUDE_IGNORED);

    // Claude Code with ANTHROPIC_API_KEY + model alias "opus" does not synthesize Bearer header
    const claudeApiHome = join(root, "claude-api");
    await mkdir(claudeApiHome, { recursive: true });
    await writeFile(join(claudeApiHome, "settings.json"), JSON.stringify({
      model: "opus",
      env: { ANTHROPIC_API_KEY: "sk-ant-api-fixture" }
    }));
    const claudeApiEndpoint = await resolveProviderEndpoint("claude-code", undefined, { claudeHome: claudeApiHome });
    expect(claudeApiEndpoint).toMatchObject({
      apiKey: "sk-ant-api-fixture",
      model: "claude-opus-4-6",
      headers: {}
    });

    // Default config selection without DSH prefers gemini-cli (completions), falling back to claude-code
    const emptyDsh = join(root, "empty-dsh");
    await mkdir(emptyDsh, { recursive: true });
    expect((await getDefaultDshConfig({ dshHome: emptyDsh, geminiHome, claudeHome })).actor).toMatchObject({
      source: "dsh",
      dshProviderId: "gemini-cli"
    });
    expect((await getDefaultDshConfig({ dshHome: emptyDsh, claudeHome })).actor).toMatchObject({
      source: "dsh",
      dshProviderId: "claude-code"
    });
  });

  it("extracts only secret keys/tokens from Codex OAuth auth.json without over-redacting metadata like chatgpt", async () => {
    stubEmptyProviderEnvs();
    const root = await fixture();
    const codexHome = join(root, "codex-oauth");
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        last_refresh: "2026-12-07T00:00:00.000Z",
        tokens: {
          id_token: "fixture-id-tok",
          access_token: "fixture-access-tok",
          refresh_token: "fixture-refresh-tok",
          account_id: "acct-uuid-1234",
          login_owner_id: "owner-1234",
          oauth_provenance: {
            issuer: "https://auth.openai.com",
            client_id: "app-client-id"
          }
        }
      })
    );
    await writeFile(
      join(codexHome, "config.toml"),
      [
        "[model_providers.openai_http]",
        'name = "OpenAI ChatGPT"',
        'base_url = "https://chatgpt.com/backend-api/codex"',
        'wire_api = "responses"'
      ].join("\n")
    );

    const homes = { codexHome };
    const redactions = await getProviderRedactions(homes);
    expect(redactions).toEqual(
      expect.arrayContaining(["fixture-id-tok", "fixture-access-tok", "fixture-refresh-tok"])
    );
    for (const nonSecret of [
      "chatgpt",
      "2026-12-07T00:00:00.000Z",
      "acct-uuid-1234",
      "owner-1234",
      "https://auth.openai.com",
      "app-client-id"
    ]) {
      expect(redactions).not.toContain(nonSecret);
    }

    const providers = await discoverProviders(homes);
    expect(providers.find((p) => p.providerId === "openai_http")).toMatchObject({
      baseUrl: "https://chatgpt.com/backend-api/codex",
      hasCredential: false
    });
  });

  it("tails Claude Code and Codex JSONL logs incrementally by byte offset across partial lines and truncation", async () => {
    const root = await fixture();
    const repo = await createRepo(root);
    const graph = await scanCodeGraph(repo);

    // 1. Codex rollout partial line + stateful reasoning tailing
    const codexLog = join(root, "rollout-tail-test.jsonl");
    await writeFile(codexLog, jsonl(
      { timestamp: "2026-12-05T18:00:00.000Z", type: "session_meta", payload: { id: "codex-tail", cwd: repo } },
      { timestamp: "2026-12-05T18:00:01.000Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Initial reasoning" }] } },
      { timestamp: "2026-12-05T18:00:02.000Z", type: "response_item", payload: { type: "function_call", name: "read_file", call_id: "c1", arguments: '{"path":"src/index.ts"}' } },
      { timestamp: "2026-12-05T18:00:03.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "1: ok" } }
    ));

    const initialParsed = await parseCodexSessionFile(codexLog, graph);
    const codexAdded: Array<{ toolSummary: string; rawReasoning: string }> = [];
    const codexWatcher = new AgentSessionWatcher(codexLog, {
      agent: "codex",
      graph,
      initialSteps: initialParsed.steps,
      onSteps: (steps) => codexAdded.push(...steps.map((s) => ({ toolSummary: s.toolSummary, rawReasoning: s.rawReasoning })))
    });
    codexWatcher.start();
    try {
      await expect.poll(() => codexWatcher.tailStats.byteOffset, { timeout: 3500 }).toBeGreaterThan(0);

      // Write complete reasoning + call + FIRST HALF of function_call_output without newline
      const halfLine = JSON.stringify({
        timestamp: "2026-12-05T18:00:06.000Z",
        type: "response_item",
        payload: { type: "function_call_output", call_id: "c2", output: "1: loader output" }
      });
      const splitAt = Math.floor(halfLine.length / 2);
      await appendFile(codexLog, jsonl(
        { timestamp: "2026-12-05T18:00:04.000Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "Next tail step" }] } },
        { timestamp: "2026-12-05T18:00:05.000Z", type: "response_item", payload: { type: "function_call", name: "read_file", call_id: "c2", arguments: '{"path":"src/loader.ts"}' } }
      ) + halfLine.slice(0, splitAt));

      await expect.poll(() => codexWatcher.tailStats.incrementalReads, { timeout: 3500 }).toBeGreaterThanOrEqual(1);
      expect(codexAdded).toHaveLength(0);

      // Finish the split line with trailing newline
      await appendFile(codexLog, halfLine.slice(splitAt) + "\n");
      await expect.poll(() => codexAdded.length, { timeout: 3500 }).toBe(1);
      expect(codexAdded[0]).toMatchObject({
        toolSummary: "read_file src/loader.ts",
        rawReasoning: "Next tail step"
      });
      expect(codexWatcher.tailStats.fullReparses).toBe(0);

      // Simulate truncation/replacement with a fresh log
      await writeFile(codexLog, jsonl(
        { timestamp: "2026-12-05T19:00:00.000Z", type: "session_meta", payload: { id: "codex-fresh", cwd: repo } },
        { timestamp: "2026-12-05T19:00:01.000Z", type: "response_item", payload: { type: "function_call", name: "read_file", call_id: "c3", arguments: '{"path":"src/loader.ts"}' } },
        { timestamp: "2026-12-05T19:00:02.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "c3", output: "reset ok" } }
      ));
      await expect.poll(() => codexAdded.length, { timeout: 3500 }).toBe(2);
    } finally {
      codexWatcher.stop();
    }
  });

  it("supports Codex profiles/requires_openai_auth, Claude local token override, and remote /models fetching", async () => {
    stubEmptyProviderEnvs();
    const root = await fixture();
    const dshHome = join(root, "dsh");
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    await Promise.all([
      mkdir(dshHome, { recursive: true }),
      mkdir(claudeHome, { recursive: true }),
      mkdir(codexHome, { recursive: true })
    ]);

    const CODEX_OAI_KEY = "sk-fixture-codex-openai-auth";
    const CLAUDE_BASE_KEY = "sk-ant-base-key";
    const CLAUDE_LOCAL_TOK = "sk-ant-local-oauth-token";

    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: CODEX_OAI_KEY }));
    await writeFile(join(codexHome, "config.toml"), [
      'profile = "work"',
      "",
      "[profiles.work]",
      'model_provider = "thirdparty"',
      'model = "qwen3-coder-plus"',
      "",
      "[model_providers.thirdparty]",
      'name = "ThirdParty Codex"',
      'base_url = "https://thirdparty-codex.invalid/v1"',
      'wire_api = "chat_completions"',
      "requires_openai_auth = true",
      'model = "deepseek-v3"'
    ].join("\n"));

    await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: CLAUDE_BASE_KEY,
        ANTHROPIC_BASE_URL: "https://thirdparty-claude.invalid"
      }
    }));
    await writeFile(join(claudeHome, "settings.local.json"), JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: CLAUDE_LOCAL_TOK,
        ANTHROPIC_REASONING_MODEL: "claude-opus-thinking-custom"
      }
    }));

    const homes = { dshHome, claudeHome, codexHome };
    const providers = await discoverProviders(homes);

    expect(providers.find((p) => p.providerId === "thirdparty")).toMatchObject({
      sourceKind: "codex",
      apiStyle: "openai-completions",
      hasCredential: true
    });
    expect(providers.find((p) => p.providerId === "thirdparty")?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(["qwen3-coder-plus", "deepseek-v3"])
    );
    expect(providers.find((p) => p.providerId === "claude-code")?.models.map((m) => m.id)).toContain(
      "claude-opus-thinking-custom"
    );

    const claudeConn = await resolveProviderConnection("claude-code", homes);
    expect(claudeConn).toMatchObject({
      apiKey: CLAUDE_LOCAL_TOK,
      apiStyle: "anthropic-messages",
      headers: { authorization: `Bearer ${CLAUDE_LOCAL_TOK}` }
    });

    // Zero-model third-party Codex provider still resolves via resolveProviderConnection
    const codexEmptyModelHome = join(root, "codex-empty-model");
    await mkdir(codexEmptyModelHome, { recursive: true });
    await writeFile(join(codexEmptyModelHome, "config.toml"), [
      "[model_providers.zero]",
      'base_url = "https://zero.invalid/v1"',
      'wire_api = "chat"',
      'bearer_token = "zero-secret-token"'
    ].join("\n"));
    const zeroConn = await resolveProviderConnection("zero", { codexHome: codexEmptyModelHome });
    expect(zeroConn).toMatchObject({
      baseUrl: "https://zero.invalid/v1",
      apiKey: "zero-secret-token",
      apiStyle: "openai-completions"
    });

    // URL builder checks
    expect(buildModelsListUrl("https://proxy.invalid/v1/chat/completions", "openai-completions").pathname).toBe("/v1/models");
    expect(buildModelsListUrl("https://proxy.invalid/anthropic", "anthropic-messages").pathname).toBe("/anthropic/v1/models");
    expect(buildModelsListUrl("https://generativelanguage.googleapis.com/v1beta/openai", "openai-completions").pathname).toBe("/v1beta/openai/models");

    // Remote /models server test (OpenAI, Anthropic, Gemini formats + 404 graceful error)
    const seen: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      if (req.url === "/openai/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-4.1", context_window: 1000000 }, { id: "custom-coder" }] }));
        return;
      }
      if (req.url === "/anthropic/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" }] }));
        return;
      }
      if (req.url === "/gemini/v1beta/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", inputTokenLimit: 1048576 }] }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind mock models server");
      const base = `http://127.0.0.1:${addr.port}`;

      const openaiRes = await fetchRemoteProviderModels({
        baseUrl: `${base}/openai/v1`,
        apiKey: "sk-oai-test",
        headers: {},
        apiStyle: "openai-completions"
      });
      expect(openaiRes).toMatchObject({
        ok: true,
        models: [
          { id: "gpt-4.1", contextWindow: 1000000 },
          { id: "custom-coder" }
        ]
      });

      const antRes = await fetchRemoteProviderModels({
        baseUrl: `${base}/anthropic`,
        apiKey: "sk-ant-test",
        headers: {},
        apiStyle: "anthropic-messages"
      });
      expect(antRes).toMatchObject({
        ok: true,
        models: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }]
      });
      expect(seen[1].headers["x-api-key"]).toBe("sk-ant-test");
      expect(seen[1].headers["anthropic-version"]).toBe("2023-06-01");

      const gemRes = await fetchRemoteProviderModels({
        baseUrl: `${base}/gemini/v1beta`,
        apiKey: "AIza-test",
        headers: {},
        apiStyle: "openai-completions"
      });
      expect(gemRes).toMatchObject({
        ok: true,
        models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1048576 }]
      });

      const errRes = await fetchRemoteProviderModels({
        baseUrl: `${base}/missing/v1`,
        apiKey: "sk-test",
        headers: {},
        apiStyle: "openai-completions"
      });
      expect(errRes).toMatchObject({ ok: false, models: [] });
      expect(errRes.error).toContain("HTTP 404");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
