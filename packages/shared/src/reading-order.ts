import type { SessionPhase, TourStep } from "./types.js";

const MAX_INTERRUPTION_GAP = 3;
const PARALLEL_TIMESTAMP_WINDOW_MS = 250;

export type ReadingOrderRole = "clustered-continuation" | "deferred-parallel";

export interface ReadingOrderMoveMeta {
  kind: ReadingOrderRole;
  anchorStepIndex: number;
  file?: string;
  skippedIndices?: number[];
  isParallel?: boolean;
}

export interface ReadingOrderPlan {
  /** Permutation of 0..steps.length-1 representing causality-safe reading order. */
  orderedIndices: number[];
  /** Number of interrupted same-file read continuations clustered together. */
  reorderedCount: number;
  /** True if orderedIndices differs from [0..n-1]. */
  hasReordering: boolean;
  /** Metadata keyed by the step's index BEFORE applying this plan. */
  movedMeta: Map<number, ReadingOrderMoveMeta>;
}

export interface ReorderedStepsResult {
  steps: TourStep[];
  changed: boolean;
  reorderedCount: number;
  oldToNewIndex: Map<number, number>;
  /** 0-based indices in the NEW steps array whose narration/bridges should be refreshed. */
  affectedNewIndices: number[];
}

function getStepTurn(step?: TourStep): number {
  return typeof step?.turnIndex === "number" && step.turnIndex > 0 ? step.turnIndex : 1;
}

export function isClusterableFileRead(step?: TourStep): boolean {
  return Boolean(step && step.actionKind === "read" && step.primaryFile);
}

function isReadOnlyStep(step?: TourStep): boolean {
  if (!step) return false;
  return (
    step.actionKind === "read" ||
    step.actionKind === "grep" ||
    step.actionKind === "glob" ||
    step.actionKind === "deps"
  );
}

