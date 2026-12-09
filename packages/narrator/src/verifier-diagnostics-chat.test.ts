import { afterEach, describe, expect, it, vi } from "vitest";
import { extractStepEditDiff, type CodeGraph, type LlmCallTelemetry, type TourSession, type TourStep } from "@thought-tour/shared";
import {
  analyzeTrajectoryDiagnostics,
  answerNarratorQuestion,
  computeTrajectoryDiff,
  evaluateNoteDeterministic,
  evaluateNoteWithJudge,
  generateHeuristicNarratorNote,
  generateLlmNarratorNote,
  loadDissectionSkills,
  resolveDissectionSkill,
  verifyChatCitations,
  verifyNarratorNote,
  type NarratorInput,
  type NarratorLlmConfig
} from "./index.js";

const SAMPLE_GRAPH: CodeGraph = {
  repoRoot: "/repo",
  repoName: "sample",
  scannedAt: "2026-12-06T00:00:00Z",
  totalFiles: 3,
  truncated: false,
  modules: [
    { id: "src/core", name: "src/core", color: "#38bdf8", fileCount: 2, x: 0, y: 0, width: 100, height: 100 },
    { id: "src/api", name: "src/api", color: "#34d399", fileCount: 1, x: 150, y: 0, width: 100, height: 100 }
  ],
  nodes: [
    {
      id: "src/core/store.ts",
      label: "store.ts",
      moduleId: "src/core",
      language: "typescript",
      lineCount: 45,
      inDegree: 4,
      outDegree: 1,
      pageRank: 0.5,
      isEntryPoint: false,
      symbols: [
        { name: "createStore", kind: "function", startLine: 5, endLine: 25, exported: true, signature: "createStore(name: string)" },
        { name: "StoreConfig", kind: "interface", startLine: 1, endLine: 4, exported: true }
      ],
      x: 0,
      y: 0
    },
    {
      id: "src/core/cache.ts",
      label: "cache.ts",
      moduleId: "src/core",
      language: "typescript",
      lineCount: 30,
      inDegree: 1,
      outDegree: 1,
      pageRank: 0.25,
      isEntryPoint: false,
      symbols: [{ name: "warmCache", kind: "function", startLine: 4, endLine: 20, exported: true }],
      x: 0,
      y: 50
    },
    {
      id: "src/api/server.ts",
      label: "server.ts",
      moduleId: "src/api",
      language: "typescript",
      lineCount: 60,
      inDegree: 0,
      outDegree: 2,
      pageRank: 0.25,
      isEntryPoint: true,
      symbols: [{ name: "startServer", kind: "function", startLine: 10, endLine: 40, exported: true }],
      x: 150,
      y: 0
    }
  ],
  edges: [
    { id: "e1", source: "src/api/server.ts", target: "src/core/store.ts", kind: "import", symbols: ["createStore"] },
    { id: "e2", source: "src/core/cache.ts", target: "src/core/store.ts", kind: "import", symbols: ["createStore"] }
  ],
  entryPoints: ["src/api/server.ts"],
  symbolEdges: [
    { id: "se1", sourceFile: "src/api/server.ts", sourceSymbol: "startServer", targetFile: "src/core/store.ts", targetSymbol: "createStore", kind: "call", line: 18 }
  ]
};

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-06T00:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_symbol",
    toolArgs: { name: "createStore" },
    toolSummary: "Read symbol createStore",
    toolOutputPreview: "5: export function createStore(name: string) {}",
    rawReasoning: "Checking store initialization.",
    targetFiles: ["src/core/store.ts"],
    primaryFile: "src/core/store.ts",
    focusRange: { startLine: 5, endLine: 25, symbolName: "createStore" },
    blastRadiusFiles: ["src/api/server.ts", "src/core/cache.ts", "src/extra1.ts", "src/extra2.ts"],
    narrator: {
      source: "heuristic",
      status: "ready",
      title: "Read createStore",
      why: "Trace startup",
      whatFound: "createStore initializes store state"
    },
    ...patch
  };
}

