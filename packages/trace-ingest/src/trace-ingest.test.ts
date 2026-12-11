import { execFile } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanCodeGraph } from "@thought-tour/code-graph";
import {
  compactActorHistory,
  decodeZstdFrames, discoverDshProviders, discoverDshSessions, DshSessionWatcher, extractReasoningAndText,
  getDefaultDshConfig, getDshRedactions, parseDshSessionFile, readSessionText, resolveDshEndpoint, runLocalGuidedTask, runOpenCotTask
} from "./index.js";
import { listWorkspaceFiles, makeStep, observeTool } from "./repository-tools.js";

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
const KEY = "fixture-not-a-real-key";
const HEADER = "fixture-private-header";

async function fixture() {
  const root = await mkdtemp(join(import.meta.dirname, ".fixture-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

async function sourceFixture(root: string) {
  const repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(repo, "index.ts"), 'import { load } from "./loader.js";\nexport const main = () => load();\n');
  await writeFile(join(repo, "loader.ts"), 'export function load() {\n  return "加载配置";\n}\n');
  return repo;
}

async function withSseEndpoint(
  turns: unknown[][], run: (url: string, requests: Array<Record<string, unknown>>) => Promise<void>
): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const events = turns[requests.length] ?? [];
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.writeHead(200, { "Content-Type": "TeXt/EvEnT-StReAm; charset=utf-8" });
    const bytes = Buffer.from(": comment\r\n\r\n" + events.map((event) =>
      "data: " + JSON.stringify(event) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n");
    for (let i = 0; i < bytes.length; i += 23) response.write(bytes.subarray(i, i + 23));
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture upstream failed to bind");
    await run("http://127.0.0.1:" + address.port + "/v1", requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("DSH compression and providers", () => {
  it("decodes concatenated frames, optional checksum and skippable frames", async () => {
    const file = join(await fixture(), "session.v4.jsonl.zstd");
    const first = zlib.zstdCompressSync(Buffer.from("first\n"), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 }
    });
    const skip = Buffer.from([0x5f, 0x2a, 0x4d, 0x18, 0x03, 0, 0, 0, 2, 4, 6]);
    const input = Buffer.concat([first, skip, zlib.zstdCompressSync(Buffer.from("second\n"))]);
    expect(decodeZstdFrames(input).toString()).toBe("first\nsecond\n");
    expect(() => decodeZstdFrames(input.subarray(0, -1))).toThrow();
    await writeFile(file, input);
    expect(await readSessionText(file)).toBe("first\nsecond\n");
  });

  it("merges profile metadata, resolves references privately and picks apiling", async () => {
    const root = await fixture();
    for (const envName of [
      "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
      "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
    ]) {
      vi.stubEnv(envName, "");
    }
    await writeFile(join(root, ".credentials.yaml"), "refs:\n  APILING_API_KEY: " + KEY + "\n  TRACE_HEADER: " + HEADER + "\n");
    await mkdir(join(root, "profiles/default"), { recursive: true });
    await mkdir(join(root, "profiles/acp"), { recursive: true });
    await writeFile(join(root, "profiles/default/cordis.patch.yml"), [
      "- id: llm-pi-ai", "  config:", "    providers:", "      apiling:",
      "        api: openai-completions", "        baseUrl: https://fixture.invalid/v1", "        apiKey: APILING_API_KEY",
      "        models:", "          - id: deepseek-v4.1-flash", "            name: Flash"
    ].join("\n"));
    await writeFile(join(root, "profiles/acp/cordis.patch.yml"), [
      "- id: llm-pi-ai", "  config:", "    providers:", "      apiling:", "        headers:",
      "          X-Trace: 'ref:TRACE_HEADER'", "        models:", "          extra:", "            name: Extra"
    ].join("\n"));
    const providers = await discoverDshProviders(root);
    expect(providers.find((provider) => provider.providerId === "apiling")).toMatchObject({
      apiKeyEnv: "APILING_API_KEY", hasCredential: true, hasCustomHeaders: true,
      models: [{ id: "deepseek-v4.1-flash", name: "Flash" }, { id: "extra", name: "Extra" }]
    });
    expect(JSON.stringify(providers)).not.toContain(KEY);
    expect(JSON.stringify(providers)).not.toContain(HEADER);
    expect(await resolveDshEndpoint("apiling", undefined, root)).toMatchObject({
      apiKey: KEY, model: "deepseek-v4.1-flash", headers: { "x-trace": HEADER }
    });
    expect(await getDefaultDshConfig(root)).toMatchObject({
      actor: { source: "dsh", dshProviderId: "apiling", apiKey: "", model: "deepseek-v4.1-flash", reasoningEffort: "medium" },
      narrator: { source: "dsh", apiKey: "", enabled: true, language: "zh", reasoningEffort: "off" }
    });
    const fallback = await fixture();
    expect((await getDefaultDshConfig(fallback)).actor.source).toBe("manual");
    await writeFile(join(fallback, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: " + KEY + "\n");
    expect((await getDefaultDshConfig(fallback)).actor).toMatchObject({ source: "dsh", dshProviderId: "deepseek" });
  });

  it("backfills known DSH baseUrl like zai-coding-cn and hides providers still missing baseUrl while keeping redactions", async () => {
    const root = await fixture();
    for (const envName of [
      "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
      "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ZAI_CODING_CN_API_KEY"
    ]) {
      vi.stubEnv(envName, "");
    }
    const zaiKey = "fixture-zai-key-123";
    const missingUrlKey = "fixture-missing-url-key-456";
    await writeFile(
      join(root, ".credentials.yaml"),
      `refs:\n  ZAI_CODING_CN_API_KEY: ${zaiKey}\n  MISSING_URL_KEY: ${missingUrlKey}\n`
    );
    await mkdir(join(root, "profiles/acp"), { recursive: true });
    await writeFile(
      join(root, "profiles/acp/cordis.patch.yml"),
      [
        "- id: llm-pi-ai",
        "  config:",
        "    providers:",
        "      zai-coding-cn:",
        "        apiKeyEnv: ZAI_CODING_CN_API_KEY",
        "        models:",
        "          - id: glm-5.4",
        "      missing-url-provider:",
        "        apiKeyEnv: MISSING_URL_KEY",
        "        models:",
        "          - id: some-model"
      ].join("\n")
    );

    const providers = await discoverDshProviders(root);
    expect(providers.find((p) => p.providerId === "zai-coding-cn")).toMatchObject({
      baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
      hasCredential: true
    });
    expect(providers.find((p) => p.providerId === "missing-url-provider")).toBeUndefined();
    expect(await resolveDshEndpoint("missing-url-provider", undefined, root)).toBeNull();
    expect(await getDshRedactions(root)).toEqual(expect.arrayContaining([zaiKey, missingUrlKey]));
  });
});

describe("DSH sessions", () => {
  it("selects the highest version and pairs calls with focus and impact", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    const dir = join(root, "sessions/work/id");
    await mkdir(dir, { recursive: true });
    const log = join(dir, "session.v4.jsonl.zstd");
    const header = { type: "session/header", cwd: repo, id: "id", title: "Load config", model: "fixture-model" };
    const a = jsonl(header, { type: "user/message", content: "Trace startup.\nExplain the loader." },
      { type: "assistant/chunk", text: "discard" }, { type: "assistant/message", content: [
      { type: "reasoning", text: "Locate the loader" },
      { type: "tool-call", id: "read-1", name: "read", arguments: { path: "loader.ts", offset: 1, limit: 2 } },
      { type: "tool-call", id: "grep-1", name: "grep", arguments: { pattern: "load" } },
      { type: "tool-call", id: "edit-1", name: "edit", arguments: { path: "loader.ts" } }
    ] });
    const b = jsonl(
      { type: "tool/call", callId: "read-1", name: "read", args: { path: join(repo, "loader.ts") } },
      { type: "tool/result", toolCallId: "read-1", output: "1: export function load() {\n2:   return;" },
      { type: "tool/result", toolCallId: "grep-1", content: "loader.ts:2: config\n../../escape.ts:4: filtered" },
      { type: "tool/result", toolCallId: "edit-1", output: "@@ -2,1 +2,2 @@\n+one\n+two" },
      { type: "assistant/message", content: [{ type: "text", text: "Finished." }] }
    );
    await writeFile(join(dir, "session.v3.jsonl"), jsonl(header));
    await writeFile(join(dir, "session.v4.jsonl"), jsonl(header));
    await writeFile(log, Buffer.concat([zlib.zstdCompressSync(a), zlib.zstdCompressSync(b)]));
    const { meta, steps, userPrompts } = await parseDshSessionFile(log, await scanCodeGraph(repo));
    expect(meta).toMatchObject({ title: "Load config", model: "fixture-model", stepCountHint: 4 });
    expect(userPrompts).toEqual(["Trace startup.\nExplain the loader."]);
    expect(steps[0]).toMatchObject({
      actionKind: "read", rawReasoning: "Locate the loader", primaryFile: "loader.ts",
      focusRange: { startLine: 1, endLine: 2 }, blastRadiusFiles: ["index.ts"], transitionLabel: "精读 load",
      discoveredFiles: [{ file: "loader.ts", role: "focus", line: 1, reason: "load" }]
    });
    expect(steps[1].searchHits).toEqual([{ file: "loader.ts", line: 2, preview: "config" }]);
    expect(steps[1]).toMatchObject({ transitionLabel: "搜索线索", discoveredFiles: [{ file: "loader.ts", role: "candidate", line: 2, reason: "命中 1 处" }] });
    expect(steps[2].focusRange).toEqual({ startLine: 2, endLine: 3 });
    expect(steps[2]).toMatchObject({ transitionLabel: "修改代码", discoveredFiles: [{ file: "loader.ts", role: "edited", line: 2 }] });
    expect(steps[3].assistantText).toBe("Finished.");
    const probe = join(root, "sessions/work/probe");
    await mkdir(probe, { recursive: true });
    await writeFile(join(probe, "session.jsonl"), jsonl({ type: "session/header", title: "Probe" }));
    expect((await discoverDshSessions(root)).map((session) => session.logPath)).toEqual([log]);
    expect(await discoverDshSessions(root, { includeEmpty: true })).toHaveLength(2);
    expect(await discoverDshSessions(root, { includeEmpty: true, limit: 1 })).toHaveLength(1);
  });

  it("emits a completed append once and keeps step indices", async () => {
    const log = join(await fixture(), "session.jsonl");
    await writeFile(log, jsonl({ type: "assistant/message", content: "Initial." }));
    const { steps } = await parseDshSessionFile(log);
    const onSteps = vi.fn();
    const watcher = new DshSessionWatcher(log, { initialSteps: steps, onSteps });
    watcher.start();
    try {
      await appendFile(log, jsonl(
        { type: "tool/call", callId: "orientation", name: "glob", args: { pattern: "**/*.ts" } },
        { type: "tool/result", toolCallId: "orientation", output: "sample.ts\nindex.ts" },
        { type: "tool/call", callId: "one", name: "read", args: { path: "sample.ts" } },
        { type: "tool/result", callId: "one", output: "1: const one = 1" }
      ));
      await vi.waitFor(() => expect(onSteps).toHaveBeenCalledOnce(), { timeout: 2000 });
      expect(onSteps.mock.calls[0][0]).toMatchObject([
        { id: "tool:orientation", index: 1, actionKind: "glob", targetFiles: [], discoveredFiles: [] },
        { id: "tool:one", index: 2, actionKind: "read", discoveredFiles: [{ file: "sample.ts", role: "focus", line: 1 }] }
      ]);
    } finally {
      watcher.stop();
    }
  });

  it("focuses a file returned by a scoped glob instead of the search directory", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/tool.ts"), "export const tool = true;\n");
    const log = join(root, "session.jsonl");
    await writeFile(log, jsonl(
      { type: "session/header", cwd: repo },
      { type: "tool/call", callId: "glob", name: "glob", args: { path: "src", pattern: "*.ts" } },
      { type: "tool/result", callId: "glob", output: "src/tool.ts" },
      { type: "tool/call", callId: "grep", name: "grep", args: { path: "src", pattern: "absent" } },
      { type: "tool/result", callId: "grep", output: "No matches" }
    ));
    const { steps } = await parseDshSessionFile(log, await scanCodeGraph(repo));
    expect(steps[0]).toMatchObject({ actionKind: "glob", primaryFile: "src/tool.ts", targetFiles: ["src/tool.ts"] });
    expect(steps[1]).toMatchObject({ actionKind: "grep", targetFiles: [] });
    expect(steps[1].primaryFile).toBeUndefined();
  });

  it("keeps broad DSH listings off the graph and bounds scoped and grep candidates", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    await mkdir(join(repo, "src"));
    const files = Array.from({ length: 12 }, (_, i) => `src/file-${i}.ts`);
    const listing = ["index.ts", ...files].join("\n");
    const matches = [{ file: "index.ts", line: 5 }, ...files.map((file) => ({ file, line: 3 })),
      { file: files.at(-1), line: 8 }, { file: ".env", line: 1 }];
    const log = join(root, "session.jsonl");
    await writeFile(log, jsonl(
      { type: "session/header", cwd: repo },
      { type: "tool/result", name: "list_files", output: listing },
      { type: "tool/result", name: "list_files", args: { path: "." }, output: listing },
      { type: "tool/result", name: "glob", args: { pattern: "**/*.ts" }, output: listing },
      { type: "tool/result", name: "glob", args: { pattern: "src/**/*.ts" }, output: listing },
      { type: "tool/result", name: "grep", output: { matches } },
      { type: "tool/result", name: "inspect_dependencies", args: { path: "index.ts" }, output: "Inspect imports" },
      { type: "tool/result", name: "propose_edit", args: { files: ["loader.ts", ".env"] }, output: "Propose a change" },
      { type: "tool/result", name: "write", args: { path: "src/new.ts" }, output: "Write changes" }
    ));
    const { steps } = await parseDshSessionFile(log, await scanCodeGraph(repo));
    for (const step of steps.slice(0, 3)) {
      expect(step).toMatchObject({ targetFiles: [], discoveredFiles: [], toolOutputPreview: listing });
      expect(step.primaryFile).toBeUndefined();
    }
    expect(steps[3].targetFiles).toEqual(files.slice(0, 6));
    expect(steps[3].discoveredFiles?.every(({ role }) => role === "candidate")).toBe(true);
    expect(steps[4].searchHits).toHaveLength(14);
    expect(steps[4].discoveredFiles).toHaveLength(6);
    expect(steps[4]).toMatchObject({
      primaryFile: files.at(-1), focusRange: { startLine: 3, endLine: 3 }
    });
    expect(steps[4].discoveredFiles?.[0]).toEqual({ file: files.at(-1), role: "candidate", line: 3, reason: "命中 2 处" });
    expect(steps[5]).toMatchObject({
      transitionLabel: "追踪依赖", discoveredFiles: [{ file: "index.ts", role: "focus" }, { file: "loader.ts", role: "dependency" }]
    });
    expect(steps[6]).toMatchObject({ transitionLabel: "拟定改动", discoveredFiles: [{ file: "loader.ts", role: "edited" }] });
    expect(steps[7]).toMatchObject({ transitionLabel: "修改代码", discoveredFiles: [{ file: "src/new.ts", role: "edited" }] });
  });
});

describe("task runners", () => {
  it("streams completion reasoning, split think tags, UTF-8 and indexed tool calls", async () => {
    const repo = await sourceFixture(await fixture());
    const delta = (value: object) => ({ choices: [{ delta: value }] });
    await withSseEndpoint([
      [
        delta({ reasoning_content: "Inspect ", content: "<th" }),
        delta({ reasoning_content: "加载.", content: "ink>inside</th" }),
        delta({ content: "ink> Checking ", tool_calls: [
          { index: 1, id: "second", type: "function", function: { name: "list_", arguments: "{" } },
          { index: 0, id: "first", type: "function", function: { name: "find_", arguments: '{"name":"lo' } }
        ] }),
        delta({ content: "the loader.", tool_calls: [
          { index: 0, function: { name: "symbol", arguments: 'ad"}' } },
          { index: 1, function: { name: "files", arguments: "}" } }
        ] })
      ],
      [delta({ reasoning: "Verified.", content: "Final 结果" })]
    ], async (baseUrl, requests) => {
      const reasoning: string[] = [];
      const visible: string[] = [];
      const steps = await runOpenCotTask({
        repoRoot: repo, task: "Find the loader", maxSteps: 4, onStep: () => undefined,
        endpoint: { baseUrl, apiKey: KEY, model: "fixture", apiStyle: "openai-completions" },
        onDelta: ({ reasoningDelta, textDelta }) => {
          if (reasoningDelta) reasoning.push(reasoningDelta);
          if (textDelta) visible.push(textDelta);
        }
      });
      expect(reasoning.join("")).toBe("Inspect 加载.insideVerified.");
      expect(visible.join("")).toBe(" Checking the loader.Final 结果");
      expect(steps.map(({ toolName, actionKind }) => [toolName, actionKind])).toEqual([
        ["find_symbol", "grep"], ["list_files", "glob"], [undefined, "summary"]
      ]);
      expect(steps[0]).toMatchObject({ rawReasoning: "Inspect 加载.\n\ninside", transitionLabel: "定位符号" });
      expect(requests.map(({ stream }) => stream)).toEqual([true, true]);
      expect(requests[1].messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "assistant", reasoning_content: "Inspect 加载.",
          content: "<think>inside</think> Checking the loader." }),
        expect.objectContaining({ role: "tool", tool_call_id: "first" }),
        expect.objectContaining({ role: "tool", tool_call_id: "second" })
      ]));
    });
  });

  it("streams Responses text, reasoning and function calls with and without a completed event", async () => {
    const repo = await sourceFixture(await fixture());
    const call = { id: "function-id", type: "function_call", call_id: "call-id", name: "read_file" };
    await withSseEndpoint([
      [
        { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Inspect " },
        { type: "response.reasoning.delta", output_index: 0, delta: "源码" },
        { type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 1, item_id: call.id, delta: '{"path":"load' },
        { type: "response.function_call_arguments.delta", output_index: 1, item_id: call.id, delta: 'er.ts"}' },
        { type: "response.output_item.done", output_index: 1, item: call }
      ],
      [
        { type: "response.output_text.delta", output_index: 0, delta: "Found " },
        { type: "response.output_text.delta", output_index: 0, delta: "它" },
        { type: "response.completed", response: { output: [
          { type: "message", content: [{ type: "output_text", text: "Found 它" }] }
        ] } }
      ]
    ], async (baseUrl, requests) => {
      const reasoning: string[] = [];
      const visible: string[] = [];
      const steps = await runOpenCotTask({
        repoRoot: repo, task: "Read the loader", onStep: () => undefined,
        endpoint: { baseUrl, apiKey: KEY, model: "fixture", apiStyle: "openai-responses" },
        onDelta: ({ reasoningDelta, textDelta }) => {
          if (reasoningDelta) reasoning.push(reasoningDelta);
          if (textDelta) visible.push(textDelta);
        }
      });
      expect(reasoning.join("")).toBe("Inspect 源码");
      expect(visible.join("")).toBe("Found 它");
      expect(steps).toMatchObject([
        { toolName: "read_file", primaryFile: "loader.ts", rawReasoning: "Inspect 源码" },
        { assistantText: "Found 它", actionKind: "summary" }
      ]);
      expect(requests.map(({ stream }) => stream)).toEqual([true, true]);
      expect(requests[1].input).toEqual(expect.arrayContaining([
        { ...call, arguments: '{"path":"loader.ts"}' },
        expect.objectContaining({ type: "function_call_output", call_id: "call-id" })
      ]));
    });
  });

  it("extracts explicit and inline reasoning with visible text", () => {
    expect(extractReasoningAndText({ reasoning_content: "first", reasoning: "second", content: "<think>third</think>Visible" }))
      .toEqual({ reasoning: "first\n\nsecond\n\nthird", text: "Visible" });
  });

  it("runs local exploration against real files with Chinese hits and a dependent", async () => {
    const repo = await sourceFixture(await fixture());
    const onStep = vi.fn();
    const steps = await runLocalGuidedTask({ task: "加载配置 load", repoRoot: repo, onStep });
    expect(steps.map((step) => step.actionKind)).toEqual(["glob", "grep", "read", "read", "deps", "summary"]);
    expect(steps[0]).toMatchObject({ targetFiles: [], discoveredFiles: [], transitionLabel: "定位入口" });
    expect(steps[0].toolOutputPreview).toContain("loader.ts");
    expect(steps[1].searchHits).toEqual(expect.arrayContaining([expect.objectContaining({ file: "loader.ts", line: 2 })]));
    expect(steps[2]).toMatchObject({
      primaryFile: "loader.ts", blastRadiusFiles: ["index.ts"],
      discoveredFiles: [{ file: "loader.ts", role: "focus", line: 1, reason: "load" }]
    });
    expect(onStep).toHaveBeenCalledTimes(6);
  });

  it("continues local step numbering and caps the number of new steps", async () => {
    const repo = await sourceFixture(await fixture());
    const emitted = vi.fn();
    const steps = await runLocalGuidedTask({ task: "Trace load", repoRoot: repo, stepOffset: 6, maxSteps: 2, onStep: emitted });
    expect(steps.map(({ id, index }) => [id, index])).toEqual([["step:6", 6], ["step:7", 7]]);
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it("starts a follow-up with bounded, redacted chat and prior exploration before numbering new steps", async () => {
    const repo = await sourceFixture(await fixture());
    const completion = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(completion({ reasoning_content: "Read remaining evidence", tool_calls: [
        { id: "read", type: "function", function: { name: "read_file", arguments: '{"path":"loader.ts"}' } }
      ] }))
      .mockResolvedValueOnce(completion({ content: "The loader exports load." }));
    vi.stubGlobal("fetch", fetchMock);
    const priorMessages = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 ? "assistant" as const : "user" as const, content: "turn-" + index + " private-fixture"
    }));
    const steps = await runOpenCotTask({
      task: "Show the other branch", repoRoot: repo, stepOffset: 8, priorMessages, onStep: vi.fn(),
      priorExploredSummary: "Previously visited loader.ts while checking private-fixture.",
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" },
      redact: (value) => value.replaceAll("private-fixture", "[redacted]")
    });
    const first = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(first.messages).toHaveLength(13);
    expect(first.messages[1].content).toContain("Previously visited loader.ts");
    expect(first.messages[2]).toEqual({ role: "user", content: "turn-2 [redacted]" });
    expect(first.messages.at(-1)).toEqual({ role: "user", content: "Show the other branch" });
    expect(JSON.stringify(first.messages)).not.toContain("private-fixture");
    expect(first.tools.map((entry: { function: { name: string } }) => entry.function.name))
      .toEqual([
        "get_repo_overview", "list_files", "search_code", "find_symbol", "find_references",
        "read_symbol", "git_diff", "read_file", "inspect_dependencies", "pack_context", "propose_edit"
      ]);
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages[13]).toMatchObject({ role: "assistant", reasoning_content: "Read remaining evidence" });
    expect(steps.map(({ id, index }) => [id, index])).toEqual([["step:8", 8], ["step:9", 9]]);
  });

  it("preserves the full Open CoT listing while bounding discoveries by tool", async () => {
    const repo = await sourceFixture(await fixture());
    await mkdir(join(repo, "src"));
    const files = Array.from({ length: 90 }, (_, i) => `src/fixture-${String(i).padStart(2, "0")}-${"x".repeat(82)}.ts`);
    await Promise.all(files.map((file, i) => writeFile(join(repo, file), i < 8 ? "// findMe\n// findMe\n" : "// filler")));
    const deps = files.slice(0, 8).map((file) => `import "./${file}";`);
    await appendFile(join(repo, "loader.ts"), deps.join("\n"));
    const calls = [
      ["list_files", {}], ["list_files", { path: "./" }], ["list_files", { path: "src" }],
      ["search_code", { query: "findMe" }], ["read_file", { path: "loader.ts", startLine: 2 }],
      ["inspect_dependencies", { path: "loader.ts" }], ["propose_edit", { files: ["loader.ts"], plan: "Update loader" }]
    ] as const;
    const completion = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
    const fetchMock = vi.fn().mockResolvedValueOnce(completion({ tool_calls: calls.map(([name, args], i) => ({
      id: String(i), type: "function", function: { name, arguments: JSON.stringify(args) }
    })) })).mockResolvedValueOnce(completion({ content: "Done." }));
    vi.stubGlobal("fetch", fetchMock);
    const steps = await runOpenCotTask({ task: "Find the loader", repoRoot: repo, onStep: vi.fn(),
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" } });
    for (const step of steps.slice(0, 2)) {
      expect(step).toMatchObject({ targetFiles: [], discoveredFiles: [] });
      expect(step.toolOutputPreview?.split("\n")).toHaveLength(92);
      expect(step.toolOutputPreview?.length).toBeGreaterThan(8000);
    }
    const history = JSON.parse(fetchMock.mock.calls[1][1].body).messages;
    expect(history.find((message: { tool_call_id?: string }) => message.tool_call_id === "0").content).toBe(steps[0].toolOutputPreview);
    expect(steps[2].discoveredFiles).toHaveLength(6);
    expect(steps[2].toolOutputPreview?.split("\n")).toHaveLength(90);
    expect(steps[3].searchHits).toHaveLength(16);
    expect(steps[3].targetFiles).toHaveLength(6);
    expect(steps[3].discoveredFiles?.[0]).toMatchObject({ role: "candidate", line: 1, reason: "命中 2 处" });
    expect(steps[4]).toMatchObject({
      transitionLabel: "精读 load", discoveredFiles: [{ file: "loader.ts", role: "focus", line: 2, reason: "load" }]
    });
    expect(steps[5].discoveredFiles?.[0]).toEqual({ file: "loader.ts", role: "focus", reason: "依赖分析" });
    expect(steps[5].discoveredFiles?.slice(1)).toHaveLength(6);
    expect(steps[5].discoveredFiles).toEqual(expect.arrayContaining([
      { file: "index.ts", role: "dependency", reason: "直接引用" },
      expect.objectContaining({ role: "dependency", reason: "直接依赖" })
    ]));
    expect(steps[6]).toMatchObject({ transitionLabel: "拟定改动", discoveredFiles: [{ file: "loader.ts", role: "edited" }] });
  });

  it("blocks symlink and lexical traversal and preserves reasoning history", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    await writeFile(join(root, "outside.ts"), "OUTSIDE_FIXTURE");
    const createdSymlink = await tryFileSymlink(join(root, "outside.ts"), join(repo, "link.ts"));
    const completion = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
    const call = (id: string, path: string) => ({ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } });
    const toolCalls = [
      call("bad1", "../outside.ts"),
      ...(createdSymlink ? [call("bad2", "link.ts")] : []),
      call("good", "loader.ts")
    ];
    const fetchMock = vi.fn().mockResolvedValueOnce(completion({
      reasoning_content: "Find the real file", content: "<think>Check paths</think>",
      tool_calls: toolCalls
    })).mockResolvedValueOnce(completion({ content: "The loader exports load." }));
    vi.stubGlobal("fetch", fetchMock);
    const emitted = vi.fn();
    const steps = await runOpenCotTask({
      task: "Trace load", repoRoot: repo, onStep: emitted,
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" }
    });
    const expectedKinds = createdSymlink
      ? ["summary", "summary", "read", "summary"]
      : ["summary", "read", "summary"];
    expect(steps.map((step) => step.actionKind)).toEqual(expectedKinds);
    expect(steps[createdSymlink ? 2 : 1].toolOutputPreview).toContain("export function load");
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages[2].reasoning_content).toBe("Find the real file");
    expect(JSON.stringify(second)).not.toContain("OUTSIDE_FIXTURE");
    expect(emitted).toHaveBeenCalledTimes(expectedKinds.length);
  });

  it("retries transient 502 responses from the actor endpoint", async () => {
    const repo = await sourceFixture(await fixture());
    const completion = new Response(JSON.stringify({ choices: [{ message: { content: "Recovered after retry." } }] }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(completion);
    vi.stubGlobal("fetch", fetchMock);
    const steps = await runOpenCotTask({
      task: "Recover from 502",
      repoRoot: repo,
      onStep: () => undefined,
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" }
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ actionKind: "summary", assistantText: "Recovered after retry." });
  });

  it("retries transient network errors from the actor endpoint", async () => {
    const repo = await sourceFixture(await fixture());
    const completion = new Response(JSON.stringify({ choices: [{ message: { content: "Recovered after retry." } }] }));
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(completion);
    vi.stubGlobal("fetch", fetchMock);
    const steps = await runOpenCotTask({
      task: "Recover from network error",
      repoRoot: repo,
      onStep: () => undefined,
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" }
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ actionKind: "summary", assistantText: "Recovered after retry." });
  });
});

