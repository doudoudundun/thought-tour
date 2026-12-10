import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, CodeGraph, SessionDossier, TourStep } from "@thought-tour/shared";
import {
  answerNarratorQuestion, enrichDossierWithHeuristics, generateHeuristicNarratorAnswer, generateHeuristicNarratorNote,
  generateHeuristicSessionDossier, generateLlmNarratorNote, loadDissectionSkills, parseNarratorJson, resolveDissectionSkill,
  synthesizeSessionDossier, type NarratorInput, type NarratorLlmConfig, type NarratorNextStepContext
} from "./index.js";
import { requestNarratorText, requestNarratorToolTurn } from "./model.js";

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

const input: NarratorInput = {
  task: "Understand the store", stepIndex: 0, phase: "read", actionKind: "read",
  toolSummary: "Read store.ts", rawReasoning: "First inspect the store contract.",
  targetFiles: ["store.ts"], primaryFile: "store.ts", focusRange: { startLine: 2, endLine: 5 },
  toolOutputPreview: "export function store() {}"
};

const config: NarratorLlmConfig = {
  enabled: true, source: "manual", baseUrl: "http://localhost/v1", apiKey: "fixture", model: "test-narrator",
  language: "en", headers: { "X-Provider": "fixture" }, reasoningEffort: "high"
};

const storeSymbol = { name: "store", kind: "function", startLine: 3, endLine: 5, exported: true } as const;
const nextStepContext: NarratorNextStepContext = {
  stepIndex: 1, actionKind: "read", toolSummary: "Read client.ts", primaryFile: "client.ts",
  usedSymbolsFromCurrentRange: [storeSymbol],
  referencedSymbolsOutsideRange: [{ name: "StoreOptions", kind: "interface", startLine: 9, endLine: 12, exported: true }]
};

function traceStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    ...input, index, id: "step:" + index, timestamp: "2026-12-04T00:00:00Z",
    narrator: { source: "heuristic", status: "ready", title: "Store contract", why: "Verify the store contract", whatFound: "Found the loader" },
    blastRadiusFiles: ["client.ts"], ...patch
  };
}

