import type { CodeGraph, TourSession, TourStep } from "@thought-tour/shared";

export type StepOrderMode = "reading" | "execution";

export const STEP_ORDER_STORAGE_KEY = "thought-tour.stepOrderMode";
const MAX_INTERRUPTION_GAP = 3;
const PARALLEL_TIMESTAMP_WINDOW_MS = 250;

export interface FileReadSegment {
  stepIndex: number;
  startLine?: number;
  endLine?: number;
  symbolName?: string;
  rangeLabel: string;
}

export interface FileReadSegmentGroup {
  file: string;
  segments: FileReadSegment[];
  currentSegmentIdx: number;
  totalLines?: number;
  coveredLines: number;
  partiallyRead: boolean;
}

export interface ReadingOrderStepNote {
  kind: "clustered-continuation" | "deferred-parallel";
  anchorStepIndex: number;
  file?: string;
  label: string;
  tooltip: string;
}

export interface ReadingOrderModel {
  mode: StepOrderMode;
  /** Canonical step indices in active display/navigation order. */
  orderedStepIndices: number[];
  /** Always-computed reading-order indices (regardless of current mode). */
  readingStepIndices: number[];
  /** 0-based position in `orderedStepIndices` keyed by canonical step index. */
  positionByStepIndex: Map<number, number>;
  /** Count of interrupted same-file continuations clustered in reading mode. */
  reorderedCount: number;
  /** True when reading order differs from raw execution order. */
  hasReordering: boolean;
  /** Explanations for moved/deferred steps (populated when reordered). */
  stepNoteByIndex: Map<number, ReadingOrderStepNote>;
  /** Same-file read segment groups keyed by canonical step index. */
  fileSegmentsByStepIndex: Map<number, FileReadSegmentGroup>;
}

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function getStepTurn(step?: TourStep): number {
  return typeof step?.turnIndex === "number" && step.turnIndex > 0 ? step.turnIndex : 1;
}

