import { describe, expect, it } from "vitest";
import type { CodeGraph, CodeNode, TourSession, TourStep } from "@thought-tour/shared";
import {
  buildExplorationGraph,
  explorationNodeHeight,
  explorationNodeWidth
} from "./explorationGraph.js";

const entry = "src/index.ts";
const loader = "src/loader.ts";
const config = "src/config.ts";
const caller = "src/caller.ts";
const time = "2026-12-04T00:00:00.000Z";

function codeNode(file: string, index: number): CodeNode {
  return {
    id: file,
    label: file,
    language: "typescript",
    moduleId: "src",
    lineCount: 10,
    inDegree: 1,
    outDegree: 1,
    pageRank: 0,
    isEntryPoint: file === entry,
    symbols: [],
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
  nodes: [entry, loader, config, caller].map(codeNode),
  modules: [],
  entryPoints: [entry],
  edges: [
    { id: "entry-load", source: entry, target: loader, kind: "import" },
    { id: "load-config", source: loader, target: config, kind: "export" },
    { id: "caller-entry", source: caller, target: entry, kind: "require" }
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
  step(1, { primaryFile: entry, blastRadiusFiles: [caller, loader, caller, entry] }),
  step(2, {
    phase: "search",
    actionKind: "grep",
    primaryFile: loader,
    targetFiles: [loader],
    searchHits: [
      { file: loader, line: 5 },
      { file: loader, line: 6 },
      { file: config, line: 9 }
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
    primaryFile: loader,
    targetFiles: [loader],
    focusRange: { startLine: 2, endLine: 8 }
  }),
  step(4, {
    phase: "edit",
    actionKind: "edit",
    primaryFile: caller,
    targetFiles: [caller, config]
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

function explore(index: number, showBlast = false) {
  return buildExplorationGraph(graph, session(index), showBlast);
}

describe("exploration graph", () => {
  it("stays empty before the first file discovery even with a full repository index", () => {
    const empty = { nodes: [], edges: [] };
    expect(buildExplorationGraph(graph, null)).toEqual(empty);
    expect(buildExplorationGraph(graph, session(0, []))).toEqual(empty);
    expect(explore(-1, true)).toEqual(empty);
    expect(explore(0)).toEqual(empty);
    expect(buildExplorationGraph(graph, { ...session(2), repoRoot: "/previous-workspace" })).toEqual(
      empty
    );
  });

  it("ignores broad unanchored workspace listings so step 1 does not explode with all files", () => {
    const broadListStep = step(0, {
      phase: "search",
      actionKind: "glob",
      targetFiles: Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`)
    });
    const result = buildExplorationGraph(graph, session(0, [broadListStep]));
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
  });

  it("grows from the visible timeline prefix, carries transition labels, and rewinds cleanly", () => {
    const atEntry = explore(1);
    const atSearch = explore(2);
    const atEdit = explore(4);

    expect(atEntry.nodes.map((node) => node.file)).toEqual([entry]);
    expect(atEntry.nodes[0]).toMatchObject({ newlyDiscovered: true, firstStep: 1, latestStep: 1 });

    expect(atSearch.nodes.map((node) => node.file)).toEqual([entry, loader, config]);
    expect(atSearch.nodes[0].newlyDiscovered).toBe(false);
    expect(atSearch.nodes[1].newlyDiscovered).toBe(true);

    expect(atEdit.nodes.map((node) => node.file)).toEqual([entry, loader, config, caller]);
    expect(atSearch.edges.filter((edge) => edge.kind === "trail")).toMatchObject([
      { from: entry, to: loader, active: true, label: "搜索线索" }
    ]);
    expect(explore(3).edges.filter((edge) => edge.kind === "trail")).toMatchObject([
      { from: entry, to: loader, active: false }
    ]);
    expect(atEdit.edges.filter((edge) => edge.kind === "trail")).toMatchObject([
      { from: entry, to: loader },
      { from: loader, to: caller, active: true }
    ]);
    expect(explore(2)).toEqual(atSearch);
    expect(explore(1)).toEqual(atEntry);
  });

  it("promotes candidate search hits to visited and edited states across steps", () => {
    const search = explore(2);
    expect(search.nodes[1]).toMatchObject({ file: loader, kind: "candidate", active: true, steps: [2] });
    expect(search.nodes[2]).toMatchObject({ file: config, kind: "candidate", active: false, steps: [2] });

    expect(explore(3).nodes[1]).toMatchObject({
      file: loader,
      kind: "visited",
      active: true,
      steps: [2, 3],
      visitedAt: 3
    });
    expect(explore(4).nodes.find((node) => node.file === config)).toMatchObject({
      kind: "edited",
      visitedAt: 4
    });
    expect(explore(4).nodes.find((node) => node.file === caller)).toMatchObject({
      kind: "edited",
      active: true,
      visitedAt: 4
    });
    expect(explore(2)).toEqual(search);
  });

  it("consumes structured discoveredFiles roles and draws clue rays when no static edge connects them", () => {
    const timeline = [
      step(0, {
        phase: "read",
        actionKind: "read",
        primaryFile: entry,
        discoveredFiles: [
          { file: entry, role: "focus", line: 10, reason: "入口模块" }
        ]
      }),
      step(1, {
        phase: "search",
        actionKind: "deps",
        primaryFile: entry,
        discoveredFiles: [
          { file: entry, role: "focus", reason: "依赖分析" },
          { file: loader, role: "dependency", reason: "直接导入" },
          { file: "src/orphan.ts", role: "candidate", reason: "搜索命中" }
        ],
        transitionLabel: "追踪依赖"
      }),
      step(2, {
        phase: "read",
        actionKind: "read",
        primaryFile: "src/orphan.ts",
        discoveredFiles: [{ file: "src/orphan.ts", role: "focus", reason: "精读逻辑" }],
        transitionLabel: "精读实现"
      })
    ];

    const step0 = buildExplorationGraph(graph, session(0, timeline));
    expect(step0.nodes.find((n) => n.file === entry)).toMatchObject({
      kind: "visited",
      reason: "入口模块"
    });

    const step1 = buildExplorationGraph(graph, session(1, timeline));
    expect(step1.nodes.find((n) => n.file === entry)).toMatchObject({
      kind: "visited",
      reason: "依赖分析"
    });
    expect(step1.nodes.find((n) => n.file === loader)).toMatchObject({
      kind: "dependency",
      reason: "直接导入"
    });
    expect(step1.nodes.find((n) => n.file === "src/orphan.ts")).toMatchObject({
      kind: "candidate",
      reason: "搜索命中"
    });
    // `entry -> loader` already has a static dependency edge, so only `entry -> src/orphan.ts` emits a clue ray.
    expect(step1.edges.filter((e) => e.kind === "clue")).toMatchObject([
      { from: entry, to: "src/orphan.ts", active: true }
    ]);

    const step2 = buildExplorationGraph(graph, session(2, timeline));
    // Once a trail connects `entry -> src/orphan.ts`, the redundant clue ray disappears and the node upgrades to visited.
    expect(step2.nodes.find((n) => n.file === "src/orphan.ts")).toMatchObject({
      kind: "visited",
      active: true,
      reason: "精读逻辑"
    });
    expect(step2.edges.filter((e) => e.kind === "clue")).toEqual([]);
    expect(step2.edges.find((e) => e.kind === "trail")).toMatchObject({
      from: entry,
      to: "src/orphan.ts",
      active: true,
      label: "精读实现"
    });
  });

  it("places a large search batch without overlap and retains coordinates across advance and rewind", () => {
    const batch = Array.from({ length: 60 }, (_, index) => `src/match-${index}.ts`);
    const timeline = [
      ...steps,
      step(5, { phase: "search", actionKind: "glob", primaryFile: config, targetFiles: batch })
    ];
    const before = buildExplorationGraph(graph, session(4, timeline));
    const after = buildExplorationGraph(graph, session(5, timeline));
    expect(after.nodes.slice(0, before.nodes.length).map(({ x, y }) => [x, y])).toEqual(
      before.nodes.map(({ x, y }) => [x, y])
    );
    expect(after.nodes).toHaveLength(64);
    for (const [i, node] of after.nodes.entries()) {
      for (const other of after.nodes.slice(0, i)) {
        expect(
          Math.abs(node.x - other.x) >= explorationNodeWidth ||
            Math.abs(node.y - other.y) >= explorationNodeHeight
        ).toBe(true);
      }
    }
    expect(after.nodes[0]).toMatchObject({ file: entry, x: 0, y: 0 });
    expect(buildExplorationGraph(graph, session(4, timeline))).toEqual(before);
  });

  it("reveals real dependency edges only after both files appear, regardless of visit state", () => {
    const dependencies = (index: number) =>
      explore(index).edges.filter((edge) => edge.kind === "dependency");
    expect(dependencies(1)).toEqual([]);
    expect(dependencies(2)).toMatchObject([
      { from: entry, to: loader, relationship: "import" },
      { from: loader, to: config, relationship: "export" }
    ]);
    expect(dependencies(4)).toHaveLength(3);
    expect(dependencies(1)).toEqual([]);
  });

  it("disambiguates duplicate basenames only when collisions exist", () => {
    const dupTimeline = [
      step(0, { primaryFile: "apps/server/src/index.ts" }),
      step(1, { primaryFile: "apps/web/src/index.ts" }),
      step(2, { primaryFile: "apps/web/src/App.tsx" })
    ];
    const uniqueResult = buildExplorationGraph(null, session(0, dupTimeline));
    expect(uniqueResult.nodes[0].displaySublabel).toBeUndefined();

    const colliding = buildExplorationGraph(null, session(2, dupTimeline));
    expect(colliding.nodes[0].displaySublabel).toBe("server/src");
    expect(colliding.nodes[1].displaySublabel).toBe("web/src");
    expect(colliding.nodes[2].displaySublabel).toBeUndefined();
  });

  it("adds an on-demand blast overlay without revealing dependencies or changing discovery history", () => {
    const baseline = explore(1);
    const overlays = explore(1, true);
    expect(overlays.nodes).toMatchObject([
      { file: entry, kind: "visited", x: baseline.nodes[0].x, y: baseline.nodes[0].y, active: true },
      { file: caller, kind: "blast", steps: [], affected: true },
      { file: loader, kind: "blast", steps: [], affected: true }
    ]);
    expect(overlays.edges).toMatchObject([
      { from: entry, to: caller, kind: "blast" },
      { from: entry, to: loader, kind: "blast" }
    ]);
    const withAlreadyDiscovered = buildExplorationGraph(
      graph,
      session(3, [...steps.slice(0, 3), { ...steps[3], blastRadiusFiles: [entry, config] }]),
      true
    );
    expect(withAlreadyDiscovered.nodes).toHaveLength(3);
    expect(withAlreadyDiscovered.nodes[0]).toMatchObject({
      file: entry,
      kind: "visited",
      affected: true
    });
    expect(withAlreadyDiscovered.nodes[2]).toMatchObject({
      file: config,
      kind: "candidate",
      affected: true
    });
    expect(explore(1)).toEqual(baseline);
    expect(explore(2, true)).toEqual(explore(2));
  });
});
