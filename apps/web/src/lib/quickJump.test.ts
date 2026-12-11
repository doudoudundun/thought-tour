import { describe, expect, it } from "vitest";
import type { CodeGraph, TourSession, TourStep } from "@thought-tour/shared";
import { searchQuickJumpItems } from "./quickJump.js";

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-10T00:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolArgs: {},
    toolSummary: "read",
    rawReasoning: "",
    primaryFile: "traceperf/orchestrator.py",
    targetFiles: ["traceperf/orchestrator.py"],
    blastRadiusFiles: [],
    narrator: {
      source: "llm",
      status: "ready",
      title: `步骤 ${index + 1}`,
      why: "分析核心流程",
      whatFound: "找到关键编排逻辑"
    },
    ...patch
  };
}

describe("quickJump", () => {
  const graph: CodeGraph = {
    repoRoot: "/repo",
    repoName: "traceperf",
    scannedAt: "2026-12-10T00:00:00Z",
    totalFiles: 3,
    truncated: false,
    entryPoints: ["traceperf.py"],
    modules: [],
    edges: [{ id: "e1", source: "traceperf.py", target: "traceperf/orchestrator.py", kind: "import" }],
    nodes: [
      {
        id: "traceperf/orchestrator.py",
        label: "orchestrator.py",
        moduleId: "traceperf",
        language: "python",
        lineCount: 1226,
        pageRank: 0.9,
        inDegree: 1,
        outDegree: 0,
        isEntryPoint: false,
        x: 0,
        y: 0,
        symbols: [{ name: "Orchestrator", kind: "class", startLine: 119, endLine: 1004, exported: true }]
      },
      {
        id: "traceperf/constants.py",
        label: "constants.py",
        moduleId: "traceperf",
        language: "python",
        lineCount: 50,
        pageRank: 0.5,
        inDegree: 1,
        outDegree: 0,
        isEntryPoint: false,
        x: 0,
        y: 0,
        symbols: [{ name: "EXIT_OK", kind: "const", startLine: 5, endLine: 5, exported: true }]
      },
      {
        id: "tests/test_orchestrator.py",
        label: "test_orchestrator.py",
        moduleId: "tests",
        language: "python",
        lineCount: 200,
        pageRank: 0.1,
        inDegree: 0,
        outDegree: 0,
        isEntryPoint: false,
        x: 0,
        y: 0,
        symbols: [{ name: "Orchestrator", kind: "class", startLine: 10, endLine: 20, exported: true }]
      }
    ]
  };

  const session: TourSession = {
    id: "s1",
    title: "traceperf",
    task: "梳理架构",
    sourceKind: "open-cot-api",
    repoRoot: "/repo",
    status: "completed",
    activeStepIndex: 1,
    liveFollow: false,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    steps: [
      makeStep(0, {
        primaryFile: "traceperf.py",
        targetFiles: ["traceperf.py"],
        narrator: { source: "llm", status: "ready", title: "核对 CLI 入口", why: "", whatFound: "命令路由" }
      }),
      makeStep(1, {
        primaryFile: "traceperf/orchestrator.py",
        targetFiles: ["traceperf/orchestrator.py"],
        focusRange: { startLine: 119, endLine: 298 },
        narrator: { source: "llm", status: "ready", title: "精读 Orchestrator 初始化", why: "", whatFound: "EventBus 创建" },
        pinnedNotes: [
          {
            id: "n1",
            question: "为什么 __init__ 没保存 adb_path",
            content: "实际由 _make_runner 从 cfg 读取 adbPath",
            createdAt: "2026-12-10T00:00:00Z"
          }
        ]
      })
    ]
  };

  it("jumps directly to exact step numbers with #N or N", () => {
    const items = searchQuickJumpItems({
      query: "#2",
      category: "all",
      session,
      graph,
      workspaceFiles: []
    });
    expect(items[0]?.category).toBe("step");
    expect(items[0]?.stepIndex).toBe(1);
    expect(items[0]?.badge).toBe("#2");
  });

  it("searches across steps, pinned notes, files, and symbols while demoting test noise", () => {
    const noteItems = searchQuickJumpItems({
      query: "adb_path",
      category: "all",
      session,
      graph,
      workspaceFiles: []
    });
    expect(noteItems.some((item) => item.category === "note" && item.stepIndex === 1)).toBe(true);

    const symItems = searchQuickJumpItems({
      query: "Orchestrator",
      category: "symbol",
      session,
      graph,
      workspaceFiles: []
    });
    expect(symItems[0]?.file).toBe("traceperf/orchestrator.py");
    expect(symItems[0]?.line).toBe(119);
    expect(symItems[symItems.length - 1]?.isNoise).toBe(true);
  });

  it("returns balanced default items when query is empty", () => {
    const items = searchQuickJumpItems({
      query: "",
      category: "all",
      session,
      graph,
      workspaceFiles: []
    });
    const categories = new Set(items.map((i) => i.category));
    expect(categories.has("step")).toBe(true);
    expect(categories.has("note")).toBe(true);
    expect(categories.has("file")).toBe(true);
    expect(categories.has("symbol")).toBe(true);
  });

  it("indexes and searches inline Review Annotations with unresolved prioritized", () => {
    const withReviews: TourSession = {
      ...session,
      reviewAnnotations: [
        {
          id: "rev-1",
          file: "traceperf/orchestrator.py",
          startLine: 130,
          endLine: 136,
          kind: "bug",
          comment: "cancel_requested 竞态条件未加锁",
          createdAt: "2026-12-11T00:00:00Z"
        },
        {
          id: "rev-2",
          file: "traceperf/constants.py",
          startLine: 5,
          endLine: 5,
          kind: "suggestion",
          comment: "cancel_requested 常量命名已解决",
          resolved: true,
          createdAt: "2026-12-11T00:00:00Z"
        }
      ]
    };

    const hits = searchQuickJumpItems({
      query: "cancel_requested",
      category: "review",
      session: withReviews,
      graph,
      workspaceFiles: []
    });
    expect(hits).toHaveLength(2);
    expect(hits[0]?.id).toBe("review:rev-1");
    expect(hits[0]?.file).toBe("traceperf/orchestrator.py");
    expect(hits[0]?.line).toBe(130);
    expect(hits[0]?.badge).toContain("缺陷");
    expect(hits[1]?.badge).toContain("建议");
    expect(hits[1]?.badge).toContain("✓");
  });
});
