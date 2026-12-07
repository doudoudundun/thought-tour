import { describe, expect, it } from "vitest";
import type { TourSession, TourStep } from "@thought-tour/shared";
import {
  buildStageModel,
  detectStageBottleneck,
  formatStageDuration,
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
});
