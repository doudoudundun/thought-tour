import {
  extractStepEditDiff,
  resolveStepCommandVerification,
  type SessionPhase,
  type SubagentRunStatus,
  type SubagentRunSummary,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

export const MAX_SCRUBBER_BUCKETS = 80;
export const STEP_RENDER_BATCH = 60;

export type StepFilterKind = "all" | "pivots" | "changes" | "edits";

type StepListBadge =
  | { kind: "edit"; additions: number; deletions: number }
  | { kind: "bash"; status: "passed" | "failed"; symbol: "✓" | "✕" }
  | { kind: "delegate"; label: string; status: SubagentRunStatus };

export function isSubagentRunAtStep(run: SubagentRunSummary, step: TourStep): boolean {
  return run.id === step.delegation?.runId || run.parentStepId === step.id || run.parentStepIndex === step.index;
}

export function getStepSubagentRuns(step: TourStep, runs: readonly SubagentRunSummary[] = []): SubagentRunSummary[] {
  const matchedRuns = new Map<string, SubagentRunSummary>();
  for (const run of runs) {
    if (isSubagentRunAtStep(run, step)) matchedRuns.set(run.id, run);
  }
  if (matchedRuns.size > 0 || !step.delegation) return [...matchedRuns.values()];

  const { runId, label, agentType, agentModel, status, childStepCount, editedFiles = [] } = step.delegation;
  const uniqueFiles = [...new Set(editedFiles)];
  return [{
    id: runId,
    depth: 1,
    label: label || step.toolSummary,
    agentType,
    agentModel,
    status: status ?? "unknown",
    stepCount: childStepCount ?? 0,
    fileCount: uniqueFiles.length,
    editedFiles: uniqueFiles
  }];
}

function isEditAction(step: TourStep): boolean {
  return step.actionKind === "edit" || step.actionKind === "write";
}

export function getStepListBadge(step: TourStep): StepListBadge | null {
  if (step.actionKind === "delegate") {
    const { childStepCount, status } = step.delegation ?? {};
    return {
      kind: "delegate",
      label: childStepCount ? `子任务 · ${childStepCount} 步` : "子任务",
      status: status ?? "unknown"
    };
  }
  if (isEditAction(step)) {
    const diff = extractStepEditDiff(step);
    return diff ? { kind: "edit", additions: diff.totalAdditions, deletions: diff.totalDeletions } : null;
  }
  if (step.actionKind !== "bash") return null;
  const status = resolveStepCommandVerification(step)?.status;
  if (status !== "passed" && status !== "failed") return null;
  return { kind: "bash", status, symbol: status === "passed" ? "✓" : "✕" };
}

export interface ScrubberItem {
  id: string;
  start: number;
  end: number;
  targetIdx: number;
  phaseBoundary: boolean;
  turnBoundary?: boolean;
  turnIndex?: number;
  hasPivot: boolean;
}

export interface StageModel {
  phases: SessionPhase[];
  activePhaseIdx: number;
  pivotSet: Set<number>;
  scrubberItems: ScrubberItem[];
  turnCount: number;
  activeTurnIndex: number;
  turnStarts: Set<number>;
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
  const turnStarts = new Set<number>();
  const distinctTurns = new Set<number>();
  for (let i = 0; i < n; i++) {
    const t = typeof steps[i]?.turnIndex === "number" && steps[i]!.turnIndex! > 0 ? steps[i]!.turnIndex! : 1;
    distinctTurns.add(t);
    if (i > 0) {
      const prevT =
        typeof steps[i - 1]?.turnIndex === "number" && steps[i - 1]!.turnIndex! > 0
          ? steps[i - 1]!.turnIndex!
          : 1;
      if (t !== prevT) turnStarts.add(i);
    }
  }
  const turnCount = Math.max(distinctTurns.size, session?.turns?.length ?? 0);
  const activeTurnIndex =
    typeof steps[activeIndex]?.turnIndex === "number" && steps[activeIndex]!.turnIndex! > 0
      ? steps[activeIndex]!.turnIndex!
      : 1;
  const scrubberItems: ScrubberItem[] = [];

  if (n > 0 && n <= MAX_SCRUBBER_BUCKETS) {
    for (let i = 0; i < n; i++) {
      scrubberItems.push({
        id: steps[i].id,
        start: i,
        end: i,
        targetIdx: i,
        phaseBoundary: phaseStarts.has(i),
        turnBoundary: turnStarts.has(i),
        turnIndex: steps[i].turnIndex,
        hasPivot: pivotSet.has(i)
      });
    }
  } else if (n > MAX_SCRUBBER_BUCKETS) {
    for (let b = 0; b < MAX_SCRUBBER_BUCKETS; b++) {
      const start = Math.floor((b * n) / MAX_SCRUBBER_BUCKETS);
      const end = Math.max(start, Math.floor(((b + 1) * n) / MAX_SCRUBBER_BUCKETS) - 1);
      let phaseBoundary = false;
      let turnBoundary = false;
      let hasPivot = false;
      for (let s = start; s <= end; s++) {
        if (phaseStarts.has(s)) phaseBoundary = true;
        if (turnStarts.has(s)) turnBoundary = true;
        if (pivotSet.has(s)) hasPivot = true;
      }
      scrubberItems.push({
        id: `bucket-${b}-${start}`,
        start,
        end,
        targetIdx: activeIndex >= start && activeIndex <= end ? activeIndex : start,
        phaseBoundary,
        turnBoundary,
        turnIndex: steps[start]?.turnIndex,
        hasPivot
      });
    }
  }

  return { phases, activePhaseIdx, pivotSet, scrubberItems, turnCount, activeTurnIndex, turnStarts };
}

export function matchesStepFilter(
  step: TourStep,
  idx: number,
  filter: StepFilterKind,
  normalizedQuery: string,
  pivotSet: ReadonlySet<number>
): boolean {
  if (filter === "pivots" && !pivotSet.has(idx)) return false;
  const edit = isEditAction(step);
  if (filter === "edits" && step.phase !== "edit" && !edit) return false;
  const delegatedEdit = step.actionKind === "delegate" && Boolean(step.delegation?.editedFiles?.length);
  if (filter === "changes" && !edit && !delegatedEdit && getStepListBadge(step)?.kind !== "bash") return false;
  if (!normalizedQuery) return true;
  const haystack = [
    cleanStepTitle(step),
    step.toolSummary,
    step.primaryFile ?? "",
    ...step.targetFiles,
    step.delegation?.label ?? "",
    ...(step.delegation?.editedFiles ?? [])
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalizedQuery);
}
