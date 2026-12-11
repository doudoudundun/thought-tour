import { describe, expect, it } from "vitest";
import type { CodeGraph, CodeNode, TourSession, TourStep } from "@thought-tour/shared";
import {
  activeFocusHeight,
  activeFocusWidth,
  buildExplorationGraph,
  describeExplorationEdge,
  explorationNodeHeight,
  explorationNodeWidth,
  satelliteNodeHeight,
  satelliteNodeWidth,
  type BuildExplorationOptions
} from "./explorationGraph.js";

const serverEntry = "apps/server/src/index.ts";
const loader = "apps/server/src/loader.ts";
const narratorCore = "packages/narrator/src/heuristic.ts";
const narratorCfg = "packages/narrator/src/config.ts";
const time = "2026-12-04T00:00:00.000Z";

function codeNode(
  file: string,
  moduleId: string,
  index: number,
  symbols: CodeNode["symbols"] = []
): CodeNode {
  return {
    id: file,
    label: file,
    language: "typescript",
    moduleId,
    lineCount: 60,
    inDegree: index + 1,
    outDegree: index + 2,
    pageRank: 0,
    isEntryPoint: file === serverEntry,
    symbols,
    x: index * 313 + 120,
    y: -480
  };
}

const graph: CodeGraph = {
  repoRoot: "/repo",
  repoName: "repo",
  scannedAt: time,
  totalFiles: 4,
  truncated: false,
  modules: [
    { id: "apps/server", name: "apps/server", color: "#8adac3", fileCount: 2, x: 0, y: 0, width: 100, height: 100 },
    { id: "packages/narrator", name: "packages/narrator", color: "#60a5fa", fileCount: 2, x: 200, y: 0, width: 100, height: 100 }
  ],
  nodes: [
    codeNode(serverEntry, "apps/server", 0, [
      { name: "bootServer", kind: "function", startLine: 10, endLine: 25, exported: true }
    ]),
    codeNode(loader, "apps/server", 1, [
      { name: "loadConfig", kind: "function", startLine: 5, endLine: 18, exported: true }
    ]),
    codeNode(narratorCore, "packages/narrator", 2, [
      { name: "splitSentences", kind: "function", startLine: 37, endLine: 43, exported: false },
      { name: "extractIntent", kind: "function", startLine: 45, endLine: 60, exported: true }
    ]),
    codeNode(narratorCfg, "packages/narrator", 3)
  ],
  entryPoints: [serverEntry],
  edges: [
    { id: "srv-load", source: serverEntry, target: loader, kind: "import" },
    { id: "load-nar", source: loader, target: narratorCore, kind: "export" },
    { id: "nar-cfg", source: narratorCore, target: narratorCfg, kind: "require" }
  ]
};

function step(index: number, data: Partial<TourStep>): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: time,
    phase: "read",
    actionKind: "read",
    toolSummary: "Inspect a file",
    rawReasoning: "",
    targetFiles: [],
    blastRadiusFiles: [],
    narrator: {
      source: "heuristic",
      status: "ready",
      title: "Inspect a file",
      why: "Check the implementation",
      whatFound: ""
    },
    ...data
  };
}

const steps = [
  step(0, { phase: "think", actionKind: "thought" }),
  step(1, {
    primaryFile: serverEntry,
    focusRange: { startLine: 10, endLine: 20 },
    blastRadiusFiles: [narratorCore, loader, serverEntry],
    narrator: {
      source: "llm",
      status: "ready",
      title: "步骤 2：检查服务启动入口",
      why: "定位服务初始化",
      whatFound: ""
    }
  }),
  step(2, {
    phase: "search",
    actionKind: "grep",
    primaryFile: loader,
    targetFiles: [loader],
    searchHits: [
      { file: loader, line: 5 },
      { file: narratorCore, line: 39 },
      { file: narratorCfg, line: 12 }
    ],
    narrator: {
      source: "llm",
      status: "ready",
      title: "搜索配置加载",
      transitionLabel: "搜索线索",
      why: "定位配置入口",
      whatFound: ""
    }
  }),
  step(3, {
    primaryFile: narratorCore,
    targetFiles: [narratorCore],
    focusRange: { startLine: 38, endLine: 55, symbolName: "splitSentences" },
    narrator: {
      source: "llm",
      status: "ready",
      title: "精读意图拆分逻辑",
      why: "查看语义拆分细节",
      whatFound: ""
    }
  }),
  step(4, {
    phase: "edit",
    actionKind: "edit",
    primaryFile: loader,
    targetFiles: [loader, narratorCfg],
    narrator: {
      source: "llm",
      status: "ready",
      title: "修改配置解析器",
      why: "补齐默认加载策略",
      whatFound: ""
    }
  })
];

