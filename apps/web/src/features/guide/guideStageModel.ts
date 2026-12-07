import type { SessionPhase, TourSession, TourStep } from "@thought-tour/shared";

export const MAX_SCRUBBER_BUCKETS = 80;
export const STEP_RENDER_BATCH = 60;

export type StepFilterKind = "all" | "pivots" | "edits";

export interface ScrubberItem {
  id: string;
  start: number;
  end: number;
  targetIdx: number;
  phaseBoundary: boolean;
  hasPivot: boolean;
}

export interface StageModel {
  phases: SessionPhase[];
  activePhaseIdx: number;
  pivotSet: Set<number>;
  scrubberItems: ScrubberItem[];
}

export function cleanStepTitle(step: TourStep): string {
  return step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "") || step.toolSummary;
}

export function formatStageDuration(
  steps: readonly TourStep[],
  startStep: number,
  endStep: number
): string | null {
  const tStart = Date.parse(steps[startStep]?.timestamp ?? "");
  const tEnd = Date.parse(steps[endStep]?.timestamp ?? "");
  if (!Number.isFinite(tStart) || !Number.isFinite(tEnd)) return null;
  const diffSec = Math.round((tEnd - tStart) / 1000);
  if (diffSec < 2) return null;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function detectStageBottleneck(
  steps: readonly TourStep[],
  startStep: number,
  endStep: number
): "repeat-edit" | "repeat-verify" | null {
  const editsByFile = new Map<string, number>();
  let bashCount = 0;
  for (let i = startStep; i <= endStep && i < steps.length; i++) {
    const s = steps[i];
    if (s.actionKind === "edit" || s.actionKind === "write" || s.phase === "edit") {
      const f = s.primaryFile || s.targetFiles[0];
      if (f) editsByFile.set(f, (editsByFile.get(f) ?? 0) + 1);
    } else if (s.actionKind === "bash" || s.toolName === "bash") {
      bashCount += 1;
    }
  }
  for (const count of editsByFile.values()) {
    if (count >= 2) return "repeat-edit";
  }
  if (bashCount >= 2) return "repeat-verify";
  return null;
}

/**
 * Computes macro-stage bounds, pivot indices, and bounded (<= 80 buckets)
 * timeline scrubber markers for the current session.
 */
export function buildStageModel(session: TourSession | null, activeIndex: number): StageModel {
  const steps = session?.steps ?? [];
  const phases = session?.dossier?.phases ?? [];
  const activePhaseIdx = phases.findIndex(
    (p) => activeIndex >= p.startStep && activeIndex <= p.endStep
  );
  const pivotSet = new Set<number>(
    (session?.dossier?.structuredPivots ?? []).map((p) => p.stepIndex)
  );
  steps.forEach((s, i) => {
    if (s.narrator.discardedHypothesis?.trim()) pivotSet.add(i);
  });

  const n = steps.length;
  const phaseStarts = new Set(phases.map((p) => p.startStep).filter((s) => s > 0));
  const scrubberItems: ScrubberItem[] = [];

  if (n > 0 && n <= MAX_SCRUBBER_BUCKETS) {
    for (let i = 0; i < n; i++) {
      scrubberItems.push({
        id: steps[i].id,
        start: i,
        end: i,
        targetIdx: i,
        phaseBoundary: phaseStarts.has(i),
        hasPivot: pivotSet.has(i)
      });
    }
  } else if (n > MAX_SCRUBBER_BUCKETS) {
    for (let b = 0; b < MAX_SCRUBBER_BUCKETS; b++) {
      const start = Math.floor((b * n) / MAX_SCRUBBER_BUCKETS);
      const end = Math.max(start, Math.floor(((b + 1) * n) / MAX_SCRUBBER_BUCKETS) - 1);
      let phaseBoundary = false;
      let hasPivot = false;
      for (let s = start; s <= end; s++) {
        if (phaseStarts.has(s)) phaseBoundary = true;
        if (pivotSet.has(s)) hasPivot = true;
      }
      scrubberItems.push({
        id: `bucket-${b}-${start}`,
        start,
        end,
        targetIdx: activeIndex >= start && activeIndex <= end ? activeIndex : start,
        phaseBoundary,
        hasPivot
      });
    }
  }

  return { phases, activePhaseIdx, pivotSet, scrubberItems };
}

export function matchesStepFilter(
  step: TourStep,
  idx: number,
  filter: StepFilterKind,
  normalizedQuery: string,
  pivotSet: ReadonlySet<number>
): boolean {
  if (filter === "pivots" && !pivotSet.has(idx)) return false;
  if (
    filter === "edits" &&
    step.phase !== "edit" &&
    step.actionKind !== "edit" &&
    step.actionKind !== "write"
  ) {
    return false;
  }
  if (!normalizedQuery) return true;
  const haystack = [
    cleanStepTitle(step),
    step.toolSummary,
    step.primaryFile ?? "",
    ...step.targetFiles
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}