function message(content: string, role: ChatMessage["role"] = "user"): ChatMessage {
  return { id: content, channel: "narrator", role, content, timestamp: "2026-12-04T00:00:00Z" };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("narrator", () => {
  it("names the next file's contracts and warns about unread definitions and high fan-out", () => {
    const note = generateHeuristicNarratorNote({
      ...input, definedSymbols: [storeSymbol], nextStepContext,
      graph: {
        repoRoot: "/fixture", repoName: "fixture", scannedAt: "", totalFiles: 11, truncated: true,
        modules: [], entryPoints: [],
        nodes: [{
          id: "store.ts", label: "store.ts", moduleId: "store", language: "typescript", lineCount: 12,
          inDegree: 10, outDegree: 0, pageRank: 1, isEntryPoint: false, symbols: [storeSymbol], x: 0, y: 0
        }],
        edges: Array.from({ length: 10 }, (_, index) => ({
          id: String(index), source: "client" + index + ".ts", target: "store.ts", kind: "import"
        }))
      }
    });
    expect(note.nextStepUsage).toMatch(/#2.*client\.ts.*store \(L3\).*之外.*StoreOptions \(L9\)/u);
    expect(note.pitfalls).toEqual([
      expect.stringMatching(/L2–5.*#2.*StoreOptions \(L9\)/u)
    ]);
    const editNote = generateHeuristicNarratorNote({
      ...input, actionKind: "edit", phase: "edit", definedSymbols: [storeSymbol], nextStepContext,
      graph: {
        repoRoot: "/fixture", repoName: "fixture", scannedAt: "", totalFiles: 11, truncated: true,
        modules: [], entryPoints: [],
        nodes: [{
          id: "store.ts", label: "store.ts", moduleId: "store", language: "typescript", lineCount: 12,
          inDegree: 10, outDegree: 0, pageRank: 1, isEntryPoint: false, symbols: [storeSymbol], x: 0, y: 0
        }],
        edges: Array.from({ length: 10 }, (_, index) => ({
          id: String(index), source: "client" + index + ".ts", target: "store.ts", kind: "import"
        }))
      }
    });
    expect(editNote.pitfalls).toEqual([
      expect.stringMatching(/L2–5.*#2.*StoreOptions \(L9\)/u),
      expect.stringContaining("10 个下游文件")
    ]);
  });

  it("validates new narration fields and normalizes both array and bullet warnings", () => {
    const fallback = generateHeuristicNarratorNote({ ...input, nextStepContext });
    expect(parseNarratorJson(JSON.stringify({
      nextStepUsage: "  #2 calls store  ", pitfalls: [" A ", "", null, "A", "B", "C", "D", "E"]
    }), fallback)).toMatchObject({ source: "llm", nextStepUsage: "#2 calls store", pitfalls: ["A", "B", "C", "D"] });
    expect(parseNarratorJson(JSON.stringify({ pitfalls: "• A\n- B\n1. C 2) D" }), fallback))
      .toMatchObject({ source: "llm", nextStepUsage: fallback.nextStepUsage, pitfalls: ["A", "B", "C", "D"] });
    expect(parseNarratorJson('{"nextStepUsage":"#2 calls store","pitfalls":[]}', fallback))
      .toMatchObject({ source: "llm", nextStepUsage: "#2 calls store", pitfalls: undefined });
    expect(parseNarratorJson('{"nextStepUsage":"#2 calls store"}', fallback))
      .toMatchObject({ source: "llm", nextStepUsage: "#2 calls store", pitfalls: fallback.pitfalls });
  });

  it("produces causal local-code heuristic notes and filters Loop Guard / meta-prompt artifacts", () => {
    const overview = generateHeuristicNarratorNote({
      ...input,
      stepIndex: 4,
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: {},
      rawReasoning: "Let me look at the repo overview to understand the modules.",
      toolOutputPreview: [
        "[Loop Guard: cached identical get_repo_overview call #2 — do not repeat this exact query.]",
        "Repository: traceperf (564 indexed files, 10 modules)",
        "Overview: 对同一交互场景采集帧级性能数据，输出可复现的测试结论。",
        "Architecture Layers & Modules:",
        "  - traceperf (36 files): 核心领域 | entries: traceperf.py",
        "  - web (6 files): 界面层 | entries: web/app.js"
      ].join("\n")
    });
    expect(overview.title).toContain("traceperf");
    expect(overview.why).not.toContain("Let me look at");
    expect(overview.whatFound).not.toContain("Loop Guard");
    expect(overview.whatFound).not.toContain("共扫描到");
    expect(overview.whatFound).toContain("564");
    expect(overview.whatFound).toContain("traceperf (36 文件)");
    expect(overview.pitfalls).toBeUndefined();

    const symSearch = generateHeuristicNarratorNote({
      ...input,
      stepIndex: 7,
      phase: "search",
      actionKind: "grep",
      toolName: "find_symbol",
      toolArgs: { name: "Orchestrator" },
      rawReasoning: "The task is vague — the user's message is a working memory checkpoint and instructions.",
      searchHits: [
        { file: "traceperf/orchestrator.py", line: 119, preview: "class Orchestrator:" },
        { file: "tests/test_orchestrator.py", line: 37, preview: "class TestOrchestratorE2E:" }
      ]
    });
    expect(symSearch.title).toContain("Orchestrator");
    expect(symSearch.why).not.toContain("working memory checkpoint");
    expect(symSearch.whatFound).toContain("traceperf/orchestrator.py:119");
    expect(symSearch.whatFound).toContain("排除外围干扰");
    expect(symSearch.discardedHypothesis).toBeUndefined();

    const localRead = generateHeuristicNarratorNote({
      ...input,
      stepIndex: 6,
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "traceperf.py",
      focusRange: { startLine: 1, endLine: 120, symbolName: "load_request" },
      rawReasoning: "The task is vague — the user's message is a working memory checkpoint and instructions.",
      priorStep: {
        stepIndex: 5,
        actionKind: "glob",
        toolName: "list_files",
        toolArgs: { path: "traceperf" },
        toolSummary: "list_files traceperf"
      },
      definedSymbols: [
        { name: "load_request", kind: "function", startLine: 45, endLine: 72, exported: true }
      ],
      toolOutputPreview: [
        "1: #!/usr/bin/env python3",
        "2: # -*- coding: utf-8 -*-",
        '3: """TracePerf CLI 入口。',
        "4: 用法: python traceperf.py skill validate",
        '5: """',
        "45: def load_request(path):",
        "46:     return Orchestrator(cfg).run()"
      ].join("\n")
    });
    expect(localRead.why).toContain("#6 展开 traceperf/ 目录");
    expect(localRead.why).not.toContain("vague");
    expect(localRead.whatFound).not.toContain("#!/usr/bin/env");
    expect(localRead.whatFound).toContain("load_request (L45)");
    expect(localRead.whatFound).toContain("TracePerf CLI 入口");
    expect(localRead.whatFound).toContain("Orchestrator");

    const bridgedRead = generateHeuristicNarratorNote({
      ...input,
      stepIndex: 5,
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "traceperf.py",
      focusRange: { startLine: 1, endLine: 120, symbolName: "load_request" },
      toolOutputPreview: "93: def cmd_skill(args):\n94:     from traceperf.orchestrator import Orchestrator, BatchOrchestrator",
      nextStepContext: {
        stepIndex: 6,
        actionKind: "grep",
        toolName: "find_symbol",
        toolArgs: { name: "Orchestrator" },
        toolSummary: "Find symbol Orchestrator",
        primaryFile: "traceperf/orchestrator.py",
        targetFileLineCount: 1230,
        isParallelWithCurrent: true,
        bridgeClues: ["L94: from traceperf.orchestrator import Orchestrator, BatchOrchestrator"],
        usedSymbolsFromCurrentRange: [],
        referencedSymbolsOutsideRange: []
      }
    });
    expect(bridgedRead.whatFound).toContain("L94: from traceperf.orchestrator import Orchestrator");
    expect(bridgedRead.nextStepUsage).toContain("1230 行");
    expect(bridgedRead.nextStepUsage).toContain("#7");
    expect(bridgedRead.nextStepUsage).toContain("并行");

    // Meta-prompt boilerplate discardedHypothesis is stripped while real technical exclusions are kept.
    const metaParsed = parseNarratorJson(
      JSON.stringify({
        title: "读 traceperf.py",
        discardedHypothesis: "已排除“需提交代码修复或改动方案”的假设，确认本阶段聚焦只读梳理。"
      }),
      bridgedRead
    );
    expect(metaParsed.discardedHypothesis).toBeUndefined();
    const realParsed = parseNarratorJson(
      JSON.stringify({
        title: "搜 Orchestrator",
        discardedHypothesis: "排除了 tests/ 下 7 个 Test*/_FakeOrchestrator 测试与替身类。",
        codeExplanation: [
          "L261–294（算两版性能差值）：取出前两个待对比版本并计算帧耗时变化。",
          "L329–383（历史基线复用）：命中旧基线时跳过重复真机采集。"
        ]
      }),
      bridgedRead
    );
    expect(realParsed.discardedHypothesis).toContain("tests/");
    expect(realParsed.codeExplanation).toHaveLength(2);
    expect(
      parseNarratorJson(JSON.stringify({ title: "目录扫描", codeExplanation: [] }), realParsed).codeExplanation
    ).toBeUndefined();
  });

  it.each(["openai-completions", "openai-responses"] as const)(
    "streams %s without leaking fragmented think blocks",
    async (apiStyle) => {
      const fragments = [" <th", "ink>hidden 你好</TH", "INK>  Visible", " <t", "hink>also hidden</think>", " 资料 ", "<think>unfinished"];
      const events = fragments.map((delta) => apiStyle === "openai-responses"
        ? { type: "response.output_text.delta", delta }
        : { choices: [{ delta: { content: delta } }] });
      const bytes = Buffer.from(events.map((event) => "data: " + JSON.stringify(event) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n");
      const fetchMock = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.subarray(i, i + 5));
          controller.close();
        }
      }), { headers: { "Content-Type": "TEXT/EVENT-STREAM; charset=utf-8" } }));
      vi.stubGlobal("fetch", fetchMock);
      const streamed: string[] = [];
      const endpoint = { ...config, apiStyle };
      const onDelta = (fragment: string) => streamed.push(fragment);
      if (apiStyle === "openai-completions") {
        const reply = await requestNarratorText(endpoint, [{ role: "user", content: "Explain the loader" }], undefined, onDelta);
        expect(reply).toBe("Visible  资料");
      } else {
        const skill = resolveDissectionSkill(await loadDissectionSkills());
        const reply = await answerNarratorQuestion({ question: "Explain the loader", skill, onDelta }, endpoint);
        expect(reply).toMatchObject({ content: "Visible  资料", source: "llm" });
      }
      expect(streamed.join("")).toBe("Visible  资料");
      expect(streamed).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
        body: expect.stringContaining('"stream":true')
      }));
    }
  );

  it("grounds search, read, glob, continuation, and edit hints in the step", () => {
    const grep = generateHeuristicNarratorNote({
      ...input, phase: "search", actionKind: "grep",
      toolArgs: { pattern: "store" }, searchHits: [{ file: "store.ts", line: 3 }]
    });
    expect(grep.title).toContain("store");
    expect(grep.whatFound).toContain("store.ts:3");
    expect(grep).toMatchObject({ transitionLabel: "搜索线索", focusHint: expect.stringContaining("右侧探索图") });
    expect(generateHeuristicNarratorNote(input).focusHint).toContain("2–5");
    expect(generateHeuristicNarratorNote({ ...input, phase: "edit", actionKind: "edit" }).title).toContain("store.ts");

    const globPaths = [
      ...Array.from({ length: 5 }, (_, i) => `apps/web/src/w${i}.ts`),
      "apps/server/src/server.ts",
      "apps/server/src/state.ts",
      "packages/shared/src/types.ts"
    ].join("\n");
    const glob = generateHeuristicNarratorNote({
      ...input,
      phase: "search",
      actionKind: "glob",
      toolOutputPreview: globPaths
    });
    expect(glob.whatFound).toContain("共扫描到 8 个文件");
    expect(glob.whatFound).toContain("apps/web (5)");
    expect(glob.whatFound).not.toContain("\n");

    const nextRead = generateHeuristicNarratorNote({
      ...input,
      stepIndex: 1,
      rawReasoning: ""
    });
    expect(nextRead.why).toContain("承接上一步线索");
  });

  it("uses the v3 panels and concise transition labels in heuristic notes", () => {
    const notes = (["glob", "grep", "read", "deps", "edit", "write", "bash", "summary", "thought"] as const)
      .map((actionKind) => generateHeuristicNarratorNote({ ...input, actionKind, primaryFile: undefined }));
    for (const note of notes) expect(note.transitionLabel).toMatch(/^.{2,6}$/u);
    const copy = JSON.stringify(notes);
    expect(copy).toContain("左侧代码视图");
    expect(copy).toContain("右侧探索图");
    expect(copy).not.toMatch(/左侧(?:代码)?结构图|右侧原始开放思维链/u);
  });

  it("strips thinking and fences, and falls back for unusable JSON", () => {
    const fallback = generateHeuristicNarratorNote(input);
    const fence = String.fromCharCode(96).repeat(3);
    expect(parseNarratorJson("<think>{ignore this}</think>\n" + fence + "json\n{\"title\":\"Store contract\"}\n" + fence, fallback))
      .toMatchObject({ source: "llm", title: "Store contract", why: fallback.why });
    expect(parseNarratorJson("{}", fallback)).toBe(fallback);
    expect(parseNarratorJson("<think>interrupted", fallback)).toBe(fallback);
    expect(parseNarratorJson('{"transitionLabel":"  核对依赖  "}', fallback)).toMatchObject({
      source: "llm", transitionLabel: "核对依赖"
    });
    expect(parseNarratorJson('{"title":"Store","transitionLabel":"这是一个过长的转折说明"}', fallback).transitionLabel)
      .toBe(fallback.transitionLabel);
  });

  it("forwards provider headers and effort and falls back on cancellation", async () => {
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(new Headers(init.headers).get("x-provider")).toBe("fixture");
      const request = JSON.parse(String(init.body));
      expect(request.reasoning_effort).toBe("medium");
      expect(request.messages[0].content).toMatch(/左侧代码视图.*右侧探索图/u);
      expect(request.messages[0].content).toContain("transitionLabel");
      expect(request.messages[0].content).toContain("调用后视角");
      init.signal?.throwIfAborted();
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"title":"Verified"}' } }] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const config = {
      enabled: true, language: "zh", source: "manual", baseUrl: "http://localhost/v1", model: "test",
      apiKey: "fixture", headers: { "X-Provider": "fixture" }, reasoningEffort: "medium"
    } as const;
    expect(await generateLlmNarratorNote({
      ...input,
      definedSymbols: Array.from({ length: 26 }, () => storeSymbol),
      nextStepContext,
      toolOutputPreview: "x".repeat(3596) + "TAIL" + "discarded",
      toolArgs: { path: "store.ts", startLine: 2 },
      priorStepSummaries: ["#1 Search for store (store.ts) => 得到：命中 store.ts:3"],
      skillInstructions: "Custom step rubric",
      dossier: { goal: "Trace cache startup", summary: "Read the entry point" }
    }, config)).toMatchObject({ source: "llm" });
    const first = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(first.messages[0].content).toContain("Custom step rubric");
    expect(first.messages[0].content).toContain("- nextStepUsage:");
    expect(first.messages[0].content).toContain("- pitfalls:");
    expect(JSON.parse(first.messages[1].content)).toMatchObject({
      toolArgs: { path: "store.ts", startLine: 2 },
      definedSymbols: Array.from({ length: 25 }, () => storeSymbol),
      nextStepContext,
      toolOutputPreview: "x".repeat(3596) + "TAIL",
      priorSteps: ["#1 Search for store (store.ts) => 得到：命中 store.ts:3"],
      dossier: { goal: "Trace cache startup" }
    });
    expect(await generateLlmNarratorNote(input, config, AbortSignal.abort())).toMatchObject({ source: "heuristic" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back when the 25-second deadline aborts the upstream request", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.stubGlobal("fetch", (_url: URL, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const pending = generateLlmNarratorNote(input, {
      enabled: true, language: "zh", source: "manual", baseUrl: "http://localhost/v1", apiKey: "fixture", model: "test",
      reasoningEffort: "off"
    }, new AbortController().signal);
    expect(timeout).toHaveBeenCalledWith(25_000);
    deadline.abort();
    expect(await pending).toMatchObject({ source: "heuristic", status: "ready" });
  });
});