function isClusterableFileRead(step?: TourStep): boolean {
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

function formatSegmentRange(step: TourStep): string {
  if (step.focusRange) {
    const { startLine, endLine } = step.focusRange;
    if (endLine > startLine) return `L${startLine}–${endLine}`;
    return `L${startLine}`;
  }
  return "片段";
}

function computeMergedCoveredLines(segments: readonly FileReadSegment[]): number {
  const ranges: Array<[number, number]> = [];
  for (const seg of segments) {
    if (typeof seg.startLine === "number" && seg.startLine > 0) {
      const end = typeof seg.endLine === "number" && seg.endLine >= seg.startLine ? seg.endLine : seg.startLine;
      ranges.push([seg.startLine, end]);
    }
  }
  if (!ranges.length) return 0;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [curStart, curEnd] = ranges[0];
  for (let i = 1; i < ranges.length; i++) {
    const [nextStart, nextEnd] = ranges[i];
    if (nextStart <= curEnd + 1) {
      curEnd = Math.max(curEnd, nextEnd);
    } else {
      total += curEnd - curStart + 1;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart + 1;
  return total;
}

export function loadSavedStepOrderMode(): StepOrderMode {
  try {
    const raw = window.localStorage.getItem(STEP_ORDER_STORAGE_KEY);
    return raw === "execution" ? "execution" : "reading";
  } catch {
    return "reading";
  }
}

export function saveStepOrderMode(mode: StepOrderMode): void {
  try {
    window.localStorage.setItem(STEP_ORDER_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/**
 * Computes a causality-safe reading order that clusters interrupted same-file read
 * continuations within the same turn and phase, without ever crossing write/command
 * barriers or mutating canonical step indices.
 */
export function buildReadingOrder(
  session: TourSession | null,
  mode: StepOrderMode = "reading",
  graph: CodeGraph | null = null
): ReadingOrderModel {
  const steps = session?.steps ?? [];
  const n = steps.length;
  const executionIndices = Array.from({ length: n }, (_, i) => i);

  if (n === 0) {
    return {
      mode,
      orderedStepIndices: [],
      readingStepIndices: [],
      positionByStepIndex: new Map(),
      reorderedCount: 0,
      hasReordering: false,
      stepNoteByIndex: new Map(),
      fileSegmentsByStepIndex: new Map()
    };
  }

  // Map each step to its dossier phase index (if dossier phases cover the session).
  const phaseByStep = new Int32Array(n).fill(-1);
  const phases = session?.dossier?.phases ?? [];
  for (let pIdx = 0; pIdx < phases.length; pIdx++) {
    const phase = phases[pIdx];
    const start = Math.max(0, phase.startStep);
    const end = Math.min(n - 1, phase.endStep);
    for (let s = start; s <= end; s++) {
      phaseByStep[s] = pIdx;
    }
  }

  const visited = new Uint8Array(n);
  const readingStepIndices: number[] = [];
  const stepNoteByIndex = new Map<number, ReadingOrderStepNote>();
  let reorderedCount = 0;

  for (let cursor = 0; cursor < n; cursor++) {
    if (visited[cursor]) continue;
    visited[cursor] = 1;
    readingStepIndices.push(cursor);

    const anchorStep = steps[cursor];
    if (!isClusterableFileRead(anchorStep)) continue;

    const targetFile = anchorStep.primaryFile!;
    const anchorTurn = getStepTurn(anchorStep);
    const anchorPhase = phaseByStep[cursor];
    let lastEmitted = cursor;

    // Repeatedly pull immediate or locally interrupted same-file read continuations.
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
        readingStepIndices.push(foundNext);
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
      readingStepIndices.push(foundNext);
      reorderedCount += 1;

      const base = fileBasename(targetFile);
      const skippedText = intervening.map((idx) => `#${idx + 1}`).join("、");
      stepNoteByIndex.set(foundNext, {
        kind: "clustered-continuation",
        anchorStepIndex: lastEmitted,
        file: targetFile,
        label: "同文件聚拢",
        tooltip: `原执行序 #${foundNext + 1}：已紧接 #${lastEmitted + 1} 连续精读 ${base}（延后展示中途只读旁支 ${skippedText}）`
      });

      for (const mid of intervening) {
        if (stepNoteByIndex.has(mid)) continue;
        const parallel = isParallelBatchPair(steps[lastEmitted], steps[mid]);
        stepNoteByIndex.set(mid, {
          kind: "deferred-parallel",
          anchorStepIndex: lastEmitted,
          file: targetFile,
          label: parallel ? "并行延后" : "延后展开",
          tooltip: parallel
            ? `原执行序 #${mid + 1}：与 #${lastEmitted + 1} 同轮并行发起，阅读序待 ${base} 连续读完后展开`
            : `原执行序 #${mid + 1}：阅读序待 ${base} 连续精读完成后展开`
        });
      }

      lastEmitted = foundNext;
    }
  }

  const hasReordering = reorderedCount > 0;
  const orderedStepIndices = mode === "reading" && hasReordering ? readingStepIndices : executionIndices;
  const positionByStepIndex = new Map<number, number>();
  for (let pos = 0; pos < orderedStepIndices.length; pos++) {
    positionByStepIndex.set(orderedStepIndices[pos], pos);
  }

  // Build per-file read segments in active display order so progress chips match navigation flow.
  const lineCountByFile = new Map<string, number>();
  for (const node of graph?.nodes ?? []) {
    if (node.lineCount > 0) lineCountByFile.set(node.id, node.lineCount);
  }

  const readsByFile = new Map<string, FileReadSegment[]>();
  for (const idx of orderedStepIndices) {
    const step = steps[idx];
    if (!isClusterableFileRead(step)) continue;
    const file = step.primaryFile!;
    const list = readsByFile.get(file) ?? [];
    list.push({
      stepIndex: idx,
      startLine: step.focusRange?.startLine,
      endLine: step.focusRange?.endLine,
      symbolName: step.focusRange?.symbolName,
      rangeLabel: formatSegmentRange(step)
    });
    readsByFile.set(file, list);
  }

  const fileSegmentsByStepIndex = new Map<number, FileReadSegmentGroup>();
  for (const [file, segments] of readsByFile) {
    const totalLines = lineCountByFile.get(file);
    const coveredLines = computeMergedCoveredLines(segments);
    const partiallyRead = Boolean(
      totalLines && totalLines > 0 && coveredLines > 0 && coveredLines < totalLines * 0.85
    );
    segments.forEach((seg, segIdx) => {
      fileSegmentsByStepIndex.set(seg.stepIndex, {
        file,
        segments,
        currentSegmentIdx: segIdx,
        totalLines,
        coveredLines,
        partiallyRead
      });
    });
  }

  return {
    mode,
    orderedStepIndices,
    readingStepIndices,
    positionByStepIndex,
    reorderedCount,
    hasReordering,
    stepNoteByIndex,
    fileSegmentsByStepIndex
  };
}

export function getAdjacentStepIndex(
  model: ReadingOrderModel,
  activeStepIndex: number,
  delta: 1 | -1
): number | null {
  if (!model.orderedStepIndices.length) return null;
  const pos = model.positionByStepIndex.get(activeStepIndex);
  if (pos === undefined) return null;
  const nextPos = pos + delta;
  if (nextPos < 0 || nextPos >= model.orderedStepIndices.length) return null;
  return model.orderedStepIndices[nextPos];
}