function session(activeStepIndex: number, timeline = steps): TourSession {
  return {
    id: "tour",
    title: "Fixture",
    task: "Explore the repository",
    repoRoot: graph.repoRoot,
    sourceKind: "dsh-replay",
    status: "completed",
    steps: timeline,
    activeStepIndex,
    liveFollow: false,
    createdAt: time,
    updatedAt: time
  };
}

function explore(index: number, options: boolean | BuildExplorationOptions = false) {
  return buildExplorationGraph(graph, session(index), options);
}

describe("exploration graph", () => {
  it("stays empty with zero domains before the first file discovery", () => {
    const empty = { nodes: [], edges: [], domains: [], hiddenCandidates: [], excludedCandidates: [] };
    expect(buildExplorationGraph(graph, null)).toEqual(empty);
    expect(buildExplorationGraph(graph, session(0, []))).toEqual(empty);
    expect(explore(-1, true)).toEqual(empty);
    expect(explore(0, { revealScope: "active" })).toEqual(empty);
    expect(buildExplorationGraph(graph, { ...session(2), repoRoot: "/other" })).toEqual(empty);
  });

  it("ignores broad unanchored workspace listings so step 1 stays clean", () => {
    const broadListStep = step(0, {
      phase: "search",
      actionKind: "glob",
      targetFiles: Array.from({ length: 30 }, (_, i) => `apps/server/src/f-${i}.ts`)
    });
    const res = buildExplorationGraph(graph, session(0, [broadListStep]));
    expect(res.nodes).toEqual([]);
    expect(res.domains).toEqual([]);
  });

  it("stacks module domains vertically with dense vertical spine ordering", () => {
    const res = explore(3);
    expect(res.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    const [d0, d1] = res.domains;
    expect(d0.x).toBe(0);
    expect(d1.x).toBe(0);
    expect(d0.col).toBe(0);
    expect(d1.col).toBe(0);
    expect(d0.row).toBe(0);
    expect(d1.row).toBe(1);
    expect(d1.y).toBeGreaterThanOrEqual(d0.y + d0.height);

    const serverNode = res.nodes.find((n) => n.file === serverEntry)!;
    const loaderNode = res.nodes.find((n) => n.file === loader)!;
    expect(serverNode.lane).toBe("spine");
    expect(loaderNode.lane).toBe("spine");
    expect(loaderNode.x).toBe(serverNode.x);
    expect(loaderNode.y).toBeGreaterThanOrEqual(serverNode.y + serverNode.height);
  });

  it("builds progressively while anchored on early steps and highlights clicked steps without pruning later nodes", () => {
    const live2 = buildExplorationGraph(graph, session(1, steps.slice(0, 2)));
    expect(live2.nodes.map((n) => n.file)).toEqual([serverEntry]);
    expect(live2.domains.map((d) => d.id)).toEqual(["apps/server"]);
    expect(live2.nodes[0]).toMatchObject({ active: true, upcoming: false, isFrontier: true });

    const live3 = buildExplorationGraph(graph, session(1, steps.slice(0, 3)));
    expect(live3.nodes.map((n) => n.file)).toEqual([serverEntry, loader]);
    expect(live3.nodes.find((n) => n.file === serverEntry)).toMatchObject({
      active: true,
      upcoming: false,
      isFrontier: false
    });
    expect(live3.nodes.find((n) => n.file === loader)).toMatchObject({
      active: false,
      upcoming: true,
      isFrontier: true
    });

    const live4 = buildExplorationGraph(graph, session(1, steps.slice(0, 4)));
    expect(live4.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    expect(live4.nodes.find((n) => n.file === narratorCore)).toMatchObject({
      active: false,
      upcoming: true,
      isFrontier: true
    });

    // Clicking step 3 highlights narratorCore & its trail while keeping step 4's edit visible
    const clicked3 = explore(3);
    expect(clicked3.nodes.find((n) => n.file === narratorCore)).toMatchObject({
      active: true,
      upcoming: false
    });
    expect(clicked3.nodes.find((n) => n.file === loader)?.primarySteps).toEqual([2, 4]);
    expect(
      clicked3.edges.find((e) => e.kind === "trail" && e.to === narratorCore)
    ).toMatchObject({ active: true, stepIndex: 3, reached: true, upcoming: false });
  });

  it("preserves clicked trail active highlight when the same file pair repeats in a later step", () => {
    const repeatedTimeline = [
      step(0, { primaryFile: serverEntry }),
      step(1, { primaryFile: loader, narrator: { source: "llm", status: "ready", title: "首次进 loader", transitionLabel: "首次跳转", why: "第一次进入", whatFound: "" } }),
      step(2, { primaryFile: serverEntry }),
      step(3, { primaryFile: loader, narrator: { source: "llm", status: "ready", title: "再次进 loader", transitionLabel: "二次跳转", why: "第二次进入", whatFound: "" } })
    ];
    const atStep1 = buildExplorationGraph(graph, session(1, repeatedTimeline));
    const edgeAt1 = atStep1.edges.find((e) => e.id === `trail:${JSON.stringify([serverEntry, loader])}`);
    expect(edgeAt1).toMatchObject({
      active: true,
      fromStepIndex: 0,
      stepIndex: 1,
      label: "首次跳转",
      reached: true,
      upcoming: false
    });

    const atStep3 = buildExplorationGraph(graph, session(3, repeatedTimeline));
    const edgeAt3 = atStep3.edges.find((e) => e.id === `trail:${JSON.stringify([serverEntry, loader])}`);
    expect(edgeAt3).toMatchObject({
      active: true,
      fromStepIndex: 2,
      stepIndex: 3,
      label: "二次跳转",
      reached: true,
      upcoming: false
    });
  });

  it("supports strict step-by-step revealScope='active' and hides undiscovered domains on rewind", () => {
    const step1 = explore(1, { revealScope: "active" });
    expect(step1.domains.map((d) => d.id)).toEqual(["apps/server"]);
    expect(step1.domains[0]).toMatchObject({ color: "#8adac3", fileCount: 1 });

    // Step 2 secondary candidate hits in `packages/narrator` stay tucked into hiddenCandidates while showCandidates=false
    const step2Collapsed = explore(2, { revealScope: "active" });
    expect(step2Collapsed.domains.map((d) => d.id)).toEqual(["apps/server"]);
    expect(step2Collapsed.hiddenCandidates.map((c) => c.file)).toEqual([narratorCore, narratorCfg]);

    // Stepping into `packages/narrator` in step 3 naturally materializes the second module band
    const step3 = explore(3, { revealScope: "active" });
    expect(step3.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    expect(step3.domains[1]).toMatchObject({ color: "#60a5fa", row: 1, col: 0 });

    // Rewinding back to step 1 hides the undiscovered second domain cleanly
    expect(explore(1, { revealScope: "active" }).domains.map((d) => d.id)).toEqual(["apps/server"]);
  });

  it("preserves dense symbols, focus ranges, summaries, and graph degrees across active and inactive spine cards", () => {
    const step3 = explore(3);
    const active = step3.nodes.find((n) => n.file === narratorCore)!;
    expect(active).toMatchObject({
      active: true,
      lane: "spine",
      width: activeFocusWidth,
      height: activeFocusHeight,
      focusRangeLabel: "L38–55",
      focusedSymbols: ["splitSentences", "extractIntent"],
      summary: "精读意图拆分逻辑",
      actionKind: "read",
      inDegree: 3,
      outDegree: 4,
      isEntryPoint: false,
      primarySteps: [3]
    });

    const serverNode = step3.nodes.find((n) => n.file === serverEntry)!;
    expect(serverNode).toMatchObject({
      active: false,
      width: explorationNodeWidth,
      height: explorationNodeHeight,
      focusRangeLabel: "L10–20",
      focusedSymbols: ["bootServer"],
      summary: "检查服务启动入口",
      isEntryPoint: true,
      inDegree: 1,
      outDegree: 2
    });

    const step4 = explore(4);
    const prevActive = step4.nodes.find((n) => n.file === narratorCore)!;
    expect(prevActive).toMatchObject({
      active: false,
      width: explorationNodeWidth,
      height: explorationNodeHeight,
      focusedSymbols: ["splitSentences", "extractIntent"],
      focusRangeLabel: "L38–55",
      summary: "精读意图拆分逻辑"
    });
  });

  it("places candidates in the right satellite lane without shifting spine coordinates", () => {
    const spineOnly = explore(3, { showCandidates: false, revealScope: "active" });
    expect(spineOnly.nodes.map((n) => n.file)).toEqual([serverEntry, loader, narratorCore]);
    expect(spineOnly.hiddenCandidates.map((c) => c.file)).toEqual([narratorCfg]);

    const expanded = explore(3, { showCandidates: true, revealScope: "active" });
    expect(expanded.hiddenCandidates).toEqual([]);
    const candidate = expanded.nodes.find((n) => n.file === narratorCfg)!;
    const narratorSpine = expanded.nodes.find((n) => n.file === narratorCore)!;
    expect(candidate).toMatchObject({
      lane: "satellite",
      width: satelliteNodeWidth,
      height: satelliteNodeHeight
    });
    expect(candidate.x).toBeGreaterThan(narratorSpine.x + narratorSpine.width);

    for (const sNode of spineOnly.nodes) {
      const match = expanded.nodes.find((n) => n.file === sNode.file)!;
      expect({ x: match.x, y: match.y }).toEqual({ x: sNode.x, y: sNode.y });
    }
  });

  it("keeps node coordinates overlap-free even with a large candidate batch", () => {
    const batch = Array.from({ length: 40 }, (_, i) => `apps/server/src/m-${i}.ts`);
    const timeline = [
      ...steps,
      step(5, { phase: "search", actionKind: "glob", primaryFile: loader, targetFiles: batch })
    ];
    const res = buildExplorationGraph(graph, session(5, timeline), { showCandidates: true });
    for (const [i, a] of res.nodes.entries()) {
      for (const b of res.nodes.slice(0, i)) {
        const horizOverlap = a.x < b.x + b.width && a.x + a.width > b.x;
        const vertOverlap = a.y < b.y + b.height && a.y + a.height > b.y;
        expect(horizOverlap && vertOverlap).toBe(false);
      }
    }
  });

  it("reveals static import/export edges cleanly in both active and built modes", () => {
    expect(explore(1, { revealScope: "active" }).edges.filter((e) => e.kind === "dependency")).toEqual([]);
    const atStep2 = explore(2, { revealScope: "active" });
    expect(atStep2.edges.filter((e) => e.kind === "dependency")).toMatchObject([
      { from: serverEntry, to: loader, relationship: "import" }
    ]);
    const atStep3 = explore(3, { revealScope: "active" });
    expect(atStep3.edges.filter((e) => e.kind === "dependency")).toMatchObject([
      { from: serverEntry, to: loader, relationship: "import" },
      { from: loader, to: narratorCore, relationship: "export" }
    ]);

    const builtAt1 = explore(1);
    expect(
      builtAt1.edges.find((e) => e.kind === "dependency" && e.from === serverEntry && e.to === loader)
    ).toMatchObject({ activeRelated: true, upcoming: true, reached: false });
  });

  it("supports on-demand blast overlays including nodes across hidden candidates or unseen modules", () => {
    const baseline = explore(1, { revealScope: "active" });
    const overlays = explore(1, { showBlast: true, revealScope: "active" });
    expect(overlays.nodes.find((n) => n.file === loader)).toMatchObject({
      kind: "blast",
      affected: true,
      lane: "satellite"
    });
    expect(overlays.nodes.find((n) => n.file === narratorCore)).toMatchObject({
      kind: "blast",
      affected: true,
      lane: "satellite"
    });
    expect(overlays.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    expect(explore(1, { revealScope: "active" })).toEqual(baseline);

    const builtOverlays = explore(1, { showBlast: true });
    expect(builtOverlays.nodes.find((n) => n.file === loader)?.affected).toBe(true);
    expect(builtOverlays.nodes.find((n) => n.file === narratorCore)?.affected).toBe(true);
  });

  it("records trail step spans and summaries on exploration edges", () => {
    const res = explore(2);
    const trail = res.edges.find((edge) => edge.kind === "trail" && edge.to === loader);
    expect(trail).toMatchObject({
      from: serverEntry,
      to: loader,
      fromStepIndex: 1,
      stepIndex: 2,
      label: "搜索线索",
      summary: "定位配置入口",
      active: true,
      reached: true,
      upcoming: false
    });
  });

  it("describes dependency, trail, clue, and blast edges cleanly for hover tooltips", () => {
    const res = explore(3, { showCandidates: true, showBlast: true });
    const importEdge = res.edges.find((e) => e.kind === "dependency" && e.relationship === "import")!;
    const exportEdge = res.edges.find((e) => e.kind === "dependency" && e.relationship === "export")!;
    const trailEdge = res.edges.find((e) => e.kind === "trail" && e.to === loader)!;

    expect(describeExplorationEdge(importEdge, graph)).toEqual({
      badge: "静态依赖 · import",
      direction: "index.ts → loader.ts",
      detail: "index.ts 通过 import 引入了 apps/server/src/loader.ts",
      symbolsHint: "目标符号：loadConfig"
    });

    expect(describeExplorationEdge(exportEdge, graph)).toEqual({
      badge: "静态导出 · export",
      direction: "loader.ts → heuristic.ts",
      detail: "loader.ts 重新导出（export）了 packages/narrator/src/heuristic.ts 的模块接口",
      symbolsHint: "目标符号：splitSentences · extractIntent"
    });

    expect(
      describeExplorationEdge(
        {
          id: "require:test",
          from: narratorCore,
          to: narratorCfg,
          kind: "dependency",
          relationship: "require"
        },
        graph
      )
    ).toEqual({
      badge: "静态依赖 · require",
      direction: "heuristic.ts → config.ts",
      detail: "heuristic.ts 通过 require 加载了 packages/narrator/src/config.ts",
      symbolsHint: undefined
    });

    expect(describeExplorationEdge(trailEdge, graph)).toEqual({
      badge: "探索轨迹 · 第 2→3 步",
      direction: "index.ts → loader.ts",
      detail: "搜索线索：定位配置入口"
    });

    const clueStep = step(1, {
      phase: "search",
      actionKind: "grep",
      primaryFile: serverEntry,
      discoveredFiles: [
        { file: serverEntry, role: "focus" },
        { file: narratorCfg, role: "candidate", reason: "grep hit config" }
      ]
    });
    const clueRes = buildExplorationGraph(graph, session(1, [steps[0], clueStep]), {
      showCandidates: true
    });
    const clueEdge = clueRes.edges.find((e) => e.kind === "clue")!;
    expect(describeExplorationEdge(clueEdge, graph)).toEqual({
      badge: "搜索线索 · 第 2 步",
      direction: "index.ts → config.ts",
      detail: "探索 index.ts 时顺带发现的候选关联文件（grep hit config），目前无直接静态依赖边"
    });

    const blastRes = explore(1, { showBlast: true, revealScope: "active" });
    const blastEdge = blastRes.edges.find((e) => e.kind === "blast" && e.to === loader)!;
    expect(describeExplorationEdge(blastEdge, graph)).toEqual({
      badge: "改动影响 · Blast Radius",
      direction: "index.ts → loader.ts",
      detail: "修改 index.ts 时，apps/server/src/loader.ts 位于其上游依赖影响半径内，建议联动验证"
    });
  });

  it("marks pivot transitions from dossier/discardedHypothesis and formats AST symbolEdges on dependency tooltips", () => {
    const richGraph: CodeGraph = {
      ...graph,
      edges: [
        { id: "srv-load", source: serverEntry, target: loader, kind: "import", symbols: ["loadConfig"] }
      ],
      symbolEdges: [
        {
          id: "call-1",
          sourceFile: serverEntry,
          sourceSymbol: "bootServer",
          targetFile: loader,
          targetSymbol: "loadConfig",
          kind: "call",
          line: 14
        }
      ]
    };

    const pivotSession: TourSession = {
      ...session(2),
      dossier: {
        source: "heuristic",
        status: "ready",
        skillId: "intent-dissector",
        generatedAt: time,
        stepCount: steps.length,
        goal: "Trace",
        summary: "Summary",
        phases: [{ title: "定位入口", startStep: 0, endStep: 2, summary: "Entry" }],
        pivots: ["Search shifted"],
        keyFiles: [],
        structuredPivots: [{ stepIndex: 2, summary: "Pivoted to loader" }]
      }
    };

    const result = buildExplorationGraph(richGraph, pivotSession, { showCandidates: true });
    const trail = result.edges.find((e) => e.kind === "trail" && e.to === loader)!;
    expect(trail.isPivot).toBe(true);
    expect(trail.phaseTitle).toBe("定位入口");
    expect(describeExplorationEdge(trail, richGraph).badge).toBe("探索转折 · 第 2→3 步");

    const loaderNode = result.nodes.find((n) => n.file === loader)!;
    expect(loaderNode.hasPivot).toBe(true);

    const dep = result.edges.find((e) => e.kind === "dependency")!;
    expect(describeExplorationEdge(dep, richGraph).symbolsHint).toBe("调用/引用：bootServer→loadConfig");
  });

  it("isolates nodes and edges to the active phase when revealScope='phase'", () => {
    const phasedSession: TourSession = {
      ...session(2),
      dossier: {
        source: "heuristic",
        status: "ready",
        skillId: "intent-dissector",
        generatedAt: time,
        stepCount: steps.length,
        goal: "Trace",
        summary: "Summary",
        phases: [
          { title: "阶段 1", startStep: 0, endStep: 1, summary: "Server scan" },
          { title: "阶段 2", startStep: 2, endStep: 3, summary: "Loader & web" }
        ],
        pivots: [],
        keyFiles: []
      }
    };

    const phase2 = buildExplorationGraph(graph, phasedSession, {
      revealScope: "phase",
      showCandidates: false
    });
    expect(phase2.nodes.map((n) => n.file)).toEqual([loader, narratorCore]);
    expect(phase2.nodes.every((n) => n.steps.every((s) => s >= 2 && s <= 3))).toBe(true);
    expect(phase2.edges.some((e) => e.kind === "trail" && e.from === loader && e.to === narratorCore)).toBe(true);
    expect(phase2.edges.some((e) => e.from === serverEntry || e.to === serverEntry)).toBe(false);
  });

  it("folds noise-only candidates (tests/, runs/, discardedHypothesis) into excludedCandidates and reveals them when showExcluded is true", () => {
    const noiseTest = "tests/test_orchestrator.py";
    const noiseRun = "runs/20261208/capture_entry.py";
    const discardedCore = "packages/narrator/src/legacy.ts";
    const visitedTest = "tests/test_core_contract.py";

    const noisyTimeline: TourStep[] = [
      step(0, {
        phase: "search",
        actionKind: "grep",
        primaryFile: serverEntry,
        discoveredFiles: [
          { file: serverEntry, role: "focus" },
          { file: noiseTest, role: "candidate", reason: "grep hit test fixture" },
          { file: noiseRun, role: "candidate", reason: "run capture artifact" },
          { file: discardedCore, role: "candidate", reason: "legacy shim candidate" }
        ],
        narrator: {
          source: "llm",
          status: "ready",
          title: "检索核心入口",
          why: "定位入口并排查无关分支",
          whatFound: "",
          discardedHypothesis: `最初怀疑 ${discardedCore} 参与调度，核对后已排除`
        }
      }),
      step(1, {
        phase: "read",
        actionKind: "read",
        primaryFile: visitedTest,
        targetFiles: [visitedTest],
        narrator: {
          source: "llm",
          status: "ready",
          title: "精读契约测试",
          why: "验证边界条件",
          whatFound: ""
        }
      })
    ];

    const folded = buildExplorationGraph(graph, session(1, noisyTimeline), {
      showCandidates: true,
      showExcluded: false
    });

    expect(folded.nodes.map((n) => n.file)).toEqual([serverEntry, visitedTest]);
    expect(folded.domains.map((d) => d.id)).toEqual(["apps/server", "tests"]);
    expect(folded.edges.some((e) => e.to === noiseTest || e.to === noiseRun)).toBe(false);
    expect(folded.excludedCandidates).toEqual([
      {
        file: noiseTest,
        stepIndex: 0,
        reason: "grep hit test fixture",
        moduleId: "tests"
      },
      {
        file: noiseRun,
        stepIndex: 0,
        reason: "run capture artifact",
        moduleId: "runs"
      },
      {
        file: discardedCore,
        stepIndex: 0,
        reason: "legacy shim candidate",
        moduleId: "packages/narrator"
      }
    ]);

    const revealed = buildExplorationGraph(graph, session(1, noisyTimeline), {
      showCandidates: false,
      showExcluded: true
    });
    expect(revealed.excludedCandidates).toEqual(folded.excludedCandidates);
    expect(revealed.nodes.find((n) => n.file === noiseTest)).toMatchObject({
      lane: "satellite",
      excluded: true
    });
    expect(revealed.nodes.find((n) => n.file === noiseRun)).toMatchObject({
      lane: "satellite",
      excluded: true
    });
    expect(revealed.nodes.find((n) => n.file === discardedCore)).toMatchObject({
      lane: "satellite",
      excluded: true
    });
    expect(revealed.nodes.find((n) => n.file === visitedTest)?.excluded).toBeUndefined();
    expect(revealed.domains.map((d) => d.id)).toEqual(["apps/server", "tests", "runs", "packages/narrator"]);
  });

  it("marks parallel-turn trail edges and enriches symbol causal bridge labels", () => {
    const sharedThought = "Need to inspect both loader and Orchestrator implementation in parallel.";
    const parallelTimeline: TourStep[] = [
      step(0, {
        phase: "read",
        actionKind: "read",
        primaryFile: serverEntry,
        rawReasoning: sharedThought,
        narrator: {
          source: "llm",
          status: "ready",
          title: "读取入口",
          why: "起点",
          whatFound: ""
        }
      }),
      step(1, {
        phase: "read",
        actionKind: "read",
        primaryFile: loader,
        rawReasoning: sharedThought,
        toolArgs: { name: "Orchestrator" },
        narrator: {
          source: "llm",
          status: "ready",
          title: "并行检查加载器",
          why: "查看配置如何传入 Orchestrator",
          whatFound: ""
        }
      }),
      step(2, {
        phase: "read",
        actionKind: "read",
        primaryFile: narratorCore,
        rawReasoning: "Now trace how splitSentences normalizes narrator prompts.",
        focusRange: { startLine: 37, endLine: 45, symbolName: "splitSentences" },
        narrator: {
          source: "llm",
          status: "ready",
          title: "精读拆分器",
          why: "继续沿符号链路往下读",
          whatFound: ""
        }
      })
    ];

    const res = buildExplorationGraph(graph, session(2, parallelTimeline));
    const parallelEdge = res.edges.find(
      (e) => e.kind === "trail" && e.from === serverEntry && e.to === loader
    )!;
    expect(parallelEdge.isParallel).toBe(true);
    expect(parallelEdge.label).toBe("⇄ 并行 · Orchestrator");
    expect(describeExplorationEdge(parallelEdge, graph).badge).toBe("并行探索 · 第 1→2 步");

    const sequentialSymbolEdge = res.edges.find(
      (e) => e.kind === "trail" && e.from === loader && e.to === narratorCore
    )!;
    expect(sequentialSymbolEdge.isParallel).toBeUndefined();
    expect(sequentialSymbolEdge.label).toBe("→ splitSentences");
  });

  it("marks cross-turn trail hops with isNewTurn and turn labels instead of treating them as parallel", () => {
    const sameReasoning = "Continue exploring the next file from the repository architecture.";
    const multiTurnTimeline = [
      step(0, {
        turnIndex: 1,
        turnPrompt: "第一轮分析入口",
        phase: "read",
        actionKind: "read",
        primaryFile: serverEntry,
        rawReasoning: sameReasoning
      }),
      step(1, {
        turnIndex: 2,
        turnPrompt: "第二轮追踪加载器",
        phase: "read",
        actionKind: "read",
        primaryFile: loader,
        rawReasoning: sameReasoning
      })
    ];

    const res = buildExplorationGraph(graph, session(1, multiTurnTimeline));
    const hop = res.edges.find(
      (e) => e.kind === "trail" && e.from === serverEntry && e.to === loader
    )!;
    expect(hop.isNewTurn).toBe(true);
    expect(hop.turnIndex).toBe(2);
    expect(hop.isParallel).toBeUndefined();
    expect(hop.label).toContain("第 2 轮");
    expect(describeExplorationEdge(hop, graph).badge).toContain("新轮次 · 第 2 轮");
  });

  it("collapses modules into cluster nodes, suppresses internal self-loops, and re-routes cross-module edges", () => {
    const collapsed = buildExplorationGraph(graph, session(4, steps), {
      collapsedModules: new Set(["apps/server"])
    });

    const serverDomain = collapsed.domains.find((d) => d.id === "apps/server")!;
    expect(serverDomain.collapsed).toBe(true);
    expect(serverDomain.fileCount).toBe(2);

    const clusterNode = collapsed.nodes.find((n) => n.isCollapsedCluster && n.moduleId === "apps/server")!;
    expect(clusterNode).toBeDefined();
    expect(clusterNode.collapsedFileCount).toBe(2);
    expect(clusterNode.collapsedFiles).toEqual([serverEntry, loader]);
    expect(clusterNode.active).toBe(true);
    expect(clusterNode.kind).toBe("edited");

    // Individual nodes inside apps/server are collapsed away
    expect(collapsed.nodes.some((n) => n.file === serverEntry)).toBe(false);
    expect(collapsed.nodes.some((n) => n.file === loader)).toBe(false);
    // Narrator module remains expanded
    expect(collapsed.nodes.some((n) => n.file === narratorCore)).toBe(true);

    // Internal edges within apps/server must NOT become self-loops
    expect(collapsed.edges.some((e) => e.from === clusterNode.file && e.to === clusterNode.file)).toBe(false);
    // Cross-module dependency & trail edges are re-routed cleanly to/from cluster node
    expect(
      collapsed.edges.some((e) => e.from === clusterNode.file && e.to === narratorCore)
    ).toBe(true);
  });
});