const LLM_CONFIG: NarratorLlmConfig = {
  enabled: true,
  language: "zh",
  source: "manual",
  baseUrl: "http://localhost/v1",
  apiKey: "fixture",
  model: "narrator-fixture"
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Narrator Grounding Verifier, Self-Repair, Diagnostics & Agentic Chat", () => {
  it("scores clean grounded notes at 1.0 and catches fake paths, symbols, out-of-bounds lines, and invalid step refs", () => {
    const cleanInput: NarratorInput = {
      task: "Understand createStore",
      stepIndex: 0,
      phase: "read",
      actionKind: "read",
      toolSummary: "Read createStore",
      rawReasoning: "Inspecting createStore",
      targetFiles: ["src/core/store.ts"],
      primaryFile: "src/core/store.ts",
      focusRange: { startLine: 5, endLine: 25, symbolName: "createStore" },
      toolOutputPreview: "export function createStore(name: string) {}",
      graph: SAMPLE_GRAPH,
      definedSymbols: SAMPLE_GRAPH.nodes[0].symbols
    };

    const heuristic = generateHeuristicNarratorNote(cleanInput);
    const cleanReport = verifyNarratorNote(heuristic, {
      graph: SAMPLE_GRAPH,
      currentStep: makeStep(0),
      steps: [makeStep(0), makeStep(1)],
      definedSymbols: SAMPLE_GRAPH.nodes[0].symbols
    });
    expect(cleanReport.status).toBe("verified");
    expect(cleanReport.score).toBe(1);
    expect(cleanReport.issues).toHaveLength(0);

    const hallucinated = verifyNarratorNote(
      {
        ...heuristic,
        source: "llm",
        whatFound: "`createStore` calls `ghostInitializer` in `src/core/missing.ts:999` (see #42 and `L120`)."
      },
      {
        graph: SAMPLE_GRAPH,
        currentStep: makeStep(0),
        steps: [makeStep(0), makeStep(1)],
        definedSymbols: SAMPLE_GRAPH.nodes[0].symbols
      }
    );

    expect(hallucinated.status).toBe("flagged");
    expect(hallucinated.score).toBeLessThan(0.8);
    expect(hallucinated.issues.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["invalid_symbol", "invalid_path", "line_out_of_bounds", "invalid_step_ref"])
    );

    const chatReport = verifyChatCitations(
      "See `src/core/store.ts:500` and `src/api/server.ts:18` where `startServer` calls `createStore`.",
      { graph: SAMPLE_GRAPH, steps: [makeStep(0)] }
    );
    expect(chatReport.issues.some((i) => i.kind === "line_out_of_bounds" && i.token.includes("500"))).toBe(true);
  });

  it("performs 1-shot Self-Repair when Narrator LLM output cites nonexistent files and records telemetry", async () => {
    const firstBad = JSON.stringify({
      title: "分析不存在的模块",
      why: "定位缓存逻辑",
      whatFound: "在 src/phantom/ghost.ts:20 调用了 `phantomBoot`",
      nextStepUsage: "继续检查 startServer",
      pitfalls: ["注意 src/phantom/ghost.ts 空指针风险"]
    });
    const repairedGood = JSON.stringify({
      title: "精读 store.ts 的 createStore",
      why: "追踪 startServer 调用链路",
      whatFound: "在 src/core/store.ts:5 定义了 `createStore`，初始化 StoreConfig 状态",
      nextStepUsage: "供 #2 中的 src/api/server.ts 调用 `startServer`",
      pitfalls: ["createStore 被 4 个上游节点引用，调整 StoreConfig 需核对调用方"]
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: firstBad } }],
            usage: { prompt_tokens: 500, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 200 } }
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: repairedGood } }],
            usage: { prompt_tokens: 680, completion_tokens: 140, prompt_tokens_details: { cached_tokens: 450 } }
          })
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const telemetry: LlmCallTelemetry[] = [];
    const note = await generateLlmNarratorNote(
      {
        task: "Trace startServer",
        stepIndex: 0,
        phase: "read",
        actionKind: "read",
        toolSummary: "Read createStore",
        rawReasoning: "Checking store",
        targetFiles: ["src/core/store.ts"],
        primaryFile: "src/core/store.ts",
        focusRange: { startLine: 5, endLine: 25, symbolName: "createStore" },
        toolOutputPreview: "export function createStore(name: string) {}",
        graph: SAMPLE_GRAPH,
        definedSymbols: SAMPLE_GRAPH.nodes[0].symbols
      },
      {
        ...LLM_CONFIG,
        onTelemetry: (entry) => telemetry.push(entry)
      }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(note.source).toBe("llm");
    expect(note.grounding).toMatchObject({
      status: "repaired",
      repairAttempts: 1,
      score: 1
    });
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]).toMatchObject({
      role: "narrator_step",
      promptTokens: 1180,
      cachedTokens: 650,
      repairAttempts: 1,
      fallbackUsed: false,
      groundingScore: 1,
      status: "ok"
    });
  });

  it("detects doom loops, blind file paging, unverified hub edits, and tool error streaks", () => {
    const cleanSteps = [
      makeStep(0, { actionKind: "glob", toolName: "get_repo_overview", primaryFile: undefined, targetFiles: [] }),
      makeStep(1, { actionKind: "read", toolName: "read_symbol", toolArgs: { name: "createStore" }, primaryFile: "src/core/store.ts" }),
      makeStep(2, { phase: "edit", actionKind: "edit", toolName: "edit_file", primaryFile: "src/core/store.ts" }),
      makeStep(3, { actionKind: "grep", toolName: "find_references", toolArgs: { name: "createStore" }, primaryFile: "src/api/server.ts" }),
      makeStep(4, { phase: "command", actionKind: "bash", toolName: "bash", primaryFile: undefined, targetFiles: [] })
    ];
    const cleanHealth = analyzeTrajectoryDiagnostics(cleanSteps, SAMPLE_GRAPH);
    expect(cleanHealth.score).toBeGreaterThanOrEqual(90);
    expect(cleanHealth.antiPatterns).toHaveLength(0);

    const messySteps = [
      makeStep(0, { actionKind: "read", toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 1 }, primaryFile: "src/core/store.ts" }),
      makeStep(1, { actionKind: "read", toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 1 }, primaryFile: "src/core/store.ts" }),
      makeStep(2, { actionKind: "read", toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 20 }, primaryFile: "src/core/store.ts" }),
      makeStep(3, { actionKind: "summary", toolName: "find_symbol", toolSummary: "Tool request rejected", toolOutputPreview: "Symbol not found in code graph", toolArgs: { name: "missingA" } }),
      makeStep(4, { actionKind: "summary", toolName: "find_symbol", toolSummary: "Tool request rejected", toolOutputPreview: "Symbol not found in code graph", toolArgs: { name: "missingB" } }),
      makeStep(5, { phase: "edit", actionKind: "edit", toolName: "edit_file", primaryFile: "src/core/store.ts", blastRadiusFiles: ["src/api/server.ts", "src/core/cache.ts", "a.ts"] })
    ];
    const messyHealth = analyzeTrajectoryDiagnostics(messySteps, SAMPLE_GRAPH);
    expect(messyHealth.score).toBeLessThan(70);
    expect(messyHealth.antiPatterns.map((a) => a.kind)).toEqual(
      expect.arrayContaining(["doom_loop", "blind_paging", "unverified_hub_edit", "tool_error_streak"])
    );
  });

  it("runs Agentic Narrator Chat with parallel tool calls, citation verification, and telemetry", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "architecture-tour");
    const steps = [makeStep(0), makeStep(1, { primaryFile: "src/api/server.ts", targetFiles: ["src/api/server.ts"], toolSummary: "Read server.ts" })];

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "inspect_step", arguments: JSON.stringify({ stepIndex: 0 }) } },
                    { id: "c2", type: "function", function: { name: "find_references", arguments: JSON.stringify({ name: "createStore" }) } }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 400, completion_tokens: 60 }
          })
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "步骤 #1 检查了 `src/core/store.ts:5` 中的 `createStore`，该符号被 `src/api/server.ts:18` 的 `startServer` 调用。"
                }
              }
            ],
            usage: { prompt_tokens: 720, completion_tokens: 80 }
          })
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const traces: string[] = [];
    const telemetry: LlmCallTelemetry[] = [];
    const reply = await answerNarratorQuestion(
      {
        question: "createStore 在哪被调用了？",
        skill,
        graph: SAMPLE_GRAPH,
        allSteps: steps,
        activeStep: steps[1],
        recentSteps: steps,
        onToolTrace: (trace) => {
          if (trace.status !== "running") traces.push(`${trace.toolName}:${trace.status}`);
        }
      },
      {
        ...LLM_CONFIG,
        onTelemetry: (entry) => telemetry.push(entry)
      }
    );

    expect(reply.source).toBe("llm");
    expect(reply.toolTraces).toHaveLength(2);
    expect(traces).toEqual(["inspect_step:ok", "find_references:ok"]);
    expect(reply.grounding).toMatchObject({ status: "verified", score: 1 });
    expect(telemetry[0]).toMatchObject({
      role: "narrator_chat",
      toolCallCount: 2,
      groundingScore: 1,
      status: "ok"
    });
  });

  it("computes counterfactual trajectory diffs across improved, regressed, tradeoff, and non-fork branches", () => {
    const baseSteps: TourStep[] = [
      makeStep(0, { actionKind: "glob", toolName: "get_repo_overview", primaryFile: undefined, targetFiles: [] }),
      makeStep(1, { toolName: "read_symbol", toolArgs: { name: "createStore" }, primaryFile: "src/core/store.ts" }),
      makeStep(2, { toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 1 }, primaryFile: "src/core/store.ts" }),
      makeStep(3, { toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 1 }, primaryFile: "src/core/store.ts" }),
      makeStep(4, { toolName: "read_file", toolArgs: { path: "src/core/store.ts", startLine: 20 }, primaryFile: "src/core/store.ts" })
    ];
    const baseline: TourSession = {
      id: "sess-base-1",
      title: "Base trace",
      task: "Trace createStore callers",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      steps: baseSteps,
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:01:00Z"
    };

    const improvedCandidate: TourSession = {
      ...baseline,
      id: "sess-fork-good",
      title: "Fork #3 · Trace createStore",
      forkOrigin: {
        parentSessionId: baseline.id,
        parentTitle: baseline.title,
        forkedFromStepIndex: 2,
        parentTotalSteps: baseline.steps.length,
        guidance: "Use find_references to inspect src/api/server.ts",
        createdAt: "2026-12-06T00:02:00Z"
      },
      steps: [
        baseSteps[0],
        baseSteps[1],
        makeStep(2, {
          actionKind: "grep",
          toolName: "find_references",
          toolArgs: { name: "createStore" },
          primaryFile: "src/api/server.ts",
          targetFiles: ["src/api/server.ts"]
        }),
        makeStep(3, {
          actionKind: "read",
          toolName: "read_symbol",
          toolArgs: { name: "startServer" },
          primaryFile: "src/api/server.ts",
          targetFiles: ["src/api/server.ts"]
        })
      ]
    };

    const improvedDiff = computeTrajectoryDiff(baseline, improvedCandidate, SAMPLE_GRAPH);
    expect(improvedDiff.divergenceStepIndex).toBe(2);
    expect(improvedDiff.verdict).toBe("improved");
    expect(improvedDiff.deltas.healthScoreDelta).toBeGreaterThan(0);
    expect(improvedDiff.deltas.stepsDelta).toBe(-1);
    expect(improvedDiff.resolvedAntiPatterns).toContain("doom_loop");
    expect(improvedDiff.onlyInCandidateFiles).toContain("src/api/server.ts");
    expect(improvedDiff.onlyInCandidateModules).toContain("src/api");

    const regressedCandidate: TourSession = {
      ...baseline,
      id: "sess-fork-bad",
      forkOrigin: {
        parentSessionId: baseline.id,
        parentTitle: baseline.title,
        forkedFromStepIndex: 2,
        parentTotalSteps: baseline.steps.length,
        createdAt: "2026-12-06T00:02:00Z"
      },
      steps: [
        ...baseSteps,
        makeStep(5, { toolName: "find_symbol", toolSummary: "Tool request rejected", toolArgs: { name: "x" } }),
        makeStep(6, { toolName: "find_symbol", toolSummary: "Tool request rejected", toolArgs: { name: "y" } })
      ]
    };
    const regressedDiff = computeTrajectoryDiff(baseline, regressedCandidate, SAMPLE_GRAPH);
    expect(regressedDiff.verdict).toBe("regressed");
    expect(regressedDiff.introducedAntiPatterns).toContain("tool_error_streak");

    const tradeoffCandidate: TourSession = {
      ...baseline,
      id: "sess-fork-tradeoff",
      steps: [
        baseSteps[0],
        baseSteps[1],
        makeStep(2, { toolName: "find_symbol", toolSummary: "Tool request rejected", toolArgs: { name: "x" } }),
        makeStep(3, { toolName: "find_symbol", toolSummary: "Tool request rejected", toolArgs: { name: "y" } })
      ]
    };
    const tradeoffDiff = computeTrajectoryDiff(baseline, tradeoffCandidate, SAMPLE_GRAPH);
    expect(tradeoffDiff.divergenceStepIndex).toBe(2);
    expect(tradeoffDiff.verdict).toBe("tradeoff");

    const eqDiff = computeTrajectoryDiff(baseline, { ...baseline, id: "sess-clone" }, SAMPLE_GRAPH);
    expect(eqDiff.verdict).toBe("equivalent");
    expect(eqDiff.divergenceStepIndex).toBe(baseline.steps.length);
  });

  it("scores notes across 3D Judge dimensions and caps lenient LLM judges via AST grounding", async () => {
    const step = makeStep(0);
    const ctx = {
      graph: SAMPLE_GRAPH,
      currentStep: step,
      steps: [step, makeStep(1, { primaryFile: "src/api/server.ts", targetFiles: ["src/api/server.ts"] })],
      definedSymbols: SAMPLE_GRAPH.nodes[0].symbols
    };

    const groundedArchitect = evaluateNoteDeterministic(
      {
        source: "llm",
        status: "ready",
        title: "精读 createStore 入口定义",
        why: "需要核实 StoreConfig 初始化逻辑以便追踪 server.ts 调用方",
        whatFound: "在 src/core/store.ts:5 定义 createStore 并导出 StoreConfig 契约，负责初始化连接池。",
        nextStepUsage: "供 #2 中的 src/api/server.ts:18 调用 startServer 消费 createStore 返回实例。",
        pitfalls: ["createStore 为 4 入度枢纽，变更 StoreConfig 字段需同步核对 server.ts 与 cache.ts 调用方"],
        focusHint: "重点查看 src/core/store.ts:5-25 与 L1-L4",
        architectureNote: "src/core/store.ts 是核心数据底座枢纽，连接 api 与 cache 两层。",
        discardedHypothesis: "排除了直接在 api 层硬编码内存 Map 的猜想"
      },
      ctx
    );

    const genericBoilerplate = evaluateNoteDeterministic(
      {
        source: "llm",
        status: "ready",
        title: "读取文件",
        why: "查看代码",
        whatFound: "这个模块实现了核心业务逻辑，包含了一些导出内容用于后续处理。",
        pitfalls: ["注意空指针"]
      },
      ctx
    );

    const hallucinated = evaluateNoteDeterministic(
      {
        source: "llm",
        status: "ready",
        title: "错引不存在路径",
        why: "查看幻觉代码",
        whatFound: "在 src/phantom/fake.ts:999 调用 `phantomInitializer` 完成挂载。",
        focusHint: "查看 src/core/store.ts:999"
      },
      ctx
    );

    expect(groundedArchitect.overall).toBeGreaterThan(genericBoilerplate.overall);
    expect(genericBoilerplate.overall).toBeGreaterThan(hallucinated.overall);
    expect(groundedArchitect.factuality).toBeGreaterThanOrEqual(4.5);
    expect(hallucinated.factuality).toBeLessThanOrEqual(2.5);
    expect(hallucinated.factualityCappedByAst).toBe(true);

    // Lenient mock LLM Judge returns 5/5/5 on hallucinated note -> capped at <= 2.5 by AST grounding
    const lenientJudgeFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  factuality: 5,
                  architecturalDepth: 4.8,
                  actionability: 4.7,
                  rationale: "Looks great!"
                })
              }
            }
          ],
          usage: { prompt_tokens: 300, completion_tokens: 40 }
        })
      )
    );
    vi.stubGlobal("fetch", lenientJudgeFetch);

    const cappedLlmScore = await evaluateNoteWithJudge(
      {
        source: "llm",
        status: "ready",
        title: "幻觉测试",
        why: "验证封顶机制",
        whatFound: "调用了 `src/phantom/missing.ts:888` 的 `imaginaryBoot`。",
        focusHint: "L1-L10"
      },
      ctx,
      LLM_CONFIG
    );

    expect(cappedLlmScore.source).toBe("llm");
    expect(cappedLlmScore.factuality).toBe(2.5);
    expect(cappedLlmScore.factualityCappedByAst).toBe(true);
    expect(cappedLlmScore.overall).toBeLessThan(3.8);
  });

  it("packs multimodal image and file attachments into narrator chat, verifies attached citations, and retries without images on HTTP 400", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "intent-dissector");
    const samplePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const attachments = [
      {
        id: "img-1",
        kind: "image" as const,
        name: "arch.png",
        mimeType: "image/png",
        size: samplePng.length,
        dataUrl: samplePng
      },
      {
        id: "file-1",
        kind: "file" as const,
        name: "helper.ts",
        mimeType: "text/typescript",
        size: 48,
        relPath: "custom/helper.ts",
        textContent: "export function bootCustomHelper() {\n  return 42;\n}"
      }
    ];

    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("Bad Request", { status: 400 });
      })
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "如截图所示，在 `custom/helper.ts:1` 定义了 `bootCustomHelper`。"
                }
              }
            ],
            usage: { prompt_tokens: 120, completion_tokens: 24 }
          }),
          { status: 200 }
        );
      });
    vi.stubGlobal("fetch", fetchMock);

    const reply = await answerNarratorQuestion(
      {
        question: "图中高亮的 helper 文件作用是什么？",
        skill,
        recentSteps: [makeStep(0)],
        attachments
      },
      LLM_CONFIG
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstMessages = (seenBodies[0]?.messages ?? []) as Array<{ role: string; content: unknown }>;
    const firstUser = firstMessages[firstMessages.length - 1];
    expect(Array.isArray(firstUser?.content)).toBe(true);
    const firstParts = firstUser?.content as Array<{ type: string; text?: string; image_url?: { url?: string } }>;
    expect(firstParts.some((p) => p.type === "image_url" && p.image_url?.url === samplePng)).toBe(true);
    expect(firstParts[0]?.text).toContain("custom/helper.ts");
    expect(firstParts[0]?.text).toContain("bootCustomHelper");

    const retryMessages = (seenBodies[1]?.messages ?? []) as Array<{ role: string; content: unknown }>;
    const retryUser = retryMessages[retryMessages.length - 1];
    const retryParts = retryUser?.content as Array<{ type: string }>;
    expect(retryParts.some((p) => p.type === "image_url")).toBe(false);
    expect(reply.content).toContain("custom/helper.ts:1");

    const verification = verifyChatCitations(reply.content, {
      graph: SAMPLE_GRAPH,
      steps: [makeStep(0)],
      attachments
    });
    expect(verification.status).toBe("verified");
    expect(verification.issues).toHaveLength(0);
  });
});