describe("read-only repository tools", () => {
  it("probes only the head of non-graph files and reuses graph metadata", async () => {
    const repo = await sourceFixture(await fixture());
    await Promise.all(Array.from({ length: 325 }, (_, i) => writeFile(join(repo, "note-" + i + ".txt"), "x".repeat(4096) + "\0")));
    await writeFile(join(repo, "binary.txt"), "head\0body");
    await writeFile(join(repo, "big.txt"), Buffer.alloc(512 * 1024 + 1, "x"));
    const graph = await scanCodeGraph(repo);
    const listing = await listWorkspaceFiles(graph);
    expect(listing.files).toHaveLength(327);
    expect(listing.files.find(({ relPath }) => relPath === "note-0.txt")).toMatchObject({ size: 4097, inGraph: false, lineCount: undefined });
    expect(listing.files.find(({ relPath }) => relPath === "index.ts")).toMatchObject({ inGraph: true, isEntryPoint: true, lineCount: 3 });
    expect(listing.files.some(({ relPath }) => relPath === "binary.txt" || relPath === "big.txt")).toBe(false);
  });

  it("ranks exact, prefix and substring definitions and applies the path and result limit", async () => {
    const repo = await sourceFixture(await fixture());
    await mkdir(join(repo, "nested"));
    await writeFile(join(repo, "nested", "index.ts"), "export function preload() {}\nexport function loadAll() {}");
    const graph = await scanCodeGraph(repo);
    const matches = await observeTool("find_symbol", { name: "LOAD" }, graph);
    expect(matches.output.split("\n")).toEqual([
      "loader.ts:1-3 [function] load",
      "nested/index.ts:2-2 [function] loadAll",
      "nested/index.ts:1-1 [function] preload"
    ]);
    expect(matches.searchHits?.map(({ line }) => line)).toEqual([1, 2, 1]);
    expect((await observeTool("find_symbol", { name: "load", path: "nested", limit: 1 }, graph)).searchHits)
      .toMatchObject([{ file: "nested/index.ts", line: 2 }]);

    // Core definitions must win primaryFile over tests/ files even when tests/ has more matching symbols.
    await mkdir(join(repo, "tests"), { recursive: true });
    await writeFile(
      join(repo, "tests", "test_loader.ts"),
      [
        "export class TestLoadA {}",
        "export class TestLoadB {}",
        "export class TestLoadC {}"
      ].join("\n")
    );
    const graphWithTests = await scanCodeGraph(repo);
    const obsWithTests = await observeTool("find_symbol", { name: "load" }, graphWithTests);
    const stepWithTests = makeStep(graphWithTests, 1, obsWithTests, { name: "find_symbol", args: { name: "load" } });
    expect(stepWithTests.primaryFile).toBe("loader.ts");
    expect(stepWithTests.targetFiles[0]).toBe("loader.ts");
  });

  it("supports get_repo_overview, read_symbol, and find_references with path guards", async () => {
    const repo = await sourceFixture(await fixture());
    await mkdir(join(repo, "apps/api"), { recursive: true });
    await writeFile(
      join(repo, "apps/api/handler.ts"),
      [
        'import { load } from "../../loader.js";',
        "export function handleRequest(input: string): string {",
        "  return load() + ':' + input;",
        "}"
      ].join("\n")
    );
    const graph = await scanCodeGraph(repo);

    const overview = await observeTool("get_repo_overview", {}, graph);
    expect(overview.output).toContain("Architecture Layers & Modules:");
    expect(overview.output).toContain("apps/api");
    expect(makeStep(graph, 0, overview, { name: "get_repo_overview" }).transitionLabel).toBe("全景概览");

    const modOverview = await observeTool("get_repo_overview", { module: "apps/api" }, graph);
    expect(modOverview.output).toContain("apps/api/handler.ts");
    expect(modOverview.output).toContain("handleRequest");
    expect(modOverview.files).toEqual(["apps/api/handler.ts"]);
    await expect(observeTool("get_repo_overview", { module: "../escape" }, graph)).rejects.toThrow("Invalid module path");

    const symRead = await observeTool("read_symbol", { name: "load" }, graph);
    expect(symRead.actionKind).toBe("read");
    expect(symRead.files).toEqual(["loader.ts"]);
    expect(symRead.focusRange).toMatchObject({ startLine: 1, endLine: 3, symbolName: "load" });
    expect(symRead.output).toContain("// Symbol: load [function]");
    expect(symRead.output).toContain("// Used by:");
    expect(symRead.output).toContain("apps/api/handler.ts");
    await expect(observeTool("read_symbol", { name: "load", path: "../outside.ts" }, graph)).rejects.toThrow("outside");

    const refs = await observeTool("find_references", { name: "load" }, graph);
    expect(refs.actionKind).toBe("grep");
    expect(makeStep(graph, 1, refs, { name: "find_references" }).transitionLabel).toBe("追踪引用");
    expect(refs.searchHits).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "loader.ts", line: 1, preview: expect.stringContaining("[def function] load") }),
      expect.objectContaining({ file: "index.ts", line: 2, preview: expect.stringContaining("[call] in main") }),
      expect.objectContaining({ file: "apps/api/handler.ts", line: 3, preview: expect.stringContaining("[call] in handleRequest") })
    ]));

    const filteredRefs = await observeTool("find_references", { name: "load", path: "apps/api" }, graph);
    expect(filteredRefs.searchHits).toHaveLength(1);
    expect(filteredRefs.searchHits?.[0].file).toBe("apps/api/handler.ts");
  });

  it("shows a read-only Git patch, filters secret files and handles non-Git directories", async () => {
    const repo = await sourceFixture(await fixture());
    const graph = await scanCodeGraph(repo);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dirname(repo));
    expect(await observeTool("git_diff", {}, graph)).toMatchObject({ output: "No git diff available", files: [] });
    const git = (...args: string[]) => promisify(execFile)("git", args, {
      cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
    });
    await git("init", "--quiet");
    await writeFile(join(repo, ".env"), "SYNTHETIC_OLD_SECRET=one\n");
    await git("add", "--", "loader.ts", ".env");
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "initial");
    await writeFile(join(repo, "loader.ts"), "export function load() { return 'changed'; }\n");
    await writeFile(join(repo, ".env"), "SYNTHETIC_NEW_SECRET=two\n");
    await writeFile(join(repo, ".gitattributes"), "loader.ts filter=fixture\n");
    await git("config", "filter.fixture.clean", "exit 99");
    await git("config", "filter.fixture.required", "true");
    const diff = await observeTool("git_diff", { ref: "HEAD" }, graph);
    expect(diff).toMatchObject({ files: ["loader.ts"], phase: "search", actionKind: "bash" });
    expect(diff.output).toContain("+export function load() { return 'changed'; }");
    expect(diff.output).not.toMatch(/\.env|SYNTHETIC_/);
    expect(makeStep(graph, 0, diff, { name: "git_diff" })).toMatchObject({
      transitionLabel: "审查改动", discoveredFiles: [{ file: "loader.ts", role: "candidate", reason: "Git 改动" }]
    });
    await expect(observeTool("git_diff", { ref: "--output=bad" }, graph)).rejects.toThrow("Invalid git revision");
    await expect(observeTool("git_diff", { ref: "HEAD:.env" }, graph)).rejects.toThrow("Invalid git revision");
    await rm(join(repo, ".gitattributes"));
    await git("add", "--", "loader.ts", ".env");
    expect((await observeTool("git_diff", {}, graph)).files).toEqual(["loader.ts"]);
    await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "update");
    expect((await observeTool("git_diff", { ref: "HEAD~1..HEAD", path: "loader.ts" }, graph)).files).toEqual(["loader.ts"]);
  }, 15_000);

  it("compacts older tool outputs beyond latest 6 when actor history exceeds budget while preserving IDs", () => {
    const completionsHistory = [
      { role: "system", content: "System instructions" },
      { role: "user", content: "Inspect long repo" },
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: "tool",
        tool_call_id: `call_${idx}`,
        content: `HEAD_${idx} ` + "x".repeat(6000) + ` TAIL_${idx}`
      }))
    ];
    const compacted = compactActorHistory(completionsHistory, false, 48_000);
    expect(compacted).toHaveLength(completionsHistory.length);
    expect(compacted[0]).toEqual(completionsHistory[0]);
    expect(compacted[1]).toEqual(completionsHistory[1]);
    // First 4 tool outputs compacted; latest 6 kept verbatim
    for (let i = 0; i < 4; i++) {
      const entry = compacted[2 + i];
      expect(entry.tool_call_id).toBe(`call_${i}`);
      expect(String(entry.content)).toMatch(/^\[Compacted earlier tool output \(\d+ chars\):/);
      expect(String(entry.content).length).toBeLessThan(430);
    }
    for (let i = 4; i < 10; i++) {
      expect(compacted[2 + i]).toEqual(completionsHistory[2 + i]);
    }

    const responsesHistory = Array.from({ length: 8 }, (_, idx) => ({
      type: "function_call_output",
      call_id: `resp_${idx}`,
      output: `R_${idx} ` + "y".repeat(7500)
    }));
    const compactedResp = compactActorHistory(responsesHistory, true, 48_000);
    expect(String(compactedResp[0].output)).toContain("[Compacted earlier tool output");
    expect(compactedResp[0].call_id).toBe("resp_0");
    expect(compactedResp[7].output).toBe(responsesHistory[7].output);
  });

  it("executes Open-CoT multi-turn Anthropic Messages SSE streams with thinking round-trip and HTTP 400 fallback", async () => {
    const repo = await sourceFixture(await fixture());
    const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
    const ssePayloads = [
      [
        { type: "message_start", message: { usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Check " } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "loader" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_123" } },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"loader.ts"}' } },
        { type: "message_delta", usage: { output_tokens: 25 } },
        { type: "message_stop" }
      ],
      [
        { type: "message_start", message: { usage: { input_tokens: 180, cache_read_input_tokens: 120 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Verified " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "load()" } },
        { type: "message_delta", usage: { output_tokens: 12 } },
        { type: "message_stop" }
      ]
    ];

    let turnIdx = 0;
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push({
        url: request.url ?? "",
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
      });
      const events = ssePayloads[turnIdx++] ?? [];
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      for (const evt of events) {
        response.write(`event: ${String((evt as { type: string }).type)}\ndata: ${JSON.stringify(evt)}\n\n`);
      }
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Server failed to bind");
      const baseUrl = `http://127.0.0.1:${addr.port}/anthropic`;
      const reasoning: string[] = [];
      const visible: string[] = [];
      const telemetry: Array<{ apiStyle?: string; promptTokens: number; cachedTokens: number; completionTokens: number }> = [];

      const steps = await runOpenCotTask({
        repoRoot: repo,
        task: "Inspect load()",
        onStep: () => undefined,
        endpoint: {
          baseUrl,
          apiKey: KEY,
          model: "claude-sonnet-4-6",
          apiStyle: "anthropic-messages",
          reasoningEffort: "medium"
        },
        onDelta: ({ reasoningDelta, textDelta }) => {
          if (reasoningDelta) reasoning.push(reasoningDelta);
          if (textDelta) visible.push(textDelta);
        },
        onTelemetry: (entry) => telemetry.push(entry)
      });

      expect(reasoning.join("")).toBe("Check loader");
      expect(visible.join("")).toBe("Verified load()");
      expect(steps).toMatchObject([
        { toolName: "read_file", primaryFile: "loader.ts", rawReasoning: "Check loader" },
        { assistantText: "Verified load()", actionKind: "summary" }
      ]);

      expect(requests[0].url).toBe("/anthropic/v1/messages");
      expect(requests[0].headers["anthropic-version"]).toBe("2023-06-01");
      expect(requests[0].headers["x-api-key"]).toBe(KEY);
      expect(requests[0].body).toMatchObject({
        model: "claude-sonnet-4-6",
        max_tokens: 8192,
        thinking: { type: "enabled", budget_tokens: 4096 },
        stream: true
      });
      expect(typeof requests[0].body.system).toBe("string");
      expect(Array.isArray(requests[0].body.tools)).toBe(true);
      expect((requests[0].body.tools as Array<{ input_schema?: unknown }>)[0]?.input_schema).toBeDefined();

      const secondMessages = requests[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      expect(secondMessages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(secondMessages[1].content).toEqual(
        expect.arrayContaining([
          { type: "thinking", thinking: "Check loader", signature: "sig_123" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "loader.ts" } }
        ])
      );
      expect(secondMessages[2].content[0]).toMatchObject({
        type: "tool_result",
        tool_use_id: "toolu_1"
      });

      expect(telemetry[0]).toMatchObject({
        apiStyle: "anthropic-messages",
        promptTokens: 150,
        cachedTokens: 40,
        completionTokens: 25
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // HTTP 400 fallback without thinking + Bearer Authorization pass-through without x-api-key
    const fallbackCalls: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      const hdrs = Object.fromEntries(new Headers(init?.headers).entries());
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fallbackCalls.push({ headers: hdrs, body });
      if (body.thinking) {
        return new Response(JSON.stringify({ error: { message: "thinking unsupported" } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "Done without thinking." }],
        usage: { input_tokens: 20, output_tokens: 5 }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    const fallbackSteps = await runOpenCotTask({
      repoRoot: repo,
      task: "Quick check",
      onStep: () => undefined,
      endpoint: {
        baseUrl: "https://anthropic-relay.invalid/v1",
        apiKey: KEY,
        model: "claude-sonnet-4-6",
        apiStyle: "anthropic-messages",
        headers: { authorization: `Bearer ${KEY}` },
        reasoningEffort: "high"
      }
    });
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[0].body.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
    expect(fallbackCalls[1].body.thinking).toBeUndefined();
    expect(fallbackCalls[0].headers["x-api-key"]).toBeUndefined();
    expect(fallbackCalls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(fallbackSteps[0].assistantText).toBe("Done without thinking.");
  });
});
