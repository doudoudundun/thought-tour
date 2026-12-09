import {
  computeReadingOrderPlan,
  getExecutionOrderIndices,
  hasPhysicalReadingOrder,
  isClusterableFileRead,
  type CodeGraph,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

export type StepOrderMode = "reading" | "execution";

export const STEP_ORDER_STORAGE_KEY = "thought-tour.stepOrderMode";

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
  /** Reading-order indices (regardless of current mode). */
  readingStepIndices: number[];
  /** Execution-order indices (reconstructed from executionIndex when physically reordered). */
  executionStepIndices: number[];
  /** 0-based position in `orderedStepIndices` keyed by canonical step index. */
  positionByStepIndex: Map<number, number>;
  /** Count of clustered same-file continuations (physical or virtual). */
  reorderedCount: number;
  /** True when reading order differs from raw execution order (either physically or virtually). */
  hasReordering: boolean;
  /** True when steps were already physically renumbered into reading order on import/reorder. */
  physicallyReordered: boolean;
  /** True when this saved session can be permanently renumbered into reading order on the server. */
  needsPhysicalReorder: boolean;
  /** Explanations for moved/deferred steps in reading mode. */
  stepNoteByIndex: Map<number, ReadingOrderStepNote>;
  /** Same-file read segment groups keyed by canonical step index. */
  fileSegmentsByStepIndex: Map<number, FileReadSegmentGroup>;
}

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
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
 * Computes display/navigation step order and same-file read segments using the
 * shared causality-safe reading-order engine. Supports both already-renumbered
 * sessions (`executionIndex` present) and legacy saved sessions.
 */
export function buildReadingOrder(
  session: TourSession | null,
  mode: StepOrderMode = "reading",
  graph: CodeGraph | null = null
): ReadingOrderModel {
  const steps = session?.steps ?? [];
  const n = steps.length;

  if (n === 0) {
    return {
      mode,
      orderedStepIndices: [],
      readingStepIndices: [],
      executionStepIndices: [],
      positionByStepIndex: new Map(),
      reorderedCount: 0,
      hasReordering: false,
      physicallyReordered: false,
      needsPhysicalReorder: false,
      stepNoteByIndex: new Map(),
      fileSegmentsByStepIndex: new Map()
    };
  }

  const identity = Array.from({ length: n }, (_, i) => i);
  const plan = computeReadingOrderPlan(steps, session?.dossier?.phases);
  const physicallyReordered = hasPhysicalReadingOrder(steps);
  const executionStepIndices = physicallyReordered ? getExecutionOrderIndices(steps) : identity;
  const readingStepIndices = plan.hasReordering ? plan.orderedIndices : identity;

  const stepNoteByIndex = new Map<number, ReadingOrderStepNote>();

  // First record provenance notes for steps already physically reordered on import/reorder.
  let physicalClusteredCount = 0;
  if (physicallyReordered) {
    for (let idx = 0; idx < n; idx++) {
      const step = steps[idx];
      if (!step.readingOrderRole) continue;
      const origExecNum = (typeof step.executionIndex === "number" ? step.executionIndex : idx) + 1;
      const base = fileBasename(step.primaryFile);
      if (step.readingOrderRole === "clustered-continuation") {
        physicalClusteredCount += 1;
        stepNoteByIndex.set(idx, {
          kind: "clustered-continuation",
          anchorStepIndex: Math.max(0, idx - 1),
          file: step.primaryFile,
          label: "同文件聚拢",
          tooltip: `已按阅读序重编为 #${idx + 1}（原执行序 #${origExecNum}）：紧接前段连续精读 ${base || "同一文件"}`
        });
      } else {
        stepNoteByIndex.set(idx, {
          kind: "deferred-parallel",
          anchorStepIndex: Math.max(0, idx - 1),
          file: step.primaryFile,
          label: "并行延后",
          tooltip: `已按阅读序重编为 #${idx + 1}（原执行序 #${origExecNum}）：原与前段同轮并行，已排在同文件连续精读之后`
        });
      }
    }
  }

  // Layer virtual reordering notes if additional uncompacted continuations exist.
  if (plan.hasReordering) {
    for (const [stepIdx, meta] of plan.movedMeta) {
      const base = fileBasename(meta.file);
      if (meta.kind === "clustered-continuation") {
        const skippedText = (meta.skippedIndices ?? []).map((i) => `#${i + 1}`).join("、");
        stepNoteByIndex.set(stepIdx, {
          kind: "clustered-continuation",
          anchorStepIndex: meta.anchorStepIndex,
          file: meta.file,
          label: "同文件聚拢",
          tooltip: `原执行序 #${stepIdx + 1}：已紧接 #${meta.anchorStepIndex + 1} 连续精读 ${base}（延后展示中途只读旁支 ${skippedText}）`
        });
      } else {
        stepNoteByIndex.set(stepIdx, {
          kind: "deferred-parallel",
          anchorStepIndex: meta.anchorStepIndex,
          file: meta.file,
          label: meta.isParallel ? "并行延后" : "延后展开",
          tooltip: meta.isParallel
            ? `原执行序 #${stepIdx + 1}：与 #${meta.anchorStepIndex + 1} 同轮并行发起，阅读序待 ${base} 连续读完后展开`
            : `原执行序 #${stepIdx + 1}：阅读序待 ${base} 连续精读完成后展开`
        });
      }
    }
  }

  const reorderedCount = Math.max(plan.reorderedCount, physicalClusteredCount);
  const hasReordering = plan.hasReordering || physicallyReordered;
  const needsPhysicalReorder = plan.hasReordering;
  const orderedStepIndices =
    mode === "reading" ? readingStepIndices : executionStepIndices;

  const positionByStepIndex = new Map<number, number>();
  for (let pos = 0; pos < orderedStepIndices.length; pos++) {
    positionByStepIndex.set(orderedStepIndices[pos], pos);
  }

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
    executionStepIndices,
    positionByStepIndex,
    reorderedCount,
    hasReordering,
    physicallyReordered,
    needsPhysicalReorder,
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
