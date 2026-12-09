import { describe, expect, it } from "vitest";
import { reorderStepsForReading, type CodeGraph, type TourSession, type TourStep } from "@thought-tour/shared";
import { buildReadingOrder, getAdjacentStepIndex } from "./readingOrder.js";

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: new Date(Date.UTC(2026, 11, 8, 7, 30, index * 5)).toISOString(),
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolSummary: `step ${index + 1}`,
    rawReasoning: "",
    targetFiles: patch.primaryFile ? [patch.primaryFile] : [],
    blastRadiusFiles: [],
    turnIndex: 1,
    narrator: {
      source: "llm",
      status: "ready",
      title: `Step ${index + 1}`,
      why: "",
      whatFound: ""
    },
    ...patch
  };
}

function makeSession(steps: TourStep[], phases?: Array<{ startStep: number; endStep: number }>): TourSession {
  return {
    id: "sess-1",
    repoRoot: "/repo",
    sourceKind: "open-cot-api",
    status: "completed",
    title: "Test Session",
    task: "Explore repo",
    createdAt: "2026-12-08T07:30:00.000Z",
    updatedAt: "2026-12-08T07:31:00.000Z",
    activeStepIndex: 0,
    liveFollow: false,
    steps,
    ...(phases
      ? {
          dossier: {
            skillId: "intent-dissector",
            source: "llm",
            status: "ready",
            goal: "Explore",
            summary: "Summary",
            keyFiles: [],
            pivots: [],
            stepCount: steps.length,
            generatedAt: "2026-12-08T07:31:00.000Z",
            phases: phases.map((p, i) => ({
              title: `Phase ${i + 1}`,
              summary: "",
              startStep: p.startStep,
              endStep: p.endStep
            }))
          }
        }
      : {})
  };
}

