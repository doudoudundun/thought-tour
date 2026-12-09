import type { FilteredNoiseStepRecord, StepNoiseReason, TourStep } from "./types.js";
import { isHistoryConversationStep } from "./hygiene-rules.js";

export interface StepNoiseClassification {
  reason: StepNoiseReason;
  detail: string;
}

export interface PruneNoiseStepsOptions {
  /** 0-based original step indices where a new user/actor follow-up turn begins. */
  turnBoundaryIndices?: ReadonlySet<number>;
}

export interface PruneNoiseStepsResult {
  steps: TourStep[];
  removedCount: number;
  removedByReason: Record<StepNoiseReason, number>;
  /** Concise audit trail of filtered spinning/hallucination steps (bounded to 80 entries). */
  removedSteps: FilteredNoiseStepRecord[];
  /** Maps original 0-based step index -> kept 0-based index (or nearest kept index). */
  indexMap: number[];
  /** For each kept step index `k`, stores its original 0-based index in the input array. */
  keptOriginalIndices: number[];
}

export function toFilteredNoiseRecord(
  step: TourStep,
  noise: StepNoiseClassification,
  originalIndex: number
): FilteredNoiseStepRecord {
  const reasoning = (step.rawReasoning || step.assistantText || "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    originalIndex,
    ...(step.id ? { originalStepId: step.id } : {}),
    reason: noise.reason,
    detail: noise.detail,
    actionKind: step.actionKind,
    ...(step.toolName ? { toolName: step.toolName } : {}),
    toolSummary: step.toolSummary || step.toolName || step.actionKind,
    ...(step.primaryFile ? { primaryFile: step.primaryFile } : {}),
    ...(step.timestamp ? { timestamp: step.timestamp } : {}),
    ...(reasoning ? { rawReasoningPreview: reasoning.slice(0, 140) } : {})
  };
}

const READ_ONLY_TOOLS = new Set([
  "get_repo_overview",
  "list_files",
  "search_code",
  "find_symbol",
  "find_references",
  "pack_context",
  "read_file",
  "read_symbol",
  "inspect_dependencies"
]);

const DIRECT_TARGET_TOOLS = new Set([
  "read_file",
  "read_symbol",
  "list_files",
  "get_repo_overview",
  "inspect_dependencies"
]);

