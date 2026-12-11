import { describe, expect, it } from "vitest";
import type { CodeGraph, TourSession, TourStep } from "@thought-tour/shared";
import {
  buildOverviewRulerMarkers,
  extractIdentifierAtOffset,
  resolveSymbolDefinitions,
  shouldAutoJumpDefinition
} from "./codeNavigation.js";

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
      why: "why",
      whatFound: "found"
    },
    ...patch
  };
}

describe("codeNavigation", () => {
  it("extracts identifiers cleanly and rejects keywords/numbers/tiny tokens", () => {
    expect(extractIdentifierAtOffset("self.bus = EventBus(cfg)", 14)).toEqual({
      term: "EventBus",
      start: 11,
      end: 19
    });
    // Boundary immediately after identifier still resolves cleanly
    expect(extractIdentifierAtOffset("EventBus()", 8)).toEqual({
      term: "EventBus",
      start: 0,
      end: 8
    });
    // Keywords & numbers rejected
    expect(extractIdentifierAtOffset("return 42", 2)).toBeNull();
    expect(extractIdentifierAtOffset("return 42", 7)).toBeNull();
    expect(extractIdentifierAtOffset("x = a + b", 0)).toBeNull();
  });

  it("ranks CodeGraph symbol definitions by direct import > same-file > session > workspace > noise", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-10T00:00:00Z",
      totalFiles: 4,
      truncated: false,
      entryPoints: ["traceperf.py"],
      modules: [],
      edges: [{ id: "e1", source: "traceperf/orchestrator.py", target: "traceperf/eventlog.py", kind: "import" }],
      nodes: [
        {
          id: "tests/test_eventlog.py",
          label: "test_eventlog.py",
          moduleId: "tests",
          language: "python",
          lineCount: 40,
          pageRank: 0.1,
          inDegree: 0,
          outDegree: 0,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [{ name: "EventBus", kind: "class", startLine: 5, endLine: 12, exported: true }]
        },
        {
          id: "traceperf/eventlog.py",
          label: "eventlog.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 120,
          pageRank: 0.7,
          inDegree: 2,
          outDegree: 0,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [{ name: "EventBus", kind: "class", startLine: 18, endLine: 95, exported: true }]
        },
        {
          id: "traceperf/orchestrator.py",
          label: "orchestrator.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 1226,
          pageRank: 0.9,
          inDegree: 1,
          outDegree: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "Orchestrator", kind: "class", startLine: 119, endLine: 1004, exported: true },
            { name: "_make_runner", kind: "method", startLine: 151, endLine: 159, exported: false }
          ]
        },
        {
          id: "traceperf/alt_bus.py",
          label: "alt_bus.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 60,
          pageRank: 0.3,
          inDegree: 0,
          outDegree: 0,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [{ name: "EventBus", kind: "class", startLine: 10, endLine: 40, exported: true }]
        }
      ]
    };

    const session: TourSession = {
      id: "s1",
      title: "test",
      task: "inspect",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      steps: [
        makeStep(0, { primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py"] }),
        makeStep(1, { primaryFile: "traceperf/eventlog.py", targetFiles: ["traceperf/eventlog.py"] })
      ]
    };

    const defs = resolveSymbolDefinitions({
      graph,
      session,
      currentFile: "traceperf/orchestrator.py",
      symbolName: "EventBus",
      currentLine: 127
    });

    expect(defs.map((d) => [d.file, d.relation, d.visitedSteps])).toEqual([
      ["traceperf/eventlog.py", "imported", [1]],
      ["traceperf/alt_bus.py", "workspace", []],
      ["tests/test_eventlog.py", "noise", []]
    ]);
    // Direct import outranks workspace/noise -> auto-jump immediately
    expect(shouldAutoJumpDefinition(defs)).toBe(true);

    // Same-file helper resolves cleanly, and clicking on the definition line itself is excluded
    const helperDefs = resolveSymbolDefinitions({
      graph,
      session,
      currentFile: "traceperf/orchestrator.py",
      symbolName: "_make_runner",
      currentLine: 200
    });
    expect(helperDefs).toHaveLength(1);
    expect(helperDefs[0].relation).toBe("same-file");
    expect(helperDefs[0].line).toBe(151);

    expect(
      resolveSymbolDefinitions({
        graph,
        session,
        currentFile: "traceperf/orchestrator.py",
        symbolName: "_make_runner",
        currentLine: 151
      })
    ).toHaveLength(0);
  });

  it("builds bounded overview ruler markers including other-step segments and coalesced find matches", () => {
    const s8 = makeStep(7, { focusRange: { startLine: 119, endLine: 298 } });
    const s9 = makeStep(8, {
      focusRange: { startLine: 259, endLine: 378 },
      narrator: { source: "llm", status: "ready", title: "续读 run 收尾", why: "", whatFound: "" }
    });
    const session: TourSession = {
      id: "s1",
      title: "t",
      task: "t",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 7,
      liveFollow: false,
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      steps: [...Array.from({ length: 7 }, (_, i) => makeStep(i, { primaryFile: "other.py" })), s8, s9]
    };

    // 500 dense find matches in a 1200-line file get coalesced cleanly
    const denseMatches = Array.from({ length: 500 }, (_, i) => i + 1);
    const markers = buildOverviewRulerMarkers({
      totalLines: 1200,
      displayedFile: "traceperf/orchestrator.py",
      session,
      activeStep: s8,
      activeFocusRange: s8.focusRange,
      bridgeLines: [122],
      findMatchLines: denseMatches
    });

    const otherStep = markers.find((m) => m.kind === "other-step");
    expect(otherStep?.stepIndex).toBe(8);
    expect(otherStep?.startLine).toBe(259);
    expect(markers.some((m) => m.kind === "active-focus" && m.startLine === 119 && m.endLine === 298)).toBe(true);
    expect(markers.some((m) => m.kind === "bridge" && m.startLine === 122)).toBe(true);
    const findTicks = markers.filter((m) => m.kind === "find");
    expect(findTicks.length).toBeGreaterThan(20);
    expect(findTicks.length).toBeLessThan(120);

    const markersWithReviews = buildOverviewRulerMarkers({
      totalLines: 1200,
      displayedFile: "traceperf/orchestrator.py",
      session,
      activeStep: s8,
      reviewAnnotations: [
        {
          id: "r1",
          file: "traceperf/orchestrator.py",
          startLine: 140,
          endLine: 145,
          kind: "bug",
          comment: "空指针风险",
          createdAt: "2026-12-11T00:00:00Z"
        },
        {
          id: "r2",
          file: "traceperf/orchestrator.py",
          startLine: 200,
          endLine: 202,
          kind: "suggestion",
          comment: "已处理",
          resolved: true,
          createdAt: "2026-12-11T00:00:00Z"
        },
        {
          id: "r3",
          file: "other.py",
          startLine: 10,
          endLine: 10,
          kind: "risk",
          comment: "其他文件",
          createdAt: "2026-12-11T00:00:00Z"
        }
      ]
    });
    const reviewMarkers = markersWithReviews.filter((m) => m.kind === "review");
    expect(reviewMarkers).toHaveLength(1);
    expect(reviewMarkers[0]?.startLine).toBe(140);
    expect(reviewMarkers[0]?.endLine).toBe(145);
    expect(reviewMarkers[0]?.label).toContain("[缺陷 Bug]");
  });
});