describe("dissection skills and session intent", () => {
  it("loads workspace overrides after global skills and reloads changes in ordered extra directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-skills-"));
    try {
      const global = join(root, "global");
      const local = join(root, "local");
      const extra = join(root, "extra");
      await Promise.all([mkdir(global), mkdir(local), mkdir(extra)]);
      const skill = (name: string, id = "intent-dissector") =>
        ["---", "id: " + id, "name: " + name, "description: A fixture skill", "---", name + " instructions"].join("\n");
      await writeFile(join(global, "intent.md"), skill("Global"));
      await writeFile(join(local, "intent.md"), skill("Local"));
      await writeFile(join(extra, "intent.md"), skill("Extra"));
      await writeFile(join(extra, "oversized.md"), skill("Oversized", "oversized") + "x".repeat(64 * 1024));
      await tryFileSymlink(join(global, "intent.md"), join(extra, "00-linked.md"));
      expect(resolveDissectionSkill(await loadDissectionSkills(global))).toMatchObject({ name: "Global" });
      const skills = await loadDissectionSkills(global, [local, extra]);
      expect(resolveDissectionSkill(skills)).toMatchObject({ name: "Extra", filePath: join(extra, "intent.md") });
      expect(skills.some(({ id }) => id === "oversized")).toBe(false);
      await writeFile(join(extra, "intent.md"), skill("Updated"));
      expect(resolveDissectionSkill(await loadDissectionSkills(global, [local, extra]))).toMatchObject({
        name: "Updated", instructions: "Updated instructions"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads Markdown frontmatter, overlays built-ins and rejects symlinks and non-files", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-skills-"));
    try {
      const writeSkill = (file: string, id: string, questions: string) => writeFile(join(root, file), [
        "---", "id: " + id, 'name: "Fixture # skill" # metadata', "description: 'What''s changing?'", questions,
        "---", "", "# Evidence rubric", "", "Cite observed steps."
      ].join("\r\n"));
      await writeSkill("intent.md", "intent-dissector", "suggestedQuestions:\n  - Why this step?\n  - 'What changed: where?'");
      await writeSkill("custom.md", "custom", 'suggestedQuestions: ["Who, exactly?", "When?"]');
      await writeSkill("ignored.txt", "symlink-only", "suggestedQuestions: []");
      await tryFileSymlink(join(root, "ignored.txt"), join(root, "symlink.md"));
      await mkdir(join(root, "directory.md"));
      await writeFile(join(root, "malformed.md"), "---\nid: invalid\nname: &anchor\n---\nbody");
      const fallback = await loadDissectionSkills(join(root, "missing"));
      expect(fallback.map(({ id, source }) => [id, source])).toEqual([
        ["intent-dissector", "builtin"], ["architecture-tour", "builtin"], ["bug-forensics", "builtin"], ["change-impact", "builtin"]
      ]);
      const skills = await loadDissectionSkills(root);
      expect(skills).toHaveLength(5);
      expect(resolveDissectionSkill(skills, "unknown")).toMatchObject({
        id: "intent-dissector", source: "file", name: "Fixture # skill", description: "What's changing?",
        suggestedQuestions: ["Why this step?", "What changed: where?"], instructions: expect.stringContaining("Cite observed steps.")
      });
      expect(resolveDissectionSkill(skills, "custom").suggestedQuestions).toEqual(["Who, exactly?", "When?"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("groups contiguous intent changes, captures pivots, and ranks edited and repeatedly visited files", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "bug-forensics");
    const steps = [
      traceStep(0, { phase: "search", actionKind: "grep", toolArgs: { query: "legacy" }, targetFiles: ["legacy.ts"], primaryFile: "legacy.ts" }),
      traceStep(1, { phase: "search", actionKind: "grep", toolArgs: { query: "config" } }),
      traceStep(2), traceStep(3),
      traceStep(4, { phase: "edit", actionKind: "edit", rawReasoning: "Actually, update the store and discard the legacy route." })
    ];
    const dossier = generateHeuristicSessionDossier({ session: { task: "Trace the cache", steps }, skill, language: "en" });
    expect(dossier).toMatchObject({
      source: "heuristic", stepCount: 5, goal: "Trace the cache", skillId: "bug-forensics",
      phases: [
        { title: "Search for evidence", startStep: 0, endStep: 1 },
        { title: "Verify implementation", startStep: 2, endStep: 3 },
        { title: "Change implementation", startStep: 4, endStep: 4 }
      ],
      keyFiles: [{ file: "store.ts", role: "edited" }, { file: "legacy.ts", role: "candidate" }]
    });
    expect(dossier.pivots).toEqual([expect.stringContaining("legacy” to “config"), expect.stringContaining("discard the legacy route")]);
    const proposedStep = traceStep(0, { phase: "plan", actionKind: "summary", toolName: "propose_edit",
      discoveredFiles: [{ file: "store.ts", role: "edited" }] });
    expect(generateHeuristicSessionDossier({ session: { task: "Plan a change", steps: [proposedStep] } }).keyFiles)
      .toEqual([{ file: "store.ts", role: "candidate" }]);
  });

  it("synthesizes a grounded dossier with Responses, validates ranges, and falls back on request failure or cancellation", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "architecture-tour");
    const session = {
      task: "Trace the cache", steps: [traceStep(0)],
      actorMessages: [{ ...message("Where is startup?"), channel: "actor" as const }]
    };
    const payload = {
      goal: "Follow startup", summary: "Startup reads the store.", pivots: ["Considered the legacy route"],
      phases: [{ title: "Trace store startup", startStep: 0, endStep: 0, summary: "Read the store contract" }],
      keyFiles: [{ file: "store.ts", role: "startup contract" }, { file: "made-up.ts", role: "unobserved" }]
    };
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify({
      output: [{ content: [{ type: "output_text", text: "<think>ignore</think>" + JSON.stringify(payload) }] }]
    })));
    vi.stubGlobal("fetch", fetchMock);
    const responsesConfig = { ...config, apiStyle: "openai-responses" as const };
    const request = { session, skill };
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({
      source: "llm", model: config.model, ...payload, keyFiles: payload.keyFiles.slice(0, 1)
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.pathname).toBe("/v1/responses");
    expect(new Headers(init.headers).get("x-provider")).toBe("fixture");
    const body = JSON.parse(String(init.body));
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.input[0].content).toContain(skill.instructions);
    expect(JSON.parse(body.input[1].content)).toMatchObject({
      task: session.task, userPrompts: ["Where is startup?"],
      transcript: [{ files: ["store.ts"], reasoning: input.rawReasoning }]
    });
    payload.phases[0].startStep = 1;
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({ source: "heuristic", goal: session.task });
    fetchMock.mockRejectedValueOnce(new Error("upstream failed"));
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({ source: "heuristic" });
    expect(await synthesizeSessionDossier(request, responsesConfig, AbortSignal.abort())).toMatchObject({ source: "heuristic" });
    expect(await synthesizeSessionDossier(request, { ...config, enabled: false })).toMatchObject({ source: "heuristic" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("grounds chat in the skill, dossier, active step, viewed file and bounded turn history", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "bug-forensics");
    const activeStep = traceStep(0, { searchHits: [{ file: "store.ts", line: 2 }], rawReasoning: "Actually, the store owns startup." });
    const dossier = generateHeuristicSessionDossier({ session: { task: "Trace startup", steps: [activeStep] }, skill, language: "en" });
    const chat = {
      question: "What pivot did we observe?", skill, dossier, activeStep, recentSteps: [activeStep],
      currentFile: { relPath: "store.ts", startLine: 2, content: "const startup = createStore();" },
      history: Array.from({ length: 12 }, (_, index) => message("turn-" + index, index % 2 ? "assistant" : "user")),
      language: "en" as const
    };
    expect(generateHeuristicNarratorAnswer(chat)).toMatchObject({
      source: "heuristic", content: expect.stringMatching(/Trace startup[\s\S]*Verify the store contract[\s\S]*store owns startup[\s\S]*const startup/)
    });
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: "<think>hidden explanation</think>See `store.ts:2`." } }]
    })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await answerNarratorQuestion(chat, config)).toEqual({ source: "llm", model: config.model, content: "See `store.ts:2`." });
    const messages = JSON.parse(String(fetchMock.mock.calls[0][1].body)).messages;
    expect(messages).toHaveLength(12);
    expect(messages[0].content).toContain(skill.instructions);
    expect(messages[1]).toMatchObject({ content: "turn-2", role: "user" });
    expect(JSON.parse(messages.at(-1).content)).toMatchObject({
      question: chat.question, context: {
        dossier: { goal: dossier.goal, phases: dossier.phases, pivots: dossier.pivots, keyFiles: dossier.keyFiles },
        activeStep: { rawReasoning: activeStep.rawReasoning, searchHits: activeStep.searchHits, blastRadiusFiles: ["client.ts"] },
        recentSteps: [{ index: 0 }], currentFile: chat.currentFile
      }
    });
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    expect(await answerNarratorQuestion(chat, config)).toEqual(generateHeuristicNarratorAnswer(chat));
  });

  it("derives structured subGoals, hypotheses, coverageGaps, pivots and hydrates legacy dossiers", async () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "",
      totalFiles: 3,
      truncated: false,
      modules: [
        { id: "apps/server", name: "apps/server", color: "#38bdf8", fileCount: 1, x: 0, y: 0, width: 100, height: 100 },
        { id: "packages/narrator", name: "packages/narrator", color: "#a78bfa", fileCount: 1, x: 200, y: 0, width: 100, height: 100 },
        { id: "apps/web", name: "apps/web", color: "#34d399", fileCount: 1, x: 400, y: 0, width: 100, height: 100 }
      ],
      nodes: [
        { id: "apps/server/src/server.ts", label: "server.ts", moduleId: "apps/server", language: "typescript", lineCount: 80, inDegree: 1, outDegree: 2, pageRank: 1, isEntryPoint: true, symbols: [], x: 0, y: 0 },
        { id: "packages/narrator/src/llm.ts", label: "llm.ts", moduleId: "packages/narrator", language: "typescript", lineCount: 50, inDegree: 1, outDegree: 0, pageRank: 0.7, isEntryPoint: false, symbols: [], x: 0, y: 0 },
        { id: "apps/web/src/App.tsx", label: "App.tsx", moduleId: "apps/web", language: "typescript", lineCount: 120, inDegree: 0, outDegree: 1, pageRank: 0.8, isEntryPoint: true, symbols: [], x: 0, y: 0 }
      ],
      edges: [],
      entryPoints: ["apps/server/src/server.ts", "apps/web/src/App.tsx"],
      blueprint: {
        overview: "Test blueprint",
        layers: [],
        modules: [
          { id: "apps/server", name: "apps/server", layer: "orchestration", role: "HTTP server", fileCount: 1, entryFiles: ["apps/server/src/server.ts"], hubFiles: ["apps/server/src/server.ts"], keyExports: ["startServer"], dependsOn: ["packages/narrator"], dependedBy: [] },
          { id: "packages/narrator", name: "packages/narrator", layer: "orchestration", role: "Narrator", fileCount: 1, entryFiles: ["packages/narrator/src/llm.ts"], hubFiles: ["packages/narrator/src/llm.ts"], keyExports: [], dependsOn: [], dependedBy: ["apps/server"] },
          { id: "apps/web", name: "apps/web", layer: "ui", role: "Web UI", fileCount: 1, entryFiles: ["apps/web/src/App.tsx"], hubFiles: ["apps/web/src/App.tsx"], keyExports: ["App"], dependsOn: [], dependedBy: [] }
        ],
        coreHubs: [],
        moduleFlows: [{ fromModule: "apps/server", toModule: "packages/narrator", edgeCount: 1, sampleSymbols: [] }]
      }
    };

    const steps = [
      traceStep(0, {
        primaryFile: "apps/server/src/server.ts",
        targetFiles: ["apps/server/src/server.ts"],
        rawReasoning: "Maybe startServer delegates directly to narrator.",
        narrator: { source: "heuristic", status: "ready", title: "Read server", why: "Check server entry", whatFound: "startServer dispatches requests" }
      }),
      traceStep(1, {
        primaryFile: "apps/server/src/server.ts",
        targetFiles: ["apps/server/src/server.ts"],
        rawReasoning: "Actually, discard the cache branch; it posts directly to state.",
        narrator: {
          source: "heuristic", status: "ready", title: "Pivot in server", why: "Verify dispatch",
          whatFound: "Confirmed direct state handoff", discardedHypothesis: "Excluded stale cache branch"
        }
      })
    ];
    const dossier = generateHeuristicSessionDossier({
      session: { task: "Trace full data flow across apps/server, packages/narrator, and apps/web", steps },
      graph,
      language: "en"
    });
    expect(dossier.subGoals).toEqual([
      expect.objectContaining({ id: "goal:apps/server", status: "verified", stepIndices: [0, 1] }),
      expect.objectContaining({ id: "goal:packages/narrator", status: "unvisited", stepIndices: [] }),
      expect.objectContaining({ id: "goal:apps/web", status: "unvisited", stepIndices: [] })
    ]);
    expect(dossier.structuredPivots).toEqual([
      expect.objectContaining({ stepIndex: 1, summary: "Excluded stale cache branch" })
    ]);
    expect(dossier.phases[1]?.pivotStepIndices).toEqual([1]);
    expect(dossier.hypotheses).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "refuted", pivotStep: 1 }),
      expect.objectContaining({ status: "open", evidenceSteps: [0] }),
      expect.objectContaining({ status: "confirmed" })
    ]));
    expect(dossier.coverageGaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ area: "packages/narrator", suggestedFiles: ["packages/narrator/src/llm.ts"] }),
      expect.objectContaining({ area: "apps/web", suggestedFiles: ["apps/web/src/App.tsx"] })
    ]));
    expect(dossier.coverageStats).toEqual({
      visitedModules: ["apps/server"],
      totalModules: 3,
      visitedFiles: 1
    });

    const legacy: SessionDossier = {
      source: "llm",
      status: "ready",
      model: "legacy-model",
      skillId: "intent-dissector",
      generatedAt: "2026-12-04T00:00:00Z",
      stepCount: 2,
      goal: "Legacy LLM goal",
      summary: "Legacy LLM summary",
      phases: [{ title: "Legacy phase", startStep: 0, endStep: 1, summary: "Read server" }],
      pivots: [],
      keyFiles: [{ file: "apps/server/src/server.ts", role: "entry" }]
    };
    const hydrated = enrichDossierWithHeuristics(legacy, {
      session: { task: "Trace full data flow across apps/server and apps/web", steps },
      graph,
      language: "zh"
    });
    expect(hydrated.source).toBe("llm");
    expect(hydrated.goal).toBe("Legacy LLM goal");
    expect(hydrated.phases[0]?.pivotStepIndices).toEqual([1]);
    expect(hydrated.subGoals?.some((g) => g.id === "goal:apps/web" && g.status === "unvisited")).toBe(true);
    expect(hydrated.coverageGaps?.some((g) => g.area === "apps/web")).toBe(true);
  });

  it("preserves middle pivot/edit keyframes above 60 steps and accepts optional structured dossier fields from LLM", async () => {
    const steps: TourStep[] = Array.from({ length: 75 }, (_, i) =>
      traceStep(i, {
        phase: i === 33 ? "edit" : "read",
        actionKind: i === 33 ? "edit" : "read",
        narrator: {
          source: "heuristic",
          status: "ready",
          title: `Step ${i}`,
          why: `Inspect #${i}`,
          whatFound: `Read item ${i}`,
          ...(i === 27 ? { discardedHypothesis: "Mid-run pivot at step 27" } : {})
        }
      })
    );

    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
      const payload = JSON.parse(String(init.body));
      const userData = JSON.parse(payload.messages[1].content);
      const sentIndices = userData.transcript.map((item: { index: number }) => item.index);
      expect(sentIndices).toContain(27);
      expect(sentIndices).toContain(33);
      expect(Array.isArray(userData.stageDigests)).toBe(true);
      expect(userData.stageDigests.length).toBeGreaterThanOrEqual(4);
      expect(userData.stageDigests.length).toBeLessThanOrEqual(12);
      expect(userData.stageDigests[0].startStep).toBe(0);
      expect(userData.stageDigests.at(-1).endStep).toBe(74);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  goal: "Inspect 75 steps",
                  summary: "Complete breakdown",
                  phases: [{ title: "All steps", startStep: 0, endStep: 74, summary: "Done" }],
                  pivots: ["Mid-run pivot at step 27"],
                  keyFiles: [{ file: "store.ts", role: "core" }],
                  subGoals: [{ id: "g1", title: "Verify store", status: "verified", stepIndices: [0, 33], files: ["store.ts"] }],
                  hypotheses: [{ id: "h1", claim: "Legacy route unused", status: "refuted", evidenceSteps: [27], pivotStep: 27 }],
                  coverageGaps: [],
                  structuredPivots: [{ stepIndex: 27, summary: "Mid-run pivot at step 27" }]
                })
              }
            }
          ]
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const skill = resolveDissectionSkill(await loadDissectionSkills(), "intent-dissector");
    const result = await synthesizeSessionDossier({ session: { task: "Long run", steps }, skill }, config);
    expect(result.source).toBe("llm");
    expect(result.subGoals).toEqual([
      expect.objectContaining({ id: "g1", title: "Verify store", status: "verified", stepIndices: [0, 33] })
    ]);
    expect(result.hypotheses).toEqual([
      expect.objectContaining({ id: "h1", status: "refuted", pivotStep: 27 })
    ]);
    expect(result.coverageGaps).toEqual([]);
    expect(result.structuredPivots).toEqual([{ stepIndex: 27, summary: "Mid-run pivot at step 27" }]);
  });

  it("consolidates 60-step alternating multi-module runs into 4-12 macro stages without micro fragmentation", () => {
    const modules = ["packages/code-graph", "packages/narrator", "apps/web"] as const;
    const actions: Array<{ phase: TourStep["phase"]; actionKind: TourStep["actionKind"] }> = [
      { phase: "search", actionKind: "grep" },
      { phase: "read", actionKind: "read" },
      { phase: "edit", actionKind: "edit" },
      { phase: "command", actionKind: "bash" }
    ];
    const steps: TourStep[] = Array.from({ length: 60 }, (_, i) => {
      const mod = modules[Math.floor(i / 20)];
      const act = actions[i % actions.length];
      const file = `${mod}/src/mod${i % 4}.ts`;
      return traceStep(i, {
        phase: act.phase,
        actionKind: act.actionKind,
        primaryFile: file,
        targetFiles: [file],
        toolSummary: `${act.actionKind} ${file}`,
        narrator: {
          source: "heuristic",
          status: "ready",
          title: `${act.actionKind} ${file}`,
          why: `Stage step ${i}`,
          whatFound: `Inspected ${file}`
        }
      });
    });

    const dossier = generateHeuristicSessionDossier({
      session: { task: "Refactor three packages cleanly", steps },
      language: "zh"
    });
    expect(dossier.phases.length).toBeGreaterThanOrEqual(4);
    expect(dossier.phases.length).toBeLessThanOrEqual(12);
    expect(dossier.phases[0].startStep).toBe(0);
    expect(dossier.phases.at(-1)?.endStep).toBe(59);
    for (let i = 0; i < dossier.phases.length; i++) {
      const ph = dossier.phases[i];
      if (i > 0) expect(ph.startStep).toBe(dossier.phases[i - 1].endStep + 1);
      expect(["discover", "implement", "verify", "plan"]).toContain(ph.stageKind);
      expect(ph.dominantModule).toBeTruthy();
      expect(ph.keyFiles?.length).toBeGreaterThan(0);
    }
    const totalEdits = dossier.phases.reduce((sum, ph) => sum + (ph.editCount ?? 0), 0);
    expect(totalEdits).toBe(15);
  });

  it("supports anthropic-messages for requestNarratorText and requestNarratorToolTurn", async () => {
    const anthropicConfig: NarratorLlmConfig = {
      ...config,
      baseUrl: "https://anthropic.invalid",
      apiStyle: "anthropic-messages",
      reasoningEffort: "medium"
    };

    const sseEvents = [
      { type: "message_start", message: { usage: { input_tokens: 40, cache_read_input_tokens: 15 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "<think>hidden</think>Vis" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ible" } },
      { type: "message_delta", usage: { output_tokens: 8 } },
      { type: "message_stop" }
    ];
    const sseBytes = Buffer.from(sseEvents.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));

    const seenRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn()
      .mockImplementationOnce(async (url: unknown, init?: RequestInit) => {
        seenRequests.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        });
        return new Response(sseBytes, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
      })
      .mockImplementationOnce(async (url: unknown, init?: RequestInit) => {
        seenRequests.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        });
        return new Response(JSON.stringify({
          content: [
            { type: "thinking", thinking: "Need step 0", signature: "sig_n1" },
            { type: "tool_use", id: "toolu_n1", name: "inspect_step", input: { stepIndex: 0 } }
          ],
          usage: { input_tokens: 60, output_tokens: 20 }
        }), { headers: { "Content-Type": "application/json" } });
      })
      .mockImplementationOnce(async (url: unknown, init?: RequestInit) => {
        seenRequests.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        });
        return new Response(JSON.stringify({
          content: [{ type: "text", text: "Step 0 reads store.ts." }],
          usage: { input_tokens: 90, output_tokens: 10 }
        }), { headers: { "Content-Type": "application/json" } });
      });

    vi.stubGlobal("fetch", fetchMock);

    const streamed: string[] = [];
    const textReply = await requestNarratorText(
      anthropicConfig,
      [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Summarize." }
      ],
      undefined,
      (delta) => streamed.push(delta)
    );
    expect(textReply).toBe("Visible");
    expect(streamed.join("")).toBe("Visible");
    expect(seenRequests[0].url).toBe("https://anthropic.invalid/v1/messages");
    expect(seenRequests[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(seenRequests[0].headers["x-api-key"]).toBe("fixture");
    expect(seenRequests[0].body).toMatchObject({
      system: "Be concise.",
      thinking: { type: "enabled", budget_tokens: 4096 },
      max_tokens: 8192
    });

    const toolSpec = [{
      name: "inspect_step",
      description: "Inspect one step",
      parameters: { type: "object", properties: { stepIndex: { type: "integer" } } }
    }];
    const conv: Array<Record<string, unknown>> = [
      { role: "system", content: "Forensic assistant" },
      { role: "user", content: "What does step 0 do?" }
    ];
    const turn1 = await requestNarratorToolTurn(anthropicConfig, conv, toolSpec);
    expect(turn1?.toolCalls).toEqual([{ id: "toolu_n1", name: "inspect_step", argumentsText: '{"stepIndex":0}' }]);
    expect(turn1?.assistantMessage._anthropicThinkingBlocks).toEqual([
      { type: "thinking", thinking: "Need step 0", signature: "sig_n1" }
    ]);

    conv.push(turn1!.assistantMessage, { role: "tool", tool_call_id: "toolu_n1", content: "Read store.ts" });
    const turn2 = await requestNarratorToolTurn(anthropicConfig, conv, toolSpec);
    expect(turn2?.text).toBe("Step 0 reads store.ts.");
    const sentMsgs = seenRequests[2].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(sentMsgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sentMsgs[1].content).toEqual(
      expect.arrayContaining([
        { type: "thinking", thinking: "Need step 0", signature: "sig_n1" },
        { type: "tool_use", id: "toolu_n1", name: "inspect_step", input: { stepIndex: 0 } }
      ])
    );
    expect(sentMsgs[2].content).toEqual([
      { type: "tool_result", tool_use_id: "toolu_n1", content: "Read store.ts" }
    ]);
  });
});