const LOOP_REPEAT_NOTICE_RE =
  /\[Loop Guard:\s*(?:cached identical|deduplicated concurrent identical)\b/i;

const LOOP_ERROR_NOTICE_RE = /\[Loop Guard:\s*consecutive tool error\b/i;

const HALLUCINATION_ERROR_RE =
  /^(?:Error:\s*(?:ENOENT|File not found|Path not found|No such file|Unknown module|Invalid module path|Invalid path|Outside workspace|Symbol\b.*not found|Missing required|Unknown tool|Cannot read|EISDIR|ENOTDIR)|ENOENT\b|File not found\b|Path not found\b|Unknown module\b|Invalid module path\b|Invalid path\b|Symbol\s+["'`]?[^"'`\n]+["'`]?\s+not found\b)/i;

const META_EMPTY_SPIN_RE =
  /(?:working memory checkpoint|the task is vague|system-style instruction|user'?s message is|user'?s prompt is|do not repeat this exact query|loop guard)/i;

function stripLoopGuardPrefix(text: string): string {
  return text.replace(/\[Loop Guard:[^\]]*\]\s*/g, "").trim();
}

function canonicalizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "{}";
  const entries = Object.keys(args)
    .sort()
    .map((key) => {
      const val = args[key];
      const normalized = typeof val === "string" ? val.trim() : val;
      return [key, normalized];
    })
    .filter(([, val]) => val !== undefined && val !== "");
  return JSON.stringify(entries);
}

interface LineInterval {
  start: number;
  end: number;
}

function addInterval(map: Map<string, LineInterval[]>, file: string, start: number, end: number): void {
  const s = Math.min(start, end);
  const e = Math.max(start, end);
  const list = map.get(file) ?? [];
  list.push({ start: s, end: e });
  list.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineInterval[] = [];
  for (const item of list) {
    const prev = merged[merged.length - 1];
    if (prev && item.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, item.end);
    } else {
      merged.push({ ...item });
    }
  }
  map.set(file, merged);
}

function isRangeCovered(map: Map<string, LineInterval[]>, file: string, start: number, end: number): boolean {
  const list = map.get(file);
  if (!list?.length) return false;
  const s = Math.min(start, end);
  const e = Math.max(start, end);
  return list.some((interval) => interval.start <= s && interval.end >= e);
}

function isMutationStep(step: TourStep): boolean {
  const tool = step.toolName?.toLowerCase();
  return (
    step.actionKind === "edit" ||
    step.actionKind === "write" ||
    step.actionKind === "bash" ||
    tool === "propose_edit" ||
    tool === "git_diff"
  );
}

function parseSymbolHitRanges(
  step: TourStep
): Array<{ file: string; start: number; end: number }> {
  const preview = stripLoopGuardPrefix(step.toolOutputPreview ?? "");
  if (!preview) return [];
  const ranges: Array<{ file: string; start: number; end: number }> = [];
  for (const rawLine of preview.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_@./-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?\b/.exec(line);
    if (!match) return [];
    const start = Number(match[2]);
    const end = match[3] ? Number(match[3]) : start;
    ranges.push({ file: match[1], start, end });
  }
  return ranges;
}

class StepHygieneTracker {
  private readonly seenToolCalls = new Set<string>();
  private readonly readCoverage = new Map<string, LineInterval[]>();
  private lastThoughtSignature = "";
  private lastTurnIndex?: number;

  resetReadHistory(): void {
    this.seenToolCalls.clear();
    this.readCoverage.clear();
  }

  resetTurnHistory(): void {
    this.resetReadHistory();
    this.lastThoughtSignature = "";
  }

  private syncTurnBoundary(turnIndex?: number): void {
    if (
      typeof turnIndex === "number" &&
      turnIndex > 0 &&
      this.lastTurnIndex !== undefined &&
      turnIndex !== this.lastTurnIndex
    ) {
      // A new user conversation turn legitimately re-inspects files from earlier turns.
      this.resetTurnHistory();
    }
    if (typeof turnIndex === "number" && turnIndex > 0) {
      this.lastTurnIndex = turnIndex;
    }
  }

  observeKept(step: TourStep): void {
    this.syncTurnBoundary(step.turnIndex);
    if (isMutationStep(step)) {
      this.resetReadHistory();
      this.lastThoughtSignature = "";
      return;
    }
    const tool = step.toolName;
    if (tool && READ_ONLY_TOOLS.has(tool)) {
      this.seenToolCalls.add(`${tool}::${canonicalizeArgs(step.toolArgs)}`);
    }
    if (
      (tool === "read_file" || tool === "read_symbol") &&
      step.primaryFile &&
      step.focusRange &&
      step.toolOutputPreview?.trim()
    ) {
      addInterval(
        this.readCoverage,
        step.primaryFile,
        step.focusRange.startLine,
        step.focusRange.endLine
      );
    }
    if (step.actionKind === "thought") {
      this.lastThoughtSignature = (step.rawReasoning || step.assistantText || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160)
        .toLowerCase();
    } else {
      this.lastThoughtSignature = "";
    }
  }

  classify(step: TourStep): StepNoiseClassification | null {
    // Filter Actor reads of historical conversations / session JSONs even for read-only bash commands.
    const historyCheck = isHistoryConversationStep(step);
    if (historyCheck.matched) {
      return {
        reason: "history-context",
        detail: historyCheck.detail
      };
    }

    // Never remove mutations, verifications, subagent delegations, or final summaries.
    if (isMutationStep(step) || step.actionKind === "summary" || step.actionKind === "delegate") {
      return null;
    }

    // Do not penalize fresh reads after entering a new conversation turn.
    const isNewTurn =
      typeof step.turnIndex === "number" &&
      step.turnIndex > 0 &&
      this.lastTurnIndex !== undefined &&
      step.turnIndex !== this.lastTurnIndex;

    const rawPreview = step.toolOutputPreview ?? "";
    const tool = step.toolName;

    // 1. Loop Guard cached/deduplicated identical call -> pure spinning repeat.
    if (LOOP_REPEAT_NOTICE_RE.test(rawPreview)) {
      return {
        reason: "loop-repeat",
        detail: `Duplicate ${tool || step.actionKind} call intercepted by Loop Guard`
      };
    }

    // 2. Hallucinated target errors on direct-access tools (while preserving legitimate 0-hit searches and candidate reads).
    if (LOOP_ERROR_NOTICE_RE.test(rawPreview)) {
      return {
        reason: "hallucination",
        detail: `Consecutive tool error on ${tool || step.actionKind}`
      };
    }
    if (tool && DIRECT_TARGET_TOOLS.has(tool) && (step.searchHits?.length ?? 0) === 0) {
      const cleaned = stripLoopGuardPrefix(rawPreview);
      if (cleaned && HALLUCINATION_ERROR_RE.test(cleaned)) {
        return {
          reason: "hallucination",
          detail: `Non-existent path/symbol/module error on ${tool}`
        };
      }
    }

    // 3. Exact duplicate read-only tool call with identical args (no intervening edits or new turn).
    if (!isNewTurn && tool && READ_ONLY_TOOLS.has(tool)) {
      const key = `${tool}::${canonicalizeArgs(step.toolArgs)}`;
      if (this.seenToolCalls.has(key)) {
        return {
          reason: "loop-repeat",
          detail: `Repeated identical ${tool} call without intervening changes`
        };
      }
    }

    // 4. Strictly subsumed read_file / read_symbol range already covered earlier in the same turn.
    if (
      !isNewTurn &&
      (tool === "read_file" || tool === "read_symbol") &&
      step.primaryFile &&
      step.focusRange &&
      rawPreview.trim() &&
      isRangeCovered(
        this.readCoverage,
        step.primaryFile,
        step.focusRange.startLine,
        step.focusRange.endLine
      )
    ) {
      return {
        reason: "loop-repeat",
        detail: `Re-read ${step.primaryFile} L${step.focusRange.startLine}-${step.focusRange.endLine} already covered earlier`
      };
    }

    // 5. Redundant find_symbol whose entire returned range(s) were already read in full earlier in the same turn.
    if (!isNewTurn && tool === "find_symbol" && rawPreview.trim()) {
      const hitRanges = parseSymbolHitRanges(step);
      if (
        hitRanges.length > 0 &&
        hitRanges.every((h) => isRangeCovered(this.readCoverage, h.file, h.start, h.end))
      ) {
        return {
          reason: "loop-repeat",
          detail: `Symbol lookup already covered by previously read lines`
        };
      }
    }

    // 6. Empty or meta-checkpoint spinning thought with no tool call and no file anchors.
    if (
      step.actionKind === "thought" &&
      !tool &&
      !step.primaryFile &&
      step.targetFiles.length === 0
    ) {
      const text = (step.rawReasoning || step.assistantText || "").replace(/\s+/g, " ").trim();
      const sig = text.slice(0, 160).toLowerCase();
      if (text.length < 12) {
        return { reason: "empty-spin", detail: "Empty thought step" };
      }
      if (!isNewTurn && sig && sig === this.lastThoughtSignature) {
        return { reason: "empty-spin", detail: "Repeated identical thought step" };
      }
      if (META_EMPTY_SPIN_RE.test(text) && !/[A-Za-z0-9_/-]+\.[A-Za-z0-9]{1,6}\b/.test(text)) {
        return { reason: "empty-spin", detail: "Meta-checkpoint confusion thought without code clues" };
      }
    }

    return null;
  }
}

/**
 * Classifies whether `step` is redundant spinning/hallucination noise relative to `priorKeptSteps`.
 * Returns `null` for all legitimate exploration steps, including negative searches and ruled-out candidate reads.
 */
export function classifyStepNoise(
  step: TourStep,
  priorKeptSteps: readonly TourStep[]
): StepNoiseClassification | null {
  const tracker = new StepHygieneTracker();
  for (const prev of priorKeptSteps) {
    tracker.observeKept(prev);
  }
  return tracker.classify(step);
}

/**
 * Filters spinning duplicates, hallucinated path/symbol errors, and empty meta-thoughts from a step timeline,
 * preserving all legitimate exploration and wrong-answer elimination steps, and re-indexing kept steps cleanly.
 */
export function pruneNoiseSteps(
  steps: readonly TourStep[],
  options?: PruneNoiseStepsOptions
): PruneNoiseStepsResult {
  const tracker = new StepHygieneTracker();
  const kept: TourStep[] = [];
  const removedByReason: Record<StepNoiseReason, number> = {
    "loop-repeat": 0,
    hallucination: 0,
    "empty-spin": 0,
    "history-context": 0
  };
  const removedSteps: FilteredNoiseStepRecord[] = [];
  const keptOriginalIndices: number[] = [];

  for (let i = 0; i < steps.length; i++) {
    if (i > 0 && options?.turnBoundaryIndices?.has(i)) {
      tracker.resetTurnHistory();
    }
    const step = steps[i];
    const noise = tracker.classify(step);
    if (noise) {
      removedByReason[noise.reason] += 1;
      if (removedSteps.length < 80) {
        removedSteps.push(toFilteredNoiseRecord(step, noise, i));
      }
      continue;
    }
    tracker.observeKept(step);
    keptOriginalIndices.push(i);
    kept.push({ ...step, index: kept.length });
  }

  // Build oldIndex -> nearest kept newIndex map for remapping activeStepIndex cleanly.
  const indexMap: number[] = [];
  let cursor = 0;
  for (let oldIdx = 0; oldIdx < steps.length; oldIdx++) {
    if (kept.length === 0) {
      indexMap.push(-1);
      continue;
    }
    while (
      cursor + 1 < keptOriginalIndices.length &&
      keptOriginalIndices[cursor] < oldIdx
    ) {
      cursor++;
    }
    if (keptOriginalIndices[cursor] === oldIdx) {
      indexMap.push(cursor);
    } else if (keptOriginalIndices[cursor] > oldIdx) {
      // Snap forward to next valid step (or previous if at the end)
      indexMap.push(cursor);
    } else {
      indexMap.push(kept.length - 1);
    }
  }

  return {
    steps: kept,
    removedCount: steps.length - kept.length,
    removedByReason,
    removedSteps,
    indexMap,
    keptOriginalIndices
  };
}
