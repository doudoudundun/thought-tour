import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanCodeGraph } from "@thought-tour/code-graph";
import {
  decodeZstdFrames, discoverDshProviders, discoverDshSessions, DshSessionWatcher, extractReasoningAndText,
  getDefaultDshConfig, parseDshSessionFile, readSessionText, resolveDshEndpoint, runLocalGuidedTask, runOpenCotTask
} from "./index.js";

const roots: string[] = [];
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
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    vi.stubEnv("OPENROUTER_API_KEY", "");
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
});

describe("DSH sessions", () => {
  it("selects the highest version and pairs calls with focus and impact", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    const dir = join(root, "sessions/work/id");
    await mkdir(dir, { recursive: true });
    const log = join(dir, "session.v4.jsonl.zstd");
    const header = { type: "session/header", cwd: repo, id: "id", title: "Load config", model: "fixture-model" };
    const a = jsonl(header, { type: "assistant/chunk", text: "discard" }, { type: "assistant/message", content: [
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
    const { meta, steps } = await parseDshSessionFile(log, await scanCodeGraph(repo));
    expect(meta).toMatchObject({ title: "Load config", model: "fixture-model", stepCountHint: 4 });
    expect(steps[0]).toMatchObject({
      actionKind: "read", rawReasoning: "Locate the loader", primaryFile: "loader.ts",
      focusRange: { startLine: 1, endLine: 2 }, blastRadiusFiles: ["index.ts"]
    });
    expect(steps[1].searchHits).toEqual([{ file: "loader.ts", line: 2, preview: "config" }]);
    expect(steps[2].focusRange).toEqual({ startLine: 2, endLine: 3 });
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
        { type: "tool/call", callId: "one", name: "read", args: { path: "sample.ts" } },
        { type: "tool/result", callId: "one", output: "1: const one = 1" }
      ));
      await vi.waitFor(() => expect(onSteps).toHaveBeenCalledOnce(), { timeout: 2000 });
      expect(onSteps.mock.calls[0][0][0]).toMatchObject({ id: "tool:one", index: 1, actionKind: "read" });
    } finally {
      watcher.stop();
    }
  });
});

describe("task runners", () => {
  it("extracts explicit and inline reasoning with visible text", () => {
    expect(extractReasoningAndText({ reasoning_content: "first", reasoning: "second", content: "<think>third</think>Visible" }))
      .toEqual({ reasoning: "first\n\nsecond\n\nthird", text: "Visible" });
  });

  it("runs local exploration against real files with Chinese hits and a dependent", async () => {
    const repo = await sourceFixture(await fixture());
    const onStep = vi.fn();
    const steps = await runLocalGuidedTask({ task: "加载配置 load", repoRoot: repo, onStep });
    expect(steps.map((step) => step.actionKind)).toEqual(["glob", "grep", "read", "read", "deps", "summary"]);
    expect(steps[1].searchHits).toEqual(expect.arrayContaining([expect.objectContaining({ file: "loader.ts", line: 2 })]));
    expect(steps[2]).toMatchObject({ primaryFile: "loader.ts", blastRadiusFiles: ["index.ts"] });
    expect(onStep).toHaveBeenCalledTimes(6);
  });

  it("blocks symlink and lexical traversal and preserves reasoning history", async () => {
    const root = await fixture();
    const repo = await sourceFixture(root);
    await writeFile(join(root, "outside.ts"), "OUTSIDE_FIXTURE");
    await symlink(join(root, "outside.ts"), join(repo, "link.ts"));
    const completion = (message: object) => new Response(JSON.stringify({ choices: [{ message }] }));
    const call = (id: string, path: string) => ({ id, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } });
    const fetchMock = vi.fn().mockResolvedValueOnce(completion({
      reasoning_content: "Find the real file", content: "<think>Check paths</think>",
      tool_calls: [call("bad1", "../outside.ts"), call("bad2", "link.ts"), call("good", "loader.ts")]
    })).mockResolvedValueOnce(completion({ content: "The loader exports load." }));
    vi.stubGlobal("fetch", fetchMock);
    const emitted = vi.fn();
    const steps = await runOpenCotTask({
      task: "Trace load", repoRoot: repo, onStep: emitted,
      endpoint: { baseUrl: "http://localhost/v1", apiKey: KEY, model: "fixture" }
    });
    expect(steps.map((step) => step.actionKind)).toEqual(["summary", "summary", "read", "summary"]);
    expect(steps[2].toolOutputPreview).toContain("export function load");
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages[2].reasoning_content).toBe("Find the real file");
    expect(JSON.stringify(second)).not.toContain("OUTSIDE_FIXTURE");
    expect(emitted).toHaveBeenCalledTimes(4);
  });
});
