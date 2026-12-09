import { describe, expect, it } from "vitest";
import type { SubagentRunSummary, TourSession, TourStep } from "@thought-tour/shared";
import {
  buildStageModel,
  detectStageBottleneck,
  formatStageDuration,
  getStepListBadge,
  getStepSubagentRuns,
  MAX_SCRUBBER_BUCKETS,
  matchesStepFilter
} from "./guideStageModel.js";

function makeStep(index: number, overrides: Partial<TourStep> = {}): TourStep {
  return {
    id: `step-${index}`,
    index,
    timestamp: new Date(Date.parse("2026-12-06T10:00:00.000Z") + index * 5_000).toISOString(),
    phase: "read",
    actionKind: "read",
    toolSummary: `read file-${index}.ts`,
    rawReasoning: "",
    targetFiles: [`src/file-${index}.ts`],
    primaryFile: `src/file-${index}.ts`,
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: `阅读 #${index + 1}`, why: "why", whatFound: "found" },
    ...overrides
  };
}

describe("Guide stage model helpers", () => {
  it("keeps 1:1 scrubber segments for <= 80 steps and buckets > 80 steps cleanly", () => {
    const steps12 = Array.from({ length: 12 }, (_, i) =>
      makeStep(i, i === 6 ? { narrator: { source: "heuristic", status: "ready", title: "转折", why: "w", whatFound: "f", discardedHypothesis: "old wrong guess" } } : {})
    );
    const sessionSmall: TourSession = {
      id: "s-small",
      title: "Small",
      task: "Small",
      repoRoot: "/repo",
      sourceKind: "open-cot-api",
      status: "completed",
      steps: steps12,
      activeStepIndex: 7,
      liveFollow: false,
      createdAt: "",
      updatedAt: "",
      dossier: {
        skillId: "intent-dissector",
        goal: "g",
        summary: "sum",
        keyFiles: [],
        pivots: [],
        phases: [
          { title: "P1", summary: "p1", startStep: 0, endStep: 5 },
          { title: "P2", summary: "p2", startStep: 6, endStep: 11 }
        ],
        source: "heuristic",
        status: "ready",
        stepCount: 12,
        generatedAt: ""
      }
    };

    const smallModel = buildStageModel(sessionSmall, 7);
    expect(smallModel.scrubberItems).toHaveLength(12);
    expect(smallModel.activePhaseIdx).toBe(1);
    expect(smallModel.scrubberItems[6].phaseBoundary).toBe(true);
    expect(smallModel.scrubberItems[6].hasPivot).toBe(true);

    const steps200 = Array.from({ length: 200 }, (_, i) => makeStep(i));
    const largeModel = buildStageModel(
      { ...sessionSmall, id: "s-large", steps: steps200, dossier: undefined },
      5
    );
    expect(largeModel.scrubberItems).toHaveLength(MAX_SCRUBBER_BUCKETS);
    expect(largeModel.scrubberItems[0].start).toBe(0);
    expect(largeModel.scrubberItems.at(-1)?.end).toBe(199);
  });

  it("filters steps by pivots, edits, and search query", () => {
    const pivotSet = new Set([1]);
    const readStep = makeStep(0, { primaryFile: "src/app.ts" });
    const pivotStep = makeStep(1, { primaryFile: "src/router.ts" });
    const editStep = makeStep(2, { phase: "edit", actionKind: "edit", primaryFile: "src/app.ts" });

    expect(matchesStepFilter(pivotStep, 1, "pivots", "", pivotSet)).toBe(true);
    expect(matchesStepFilter(readStep, 0, "pivots", "", pivotSet)).toBe(false);
    expect(matchesStepFilter(editStep, 2, "edits", "app.ts", pivotSet)).toBe(true);
    expect(matchesStepFilter(pivotStep, 1, "edits", "", pivotSet)).toBe(false);
  });

  it("shows the failed check, edits and writes, then the passing check with their badges", () => {
    const failed = makeStep(0, {
      actionKind: "bash",
      commandVerification: { status: "failed", kind: "test", command: "pnpm test", summary: "断言失败" }
    });
    const edit = makeStep(1, {
      actionKind: "edit",
      toolOutputPreview: "@@ -1 +1,2 @@\n-return 0;\n+const count = 1;\n+return count;"
    });
    const write = makeStep(2, { actionKind: "write" });
    const passed = makeStep(3, {
      actionKind: "bash",
      commandVerification: { status: "passed", kind: "typecheck", command: "pnpm typecheck", summary: "类型检查通过" }
    });
    const neutral = makeStep(4, {
      actionKind: "bash",
      commandVerification: { status: "neutral", kind: "command", command: "ls", summary: "已执行" }
    });
    const read = makeStep(5, { phase: "edit" });
    const visible = [failed, edit, write, passed, neutral, read]
      .filter((step) => matchesStepFilter(step, step.index, "changes", "", new Set()));

    expect(visible).toEqual([failed, edit, write, passed]);
    expect(getStepListBadge(failed)).toEqual({ kind: "bash", status: "failed", symbol: "✕" });
    expect(getStepListBadge(edit)).toEqual({ kind: "edit", additions: 2, deletions: 1 });
    expect(getStepListBadge(passed)).toEqual({ kind: "bash", status: "passed", symbol: "✓" });
    expect(getStepListBadge(neutral)).toBeNull();
    expect(matchesStepFilter(edit, 1, "changes", "missing", new Set())).toBe(false);
    expect(matchesStepFilter(read, 5, "edits", "", new Set())).toBe(true);
  });

  it("marks delegate steps and includes only delegations with edits in the changes filter", () => {
    const editing = makeStep(0, {
      actionKind: "delegate",
      phase: "delegate",
      delegation: { runId: "child-1", status: "completed", childStepCount: 8, editedFiles: ["src/child.ts"] }
    });
    const reading = makeStep(1, {
      actionKind: "delegate",
      phase: "delegate",
      delegation: { runId: "child-2", status: "running", editedFiles: [] }
    });

    expect(getStepListBadge(editing)).toEqual({ kind: "delegate", label: "子任务 · 8 步", status: "completed" });
    expect(getStepListBadge(reading)).toEqual({ kind: "delegate", label: "子任务", status: "running" });
    expect(matchesStepFilter(editing, 0, "changes", "child.ts", new Set())).toBe(true);
    expect(matchesStepFilter(reading, 1, "changes", "", new Set())).toBe(false);
  });

  it("finds each attached run once and falls back to a step's recorded delegation", () => {
    const step = makeStep(3, {
      actionKind: "delegate",
      delegation: { runId: "child-1", label: "修改接口", childStepCount: 2, editedFiles: ["src/api.ts"] }
    });
    const direct: SubagentRunSummary = {
      id: "child-1", depth: 1, label: "修改接口", status: "completed", stepCount: 2, fileCount: 1, editedFiles: ["src/api.ts"]
    };
    const byParentId = { ...direct, id: "child-2", parentStepId: step.id };
    const byParentIndex = { ...direct, id: "child-3", parentStepIndex: step.index };
    const orphan = { ...direct, id: "orphan", parentStepIndex: 9 };

    expect(getStepSubagentRuns(step, [direct, byParentId, byParentIndex, direct, orphan]))
      .toEqual([direct, byParentId, byParentIndex]);
    expect(getStepSubagentRuns(step, [orphan])).toMatchObject([
      { id: "child-1", label: "修改接口", status: "unknown", stepCount: 2, fileCount: 1, editedFiles: ["src/api.ts"] }
    ]);
  });

  it("computes stage duration and detects repeat-edit vs repeat-verify bottlenecks", () => {
    const steps = [
      makeStep(0, { actionKind: "edit", phase: "edit", primaryFile: "src/state.ts" }),
      makeStep(1, { actionKind: "edit", phase: "edit", primaryFile: "src/state.ts" }),
      makeStep(2, { actionKind: "bash", toolName: "bash", primaryFile: undefined }),
      makeStep(3, { actionKind: "bash", toolName: "bash", primaryFile: undefined })
    ];
    expect(formatStageDuration(steps, 0, 3)).toBe("15s");
    expect(detectStageBottleneck(steps, 0, 1)).toBe("repeat-edit");
    expect(detectStageBottleneck(steps, 2, 3)).toBe("repeat-verify");
  });

  it("maps scrubber order and activeDisplayPos cleanly when given custom reading order", () => {
    const steps = Array.from({ length: 5 }, (_, i) => makeStep(i));
    const session: TourSession = {
      id: "s-order",
      title: "Order",
      task: "Order",
      repoRoot: "/repo",
      sourceKind: "open-cot-api",
      status: "completed",
      steps,
      activeStepIndex: 4,
      liveFollow: false,
      createdAt: "",
      updatedAt: ""
    };
    // Reading order pulls #5 (index 4) before #4 (index 3): [0, 1, 2, 4, 3]
    const model = buildStageModel(session, 4, [0, 1, 2, 4, 3]);
    expect(model.activeDisplayPos).toBe(3);
    expect(model.scrubberItems.map((seg) => seg.targetIdx)).toEqual([0, 1, 2, 4, 3]);
  });
});