const EDIT_OLD_TEXT = 'return run(config["matrix"]);';
const EDIT_NEW_TEXT = [
  "if (!config.matrix) {",
  '  throw new ConfigError("matrix is required");',
  "}",
  "return run(config.matrix);"
].join("\n");

function makeEditStep(index = 0): TourStep {
  const input = {
    index,
    actionKind: "edit" as const,
    toolName: "Edit",
    toolArgs: {
      file_path: "src/config.py",
      old_string: EDIT_OLD_TEXT,
      new_string: EDIT_NEW_TEXT
    },
    toolOutputPreview: "Updated src/config.py",
    primaryFile: "src/config.py",
    targetFiles: ["src/config.py"],
    focusRange: { startLine: 122, endLine: 122 }
  };
  return makeStep(index, {
    phase: "edit",
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    toolSummary: "Edit src/config.py",
    toolOutputPreview: input.toolOutputPreview,
    primaryFile: input.primaryFile,
    targetFiles: input.targetFiles,
    focusRange: input.focusRange,
    editDiff: extractStepEditDiff(input) ?? undefined,
    narrator: {
      source: "heuristic",
      status: "ready",
      title: "为配置解析补充必填校验",
      why: "旧实现直接读取 matrix 字段，缺少时会在后续执行中崩溃。",
      whatFound: "删除了直接取值执行的一行，改为先判断再抛 ConfigError。"
    }
  });
}

