import { describe, expect, it } from "vitest";
import type { CodeGraph, CodeNode, TourSession, TourStep } from "@thought-tour/shared";
import {
  activeFocusHeight,
  activeFocusWidth,
  buildExplorationGraph,
  describeExplorationEdge,
  explorationNodeHeight,
  explorationNodeWidth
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
    inDegree: 1,
    outDegree: 1,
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
    blastRadiusFiles: [narratorCore, loader, serverEntry]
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
    focusRange: { startLine: 38, endLine: 55, symbolName: "splitSentences" }
  }),
  step(4, {
    phase: "edit",
    actionKind: "edit",
    primaryFile: loader,
    targetFiles: [loader, narratorCfg]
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

function explore(index: number, options: boolean | { showBlast?: boolean; showCandidates?: boolean } = false) {
  return buildExplorationGraph(graph, session(index), options);
}

describe("exploration graph", () => {
  it("stays empty with zero domains before the first file discovery", () => {
    const empty = { nodes: [], edges: [], domains: [], hiddenCandidates: [] };
    expect(buildExplorationGraph(graph, null)).toEqual(empty);
    expect(buildExplorationGraph(graph, session(0, []))).toEqual(empty);
    expect(explore(-1, true)).toEqual(empty);
    expect(explore(0)).toEqual(empty);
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

  it("reveals module domains incrementally only as files inside each module are discovered", () => {
    const step1 = explore(1);
    expect(step1.domains.map((d) => d.id)).toEqual(["apps/server"]);
    expect(step1.domains[0]).toMatchObject({ color: "#8adac3", fileCount: 1 });

    // Step 2 secondary candidate hits in `packages/narrator` are tucked into hiddenCandidates while showCandidates=false
    const step2Collapsed = explore(2);
    expect(step2Collapsed.domains.map((d) => d.id)).toEqual(["apps/server"]);
    expect(step2Collapsed.hiddenCandidates.map((c) => c.file)).toEqual([narratorCore, narratorCfg]);

    // Stepping into `packages/narrator` in step 3 naturally materializes the second module domain!
    const step3 = explore(3);
    expect(step3.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    expect(step3.domains[1]).toMatchObject({ color: "#60a5fa", col: 1 });

    // Rewinding back to step 1 vanishes the undiscovered second domain cleanly
    expect(explore(1).domains.map((d) => d.id)).toEqual(["apps/server"]);
  });

  it("expands active focus node with AST/focus symbols and shrinks smoothly when deactivated", () => {
    const step3 = explore(3);
    const active = step3.nodes.find((n) => n.file === narratorCore)!;
    expect(active).toMatchObject({
      active: true,
      width: activeFocusWidth,
      height: activeFocusHeight,
      focusRangeLabel: "L38–55",
      focusedSymbols: ["splitSentences", "extractIntent"]
    });

    const step4 = explore(4);
    const prevActive = step4.nodes.find((n) => n.file === narratorCore)!;
    expect(prevActive).toMatchObject({
      active: false,
      width: explorationNodeWidth,
      height: explorationNodeHeight,
      focusedSymbols: [],
      focusRangeLabel: undefined
    });
  });

  it("collapses secondary candidates by default and keeps spine coordinates identical when toggled", () => {
    const spineOnly = explore(3, { showCandidates: false });
    expect(spineOnly.nodes.map((n) => n.file)).toEqual([serverEntry, loader, narratorCore]);
    expect(spineOnly.hiddenCandidates.map((c) => c.file)).toEqual([narratorCfg]);

    const expanded = explore(3, { showCandidates: true });
    expect(expanded.hiddenCandidates).toEqual([]);
    expect(expanded.nodes.map((n) => n.file)).toContain(narratorCfg);

    // Every spine node keeps exact identical (x, y) coordinates when candidates toggle on!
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

  it("reveals static import/export edges only after both endpoints become visible", () => {
    expect(explore(1).edges.filter((e) => e.kind === "dependency")).toEqual([]);
    const atStep2 = explore(2);
    expect(atStep2.edges.filter((e) => e.kind === "dependency")).toMatchObject([
      { from: serverEntry, to: loader, relationship: "import" }
    ]);
    const atStep3 = explore(3);
    expect(atStep3.edges.filter((e) => e.kind === "dependency")).toMatchObject([
      { from: serverEntry, to: loader, relationship: "import" },
      { from: loader, to: narratorCore, relationship: "export" }
    ]);
  });

  it("supports on-demand blast overlays including nodes across hidden candidates or unseen modules", () => {
    const baseline = explore(1);
    const overlays = explore(1, { showBlast: true });
    expect(overlays.nodes.find((n) => n.file === loader)).toMatchObject({
      kind: "blast",
      affected: true
    });
    expect(overlays.nodes.find((n) => n.file === narratorCore)).toMatchObject({
      kind: "blast",
      affected: true
    });
    expect(overlays.domains.map((d) => d.id)).toEqual(["apps/server", "packages/narrator"]);
    expect(explore(1)).toEqual(baseline);
  });

  it("records trail step spans and summaries on exploration edges", () => {
    const res = explore(2);
    const trail = res.edges.find((edge) => edge.kind === "trail");
    expect(trail).toMatchObject({
      from: serverEntry,
      to: loader,
      fromStepIndex: 1,
      stepIndex: 2,
      label: "搜索线索",
      summary: "定位配置入口",
      active: true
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

    const blastRes = explore(1, { showBlast: true });
    const blastEdge = blastRes.edges.find((e) => e.kind === "blast" && e.to === loader)!;
    expect(describeExplorationEdge(blastEdge, graph)).toEqual({
      badge: "改动影响 · Blast Radius",
      direction: "index.ts → loader.ts",
      detail: "修改 index.ts 时，apps/server/src/loader.ts 位于其上游依赖影响半径内，建议联动验证"
    });
  });
});