describe("buildReadingOrder", () => {
  it("clusters interrupted same-file read continuations across parallel siblings without mutating indices", () => {
    const sharedReasoning = "Let me read Orchestrator class and constants.py in parallel.";
    const steps = [
      makeStep(0, { primaryFile: "traceperf.py", focusRange: { startLine: 1, endLine: 120 } }),
      makeStep(1, {
        phase: "search",
        actionKind: "grep",
        toolName: "find_symbol",
        primaryFile: "traceperf/orchestrator.py",
        focusRange: { startLine: 119, endLine: 119 }
      }),
      makeStep(2, {
        timestamp: "2026-12-08T07:30:21.143Z",
        rawReasoning: sharedReasoning,
        toolName: "read_symbol",
        primaryFile: "traceperf/orchestrator.py",
        focusRange: { startLine: 119, endLine: 298, symbolName: "Orchestrator" }
      }),
      makeStep(3, {
        timestamp: "2026-12-08T07:30:21.146Z",
        rawReasoning: sharedReasoning,
        primaryFile: "traceperf/constants.py",
        focusRange: { startLine: 1, endLine: 50 }
      }),
      makeStep(4, {
        timestamp: "2026-12-08T07:30:27.133Z",
        primaryFile: "traceperf/orchestrator.py",
        focusRange: { startLine: 259, endLine: 378, symbolName: "Orchestrator" }
      })
    ];
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "traceperf",
      scannedAt: "2026-12-08T07:30:00.000Z",
      totalFiles: 2,
      truncated: false,
      modules: [],
      entryPoints: [],
      edges: [],
      nodes: [
        {
          id: "traceperf/orchestrator.py",
          label: "orchestrator.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 1204,
          inDegree: 0,
          outDegree: 0,
          pageRank: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: []
        }
      ]
    };

    const session = makeSession(steps, [{ startStep: 0, endStep: 4 }]);
    const reading = buildReadingOrder(session, "reading", graph);

    expect(reading.hasReordering).toBe(true);
    expect(reading.reorderedCount).toBe(1);
    expect(reading.orderedStepIndices).toEqual([0, 1, 2, 4, 3]);
    expect(reading.stepNoteByIndex.get(4)?.kind).toBe("clustered-continuation");
    expect(reading.stepNoteByIndex.get(3)?.kind).toBe("deferred-parallel");

    // Overlapping line ranges L119-298 and L259-378 merge to 260 covered lines (119..378)
    const segGroup = reading.fileSegmentsByStepIndex.get(2);
    expect(segGroup?.segments.map((s) => s.stepIndex)).toEqual([2, 4]);
    expect(segGroup?.currentSegmentIdx).toBe(0);
    expect(segGroup?.coveredLines).toBe(260);
    expect(segGroup?.totalLines).toBe(1204);
    expect(segGroup?.partiallyRead).toBe(true);

    // Adjacent navigation follows clustered reading order
    expect(getAdjacentStepIndex(reading, 2, 1)).toBe(4);
    expect(getAdjacentStepIndex(reading, 4, 1)).toBe(3);
    expect(getAdjacentStepIndex(reading, 3, -1)).toBe(4);

    // Execution mode preserves raw index order while reporting hasReordering
    const execution = buildReadingOrder(session, "execution", graph);
    expect(execution.hasReordering).toBe(true);
    expect(execution.orderedStepIndices).toEqual([0, 1, 2, 3, 4]);
    expect(getAdjacentStepIndex(execution, 2, 1)).toBe(3);
  });

  it("clusters multi-file interleaved parallel read batches cleanly", () => {
    const steps = [
      makeStep(0, { timestamp: "2026-12-08T07:30:00.000Z", primaryFile: "a.ts", focusRange: { startLine: 1, endLine: 100 } }),
      makeStep(1, { timestamp: "2026-12-08T07:30:00.010Z", primaryFile: "b.ts", focusRange: { startLine: 1, endLine: 80 } }),
      makeStep(2, { timestamp: "2026-12-08T07:30:00.020Z", primaryFile: "c.ts", focusRange: { startLine: 1, endLine: 50 } }),
      makeStep(3, { timestamp: "2026-12-08T07:30:05.000Z", primaryFile: "a.ts", focusRange: { startLine: 101, endLine: 200 } }),
      makeStep(4, { timestamp: "2026-12-08T07:30:05.010Z", primaryFile: "b.ts", focusRange: { startLine: 81, endLine: 160 } })
    ];
    const reading = buildReadingOrder(makeSession(steps), "reading");
    expect(reading.orderedStepIndices).toEqual([0, 3, 1, 4, 2]);
    expect(reading.reorderedCount).toBe(2);
  });

  it("never reorders across edit/bash barriers, turn boundaries, or phase boundaries", () => {
    const withEditBarrier = makeSession([
      makeStep(0, { primaryFile: "a.ts", focusRange: { startLine: 1, endLine: 50 } }),
      makeStep(1, { phase: "edit", actionKind: "edit", toolName: "edit_file", primaryFile: "a.ts" }),
      makeStep(2, { primaryFile: "a.ts", focusRange: { startLine: 51, endLine: 100 } })
    ]);
    expect(buildReadingOrder(withEditBarrier, "reading").orderedStepIndices).toEqual([0, 1, 2]);
    expect(buildReadingOrder(withEditBarrier, "reading").hasReordering).toBe(false);

    const withTurnBoundary = makeSession([
      makeStep(0, { turnIndex: 1, primaryFile: "a.ts", focusRange: { startLine: 1, endLine: 50 } }),
      makeStep(1, { turnIndex: 1, primaryFile: "b.ts", focusRange: { startLine: 1, endLine: 50 } }),
      makeStep(2, { turnIndex: 2, primaryFile: "a.ts", focusRange: { startLine: 51, endLine: 100 } })
    ]);
    expect(buildReadingOrder(withTurnBoundary, "reading").orderedStepIndices).toEqual([0, 1, 2]);

    const withPhaseBoundary = makeSession(
      [
        makeStep(0, { primaryFile: "a.ts", focusRange: { startLine: 1, endLine: 50 } }),
        makeStep(1, { primaryFile: "b.ts", focusRange: { startLine: 1, endLine: 50 } }),
        makeStep(2, { primaryFile: "a.ts", focusRange: { startLine: 51, endLine: 100 } })
      ],
      [
        { startStep: 0, endStep: 1 },
        { startStep: 2, endStep: 2 }
      ]
    );
    expect(buildReadingOrder(withPhaseBoundary, "reading").orderedStepIndices).toEqual([0, 1, 2]);
  });

  it("tracks multi-segment file reads even when already adjacent without claiming reordering", () => {
    const steps = [
      makeStep(0, { primaryFile: "metrics.py", focusRange: { startLine: 150, endLine: 269 } }),
      makeStep(1, { primaryFile: "metrics.py", focusRange: { startLine: 350, endLine: 469 } })
    ];
    const reading = buildReadingOrder(makeSession(steps), "reading");
    expect(reading.hasReordering).toBe(false);
    expect(reading.orderedStepIndices).toEqual([0, 1]);
    expect(reading.fileSegmentsByStepIndex.get(0)?.segments.length).toBe(2);
    expect(reading.fileSegmentsByStepIndex.get(1)?.currentSegmentIdx).toBe(1);
    expect(reading.fileSegmentsByStepIndex.get(0)?.coveredLines).toBe(240);
  });

  it("supports physical renumbering with executionIndex provenance and idempotent execution-mode toggle", () => {
    const sharedReasoning = "Read orchestrator and constants in parallel.";
    const rawSteps = [
      makeStep(0, { primaryFile: "traceperf.py", focusRange: { startLine: 1, endLine: 100 } }),
      makeStep(1, {
        timestamp: "2026-12-08T07:30:21.143Z",
        rawReasoning: sharedReasoning,
        primaryFile: "orchestrator.py",
        focusRange: { startLine: 119, endLine: 298 }
      }),
      makeStep(2, {
        timestamp: "2026-12-08T07:30:21.146Z",
        rawReasoning: sharedReasoning,
        primaryFile: "constants.py",
        focusRange: { startLine: 1, endLine: 50 }
      }),
      makeStep(3, {
        timestamp: "2026-12-08T07:30:27.133Z",
        primaryFile: "orchestrator.py",
        focusRange: { startLine: 259, endLine: 378 }
      }),
      makeStep(4, { primaryFile: "metrics.py", focusRange: { startLine: 1, endLine: 90 } })
    ];

    const physical = reorderStepsForReading(rawSteps);
    expect(physical.changed).toBe(true);
    expect(physical.reorderedCount).toBe(1);
    expect(physical.steps.map((s) => `${s.index}:${s.primaryFile}`)).toEqual([
      "0:traceperf.py",
      "1:orchestrator.py",
      "2:orchestrator.py",
      "3:constants.py",
      "4:metrics.py"
    ]);
    expect(physical.steps[2].executionIndex).toBe(3);
    expect(physical.steps[2].readingOrderRole).toBe("clustered-continuation");
    expect(physical.steps[3].executionIndex).toBe(2);
    expect(physical.steps[3].readingOrderRole).toBe("deferred-parallel");
    expect(physical.affectedNewIndices).toEqual([1, 2, 3, 4]);

    // Idempotency: re-running physical reorder produces no further changes
    expect(reorderStepsForReading(physical.steps).changed).toBe(false);

    // Frontend reading mode uses identity [0..4] (true numbers), while execution mode restores [0,1,3,2,4]
    const physicalSession = makeSession(physical.steps);
    const readingView = buildReadingOrder(physicalSession, "reading");
    expect(readingView.physicallyReordered).toBe(true);
    expect(readingView.needsPhysicalReorder).toBe(false);
    expect(readingView.hasReordering).toBe(true);
    expect(readingView.orderedStepIndices).toEqual([0, 1, 2, 3, 4]);
    expect(readingView.stepNoteByIndex.get(2)?.label).toBe("同文件聚拢");
    expect(readingView.stepNoteByIndex.get(3)?.label).toBe("并行延后");

    const execView = buildReadingOrder(physicalSession, "execution");
    expect(execView.orderedStepIndices).toEqual([0, 1, 3, 2, 4]);
  });
});