function makeFailingBashStep(index = 1): TourStep {
  return makeStep(index, {
    phase: "command",
    actionKind: "bash",
    toolName: "bash",
    toolArgs: { command: "pnpm vitest run src/config.test.ts" },
    toolSummary: "pnpm vitest run src/config.test.ts",
    toolOutputPreview: ["Tests  2 failed | 5 passed (7)", "FAIL src/config.test.ts", " ❯ src/config.test.ts:42:9"].join("\n"),
    primaryFile: undefined,
    targetFiles: [],
    focusRange: undefined,
    blastRadiusFiles: [],
    narrator: {
      source: "heuristic",
      status: "ready",
      title: "运行配置解析回归测试",
      why: "改动后需要确认旧行为未被破坏。",
      whatFound: "测试失败，需要复核必填校验的异常类型。"
    }
  });
}

function jsonResponse(message: Record<string, unknown>, usage = { prompt_tokens: 300, completion_tokens: 40 }): Response {
  return new Response(JSON.stringify({ choices: [{ message }], usage }), { status: 200 });
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  const last = messages[messages.length - 1];
  return typeof last?.content === "string"
    ? last.content
    : ((last?.content ?? []) as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n");
}

function toolMessageTexts(body: Record<string, unknown>): string[] {
  const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  return messages
    .filter((m) => m.role === "tool" || (m as { type?: string }).type === "function_call_output")
    .map((m) => (typeof m.content === "string" ? m.content : String(m.content ?? "")));
}

describe("Narrator chat diff & command-verification awareness", () => {
  it("passes editDiffSummary and commandVerification in the first-turn context and grounds deleted-line citations", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "intent-dissector");
    const editStep = makeEditStep(0);
    const bashStep = makeFailingBashStep(1);
    const steps = [editStep, bashStep];

    const seenBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({
          content:
            "步骤 #1 删除了旧 L122 的取值执行，并在 `src/config.py:122` 处新增 `ConfigError` 提前拦截缺失配置。"
        });
      })
    );

    const reply = await answerNarratorQuestion(
      {
        question: "为什么要删这几行？",
        skill,
        graph: SAMPLE_GRAPH,
        allSteps: steps,
        recentSteps: steps,
        activeStep: editStep
      },
      LLM_CONFIG
    );

    expect(reply.source).toBe("llm");
    expect(reply.grounding).toMatchObject({ status: "verified" });
    expect(reply.grounding?.issues).toHaveLength(0);

    const firstContext = lastUserText(seenBodies[0]);
    expect(firstContext).toContain('"editDiffSummary"');
    expect(firstContext).toContain("总计改动");
    expect(firstContext).toContain("[旧L122]");
    expect(firstContext).toContain("[新L123]");
    expect(firstContext).toContain('"diffStats"');
    expect(firstContext).toContain('"totalDeletions":1');
    expect(firstContext).toContain('"sessionChangesHint"');
    expect(firstContext).toContain('"totalEditSteps":1');

    const toolBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (_url, init) => {
        toolBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({
          content: "步骤 #2 的 `pnpm vitest run src/config.test.ts` 失败，报错位置在 `src/config.test.ts:42`。"
        });
      })
    );

    const bashReply = await answerNarratorQuestion(
      {
        question: "测试为什么挂了？",
        skill,
        graph: SAMPLE_GRAPH,
        allSteps: steps,
        recentSteps: steps,
        activeStep: bashStep
      },
      LLM_CONFIG
    );

    const bashContext = lastUserText(toolBodies[0]);
    expect(bashContext).toContain('"commandVerification"');
    expect(bashContext).toContain('"status":"failed"');
    expect(bashContext).toContain("src/config.test.ts");
    expect(bashContext).toContain('"failureLocations"');
    expect(bashReply.source).toBe("llm");
    expect(bashReply.grounding?.issues).toHaveLength(0);
  });

  it("executes get_session_changes overview, single-file diff history, and inspect_step with diff/verification payloads", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "change-impact");
    const editStep = makeEditStep(0);
    const bashStep = makeFailingBashStep(1);
    const steps = [editStep, bashStep];

    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({
          content: null,
          tool_calls: [
            { id: "t1", type: "function", function: { name: "get_session_changes", arguments: "{}" } },
            {
              id: "t2",
              type: "function",
              function: { name: "get_session_changes", arguments: JSON.stringify({ file: "config.py" }) }
            },
            { id: "t3", type: "function", function: { name: "inspect_step", arguments: JSON.stringify({ stepIndex: 0 }) } },
            { id: "t4", type: "function", function: { name: "inspect_step", arguments: JSON.stringify({ stepIndex: 1 }) } }
          ]
        });
      })
      .mockImplementationOnce(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({
          content: "会话共修改 1 个文件：`src/config.py` 新增 4 行、删除 1 行；同时测试在 `src/config.test.ts:42` 失败。"
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    const traces: string[] = [];
    const reply = await answerNarratorQuestion(
      {
        question: "这次会话一共改了哪些文件？config.py 具体怎么改的？",
        skill,
        graph: SAMPLE_GRAPH,
        allSteps: steps,
        recentSteps: steps,
        activeStep: editStep,
        onToolTrace: (trace) => {
          if (trace.status !== "running") traces.push(`${trace.toolName}:${trace.summary}`);
        }
      },
      LLM_CONFIG
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reply.source).toBe("llm");
    expect(reply.toolTraces).toHaveLength(4);
    expect(traces.some((t) => t.startsWith("get_session_changes:Session changes (1 files, +4/-1)"))).toBe(true);
    expect(traces.some((t) => t.startsWith("get_session_changes:Diff history for src/config.py"))).toBe(true);
    expect(traces.some((t) => t.startsWith("inspect_step:"))).toBe(true);

    const toolOutputs = toolMessageTexts(seenBodies[1]);
    expect(toolOutputs).toHaveLength(4);

    const overview = toolOutputs[0];
    expect(overview).toContain('"totalFiles":1');
    expect(overview).toContain('"totalEditSteps":1');
    expect(overview).toContain('"totalAdditions":4');
    expect(overview).toContain('"totalDeletions":1');
    expect(overview).toContain('"src/config.py"');
    expect(overview).toContain('"changeKind":"modify"');
    expect(overview).toContain('"reasons"');
    expect(overview).toContain('"stepIndices":[0]');

    const fileHistory = toolOutputs[1];
    expect(fileHistory).toContain('"filePath":"src/config.py"');
    expect(fileHistory).toContain('"hunks"');
    expect(fileHistory).toContain('"stepNumber":1');
    expect(fileHistory).toContain("[旧L122]");
    expect(fileHistory.length).toBeLessThanOrEqual(6_500);

    const inspected = toolOutputs[2];
    expect(inspected).toContain('"editDiffSummary"');
    expect(inspected).toContain('"diffStats":{"files":1,"totalAdditions":4,"totalDeletions":1}');
    expect(inspected).toContain("+4 / -1");
    expect(inspected).not.toContain(EDIT_NEW_TEXT);
    expect(inspected).toContain("<已省略");

    const inspectedBash = toolOutputs[3];
    expect(inspectedBash).toContain('"commandVerification"');
    expect(inspectedBash).toContain('"status":"failed"');
    expect(inspectedBash).toContain('"failedCount":2');
    expect(inspectedBash).toContain('"failureLocations"');
    expect(inspectedBash).toContain("src/config.test.ts");
    expect(inspectedBash).not.toContain('"editDiffSummary"');
  });

  it("summarizes editDiff and commandVerification in the heuristic fallback when the LLM is disabled", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "intent-dissector");
    const editStep = makeEditStep(0);
    const bashStep = makeFailingBashStep(1);
    const steps = [editStep, bashStep];

    const editReply = await answerNarratorQuestion(
      { question: "为什么要删这几行？", skill, allSteps: steps, recentSteps: steps, activeStep: editStep },
      { ...LLM_CONFIG, enabled: false }
    );

    expect(editReply.source).toBe("heuristic");
    expect(editReply.content).toContain("代码改动");
    expect(editReply.content).toContain("新增 4 行");
    expect(editReply.content).toContain("删除 1 行");
    expect(editReply.content).toContain("src/config.py");
    expect(editReply.content).toContain("删除旧 L122");
    expect(editReply.content).toContain("新增新 L122");

    const bashReply = await answerNarratorQuestion(
      { question: "测试为什么挂了？", skill, allSteps: steps, recentSteps: steps, activeStep: bashStep },
      { ...LLM_CONFIG, enabled: false }
    );

    expect(bashReply.source).toBe("heuristic");
    expect(bashReply.content).toContain("命令验证");
    expect(bashReply.content).toContain("失败");
    expect(bashReply.content).toContain("2 项失败");
    expect(bashReply.content).toContain("src/config.test.ts:42");
  });
});
