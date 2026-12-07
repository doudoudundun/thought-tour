import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanCodeGraph } from "@thought-tour/code-graph";
import {
  AgentSessionWatcher,
  discoverAgentSessions,
  discoverProviders,
  getDefaultDshConfig,
  getProviderRedactions,
  parseClaudeSessionFile,
  parseCodexSessionFile,
  parseGeminiSessionFile,
  resolveAllowedAgentSessionPath,
  resolveProviderEndpoint
} from "./index.js";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(import.meta.dirname, ".agent-fixture-"));
  roots.push(root);
  return root;
}

function stubEmptyProviderEnvs() {
  for (const key of [
    "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
    "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY"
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
      focusRange: { startLine: 2, endLine: 2 }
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
      { timestamp: "2026-12-05T18:00:04.200Z", type: "response_item", payload: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ output: '1\timport { load } from "./loader.js";' }) } },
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
    expect(parsed.steps[1]).toMatchObject({
      actionKind: "edit",
      primaryFile: "src/loader.ts",
      focusRange: { startLine: 1, endLine: 3 }
    });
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
      stepCountHint: 1
    });
    expect(parsed.steps[0]).toMatchObject({
      actionKind: "read",
      primaryFile: "src/loader.ts",
      rawReasoning: "定位目标: 直接读取 loader.ts 全文",
      focusRange: { startLine: 1, endLine: 5, symbolName: "load" }
    });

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
    await symlink(secretFile, escapedLink);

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
    expect(await resolveAllowedAgentSessionPath(escapedLink, homes)).toBeNull();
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
});