export function isParallelBatchPair(a?: TourStep, b?: TourStep): boolean {
  if (!a || !b || getStepTurn(a) !== getStepTurn(b)) return false;
  const ra = (a.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  const rb = (b.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  if (ra.length >= 20 && ra === rb) return true;
  const ta = Date.parse(a.timestamp);
  const tb = Date.parse(b.timestamp);
  return Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(tb - ta) <= PARALLEL_TIMESTAMP_WINDOW_MS;
}

/**
 * Computes a causality-safe reading-order permutation that clusters interrupted
 * same-file read continuations within the same turn and phase, never crossing
 * edit/write/bash/delegate/summary/thought barriers.
 */
export function computeReadingOrderPlan(
  steps: readonly TourStep[],
  phases?: readonly SessionPhase[]
): ReadingOrderPlan {
  const n = steps.length;
  if (n === 0) {
    return {
      orderedIndices: [],
      reorderedCount: 0,
      hasReordering: false,
      movedMeta: new Map()
    };
  }

  const phaseByStep = new Int32Array(n).fill(-1);
  if (phases?.length) {
    for (let pIdx = 0; pIdx < phases.length; pIdx++) {
      const phase = phases[pIdx];
      const start = Math.max(0, phase.startStep);
      const end = Math.min(n - 1, phase.endStep);
      for (let s = start; s <= end; s++) {
        phaseByStep[s] = pIdx;
      }
    }
  }

  const visited = new Uint8Array(n);
  const orderedIndices: number[] = [];
  const movedMeta = new Map<number, ReadingOrderMoveMeta>();
  let reorderedCount = 0;

  for (let cursor = 0; cursor < n; cursor++) {
    if (visited[cursor]) continue;
    visited[cursor] = 1;
    orderedIndices.push(cursor);

    const anchorStep = steps[cursor];
    if (!isClusterableFileRead(anchorStep)) continue;

    const targetFile = anchorStep.primaryFile!;
    const anchorTurn = getStepTurn(anchorStep);
    const anchorPhase = phaseByStep[cursor];
    let lastEmitted = cursor;

    while (true) {
      let foundNext = -1;
      const intervening: number[] = [];

      for (let probe = lastEmitted + 1; probe < n; probe++) {
        if (visited[probe]) continue;
        const cand = steps[probe];
        if (getStepTurn(cand) !== anchorTurn) break;
        if (phaseByStep[probe] !== anchorPhase) break;
        if (!isReadOnlyStep(cand)) break;

        if (isClusterableFileRead(cand) && cand.primaryFile === targetFile) {
          foundNext = probe;
          break;
        }

        intervening.push(probe);
        if (intervening.length > MAX_INTERRUPTION_GAP) break;
      }

      if (foundNext < 0) break;

      if (intervening.length === 0) {
        visited[foundNext] = 1;
        orderedIndices.push(foundNext);
        lastEmitted = foundNext;
        continue;
      }

      const hasParallelIntervening = intervening.some((mid) =>
        isParallelBatchPair(steps[lastEmitted], steps[mid])
      );
      if (!hasParallelIntervening && intervening.length > 2) {
        break;
      }

      visited[foundNext] = 1;
      orderedIndices.push(foundNext);
      reorderedCount += 1;

      movedMeta.set(foundNext, {
        kind: "clustered-continuation",
        anchorStepIndex: lastEmitted,
        file: targetFile,
        skippedIndices: [...intervening]
      });

      for (const mid of intervening) {
        if (movedMeta.has(mid)) continue;
        movedMeta.set(mid, {
          kind: "deferred-parallel",
          anchorStepIndex: lastEmitted,
          file: targetFile,
          isParallel: isParallelBatchPair(steps[lastEmitted], steps[mid])
        });
      }

      lastEmitted = foundNext;
    }
  }

  return {
    orderedIndices,
    reorderedCount,
    hasReordering: reorderedCount > 0,
    movedMeta
  };
}

/**
 * Physically reorders steps into causality-safe reading order, re-stamping
 * canonical `step.index` while preserving original `executionIndex` provenance.
 * Idempotent when called on already-ordered steps.
 */
export function reorderStepsForReading(
  steps: readonly TourStep[],
  phases?: readonly SessionPhase[]
): ReorderedStepsResult {
  const plan = computeReadingOrderPlan(steps, phases);
  const oldToNewIndex = new Map<number, number>();
  if (!plan.hasReordering) {
    steps.forEach((_, idx) => oldToNewIndex.set(idx, idx));
    return {
      steps: [...steps],
      changed: false,
      reorderedCount: 0,
      oldToNewIndex,
      affectedNewIndices: []
    };
  }

  plan.orderedIndices.forEach((oldIdx, newIdx) => {
    oldToNewIndex.set(oldIdx, newIdx);
  });

  const reordered: TourStep[] = plan.orderedIndices.map((oldIdx, newIdx) => {
    const orig = steps[oldIdx];
    const meta = plan.movedMeta.get(oldIdx);
    const executionIndex = typeof orig.executionIndex === "number" ? orig.executionIndex : oldIdx;
    return {
      ...orig,
      index: newIdx,
      executionIndex,
      ...(meta ? { readingOrderRole: meta.kind } : orig.readingOrderRole ? { readingOrderRole: orig.readingOrderRole } : {})
    };
  });

  // Collect steps whose position OR immediate same-turn neighbors changed.
  const affected = new Set<number>();
  for (let newIdx = 0; newIdx < reordered.length; newIdx++) {
    const oldIdx = plan.orderedIndices[newIdx];
    const prevOld = newIdx > 0 ? plan.orderedIndices[newIdx - 1] : -1;
    const nextOld = newIdx + 1 < reordered.length ? plan.orderedIndices[newIdx + 1] : -1;
    const sameTurnPrev = newIdx > 0 && getStepTurn(reordered[newIdx - 1]) === getStepTurn(reordered[newIdx]);
    const sameTurnNext =
      newIdx + 1 < reordered.length && getStepTurn(reordered[newIdx + 1]) === getStepTurn(reordered[newIdx]);

    if (oldIdx !== newIdx) {
      affected.add(newIdx);
    } else if (
      (sameTurnPrev && prevOld !== oldIdx - 1) ||
      (sameTurnNext && nextOld !== oldIdx + 1)
    ) {
      affected.add(newIdx);
    }
  }

  return {
    steps: reordered,
    changed: true,
    reorderedCount: plan.reorderedCount,
    oldToNewIndex,
    affectedNewIndices: [...affected].sort((a, b) => a - b)
  };
}

/** Returns true if the steps already carry physical reading-order provenance. */
export function hasPhysicalReadingOrder(steps: readonly TourStep[]): boolean {
  return steps.some(
    (step, idx) =>
      (typeof step.executionIndex === "number" && step.executionIndex !== idx) ||
      Boolean(step.readingOrderRole)
  );
}

/** Reconstructs chronological execution-order indices from `step.executionIndex` when physically reordered. */
export function getExecutionOrderIndices(steps: readonly TourStep[]): number[] {
  const indices = Array.from({ length: steps.length }, (_, i) => i);
  if (!hasPhysicalReadingOrder(steps)) return indices;
  return indices.sort((a, b) => {
    const ea = typeof steps[a]?.executionIndex === "number" ? steps[a]!.executionIndex! : a;
    const eb = typeof steps[b]?.executionIndex === "number" ? steps[b]!.executionIndex! : b;
    return ea - eb || a - b;
  });
}
