import { isSecretPathSegment, type TourSession, type TourStep } from "@thought-tour/shared";
import { stepHasNativeDiff } from "./step-diff-logic";

export interface TermMatch {
  line0: number;
  startCol: number;
  endCol: number;
}

export interface StepTermLink {
  label: string;
  line?: number;
}

export interface StepBridgeBookmark {
  line: number;
  nextStepIndex: number;
  nextLabel: string;
  snippet: string;
}

export interface SameFileStepRange {
  stepIndex: number;
  startLine: number;
  endLine: number;
  title: string;
  isEdit: boolean;
  isPivot: boolean;
  symbolName?: string;
}

export interface ExplanationLineRef {
  line: number;
  endLine?: number;
  term?: string;
}

const IDENTIFIER_ONLY = /^[A-Za-z_$][\w$]*$/;
const IGNORE_TERMS = new Set([
  "L1",
  "JSON",
  "HTTP",
  "HTTPS",
  "WebSocket",
  "API",
  "CLI",
  "UI",
  "VS",
  "Code",
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "void",
  "Promise",
  "Record",
  "Array"
]);

/** Validates that a relative path stays inside a workspace and never targets sensitive dotfiles or keys. */
export function safeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\\:]/.test(value)) {
    return false;
  }
  return value.split("/").every((part) => part && part !== "." && part !== ".." && !isSecretPathSegment(part));
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[\w$]/.test(ch));
}

function collectRangeMatches(
  lines: readonly string[],
  fromLine1: number,
  toLine1: number,
  needle: string,
  requireBoundary: boolean,
  caseInsensitive: boolean
): TermMatch[] {
  const target = caseInsensitive ? needle.toLowerCase() : needle;
  const matches: TermMatch[] = [];
  for (let line1 = fromLine1; line1 <= toLine1; line1++) {
    const line0 = line1 - 1;
    const raw = lines[line0];
    if (raw === undefined) continue;
    const haystack = caseInsensitive ? raw.toLowerCase() : raw;
    let cursor = 0;
    while (cursor <= haystack.length - target.length) {
      const idx = haystack.indexOf(target, cursor);
      if (idx < 0) break;
      const endCol = idx + target.length;
      if (!requireBoundary || (!isWordChar(raw[idx - 1]) && !isWordChar(raw[endCol]))) {
        matches.push({ line0, startCol: idx, endCol });
      }
      cursor = endCol;
    }
  }
  return matches;
}

/**
 * Finds occurrences of a symbol or term within a 1-based line range, falling back to +/-3
 * neighboring lines and case-insensitive matching only when the primary search finds nothing.
 */
export function findTermMatchesInLines(
  lines: readonly string[],
  startLine1: number,
  endLine1: number,
  term: string
): TermMatch[] {
  const needle = term.trim();
  if (!needle || lines.length === 0) return [];
  const start = Math.max(1, Math.min(lines.length, Math.trunc(startLine1)));
  const end = Math.max(start, Math.min(lines.length, Math.trunc(endLine1)));
  const nearFrom = Math.max(1, start - 3);
  const nearTo = Math.min(lines.length, end + 3);
  const requireBoundary = IDENTIFIER_ONLY.test(needle);

  const primary = collectRangeMatches(lines, start, end, needle, requireBoundary, false);
  if (primary.length > 0) return primary;

  const nearby = collectRangeMatches(lines, nearFrom, nearTo, needle, requireBoundary, false);
  if (nearby.length > 0) return nearby;

  const primaryCi = collectRangeMatches(lines, start, end, needle, requireBoundary, true);
  if (primaryCi.length > 0) return primaryCi;

  return collectRangeMatches(lines, nearFrom, nearTo, needle, requireBoundary, true);
}

/** Extracts unique clickable symbol/term links from a step's focus range and next-step contract note. */
export function extractStepTermLinks(step: TourStep, limit = 6): StepTermLink[] {
  const links: StepTermLink[] = [];
  const seen = new Set<string>();

  const pushLink = (label: string, line?: number) => {
    const clean = label.trim();
    if (clean.length < 2 || IGNORE_TERMS.has(clean) || /^L\d+(?:[-–~]\d+)?$/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ label: clean, line });
  };

  if (step.focusRange?.symbolName) {
    pushLink(step.focusRange.symbolName, step.focusRange.startLine);
  }

  const nextUsage = step.narrator.nextStepUsage?.trim();
  if (nextUsage) {
    const backtickPattern = /`([A-Za-z_$][\w$]{1,48})`(?:\s*[（(]?\s*(?:L|行|#|:)?\s*(\d+))?/g;
    for (const match of nextUsage.matchAll(backtickPattern)) {
      if (links.length >= limit) break;
      const lineNum = match[2] ? Number(match[2]) : undefined;
      pushLink(match[1], lineNum && Number.isSafeInteger(lineNum) ? lineNum : undefined);
    }

    const lineRefPattern = /\b([A-Za-z_$][A-Za-z0-9_$]{2,48})\b\s*(?:\(\s*(?:L|第)?\s*(\d+)(?:\s*[-–~]\s*\d+)?\s*(?:行)?\s*\)|[:：#]\s*(\d+)|\bL(\d+)\b)/g;
    for (const match of nextUsage.matchAll(lineRefPattern)) {
      if (links.length >= limit) break;
      const rawLine = match[2] ?? match[3] ?? match[4];
      const lineNum = rawLine ? Number(rawLine) : undefined;
      pushLink(match[1], lineNum && Number.isSafeInteger(lineNum) ? lineNum : undefined);
    }

    if (links.length < limit) {
      const symbolLikePattern = /\b([A-Z][A-Za-z0-9]{2,48}|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]{1,40}|[a-z][a-z0-9]*_[A-Za-z0-9_]{2,40})\b/g;
      for (const match of nextUsage.matchAll(symbolLikePattern)) {
        if (links.length >= limit) break;
        pushLink(match[1]);
      }
    }
  }

  return links.slice(0, limit);
}

const GENERIC_BRIDGE_FILE_STEMS = new Set([
  "index",
  "main",
  "app",
  "mod",
  "lib",
  "utils",
  "helpers",
  "types",
  "config"
]);

function posixBasename(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function isCrossTurnPair(a: TourStep, b: TourStep): boolean {
  return (
    typeof a.turnIndex === "number" &&
    typeof b.turnIndex === "number" &&
    a.turnIndex !== b.turnIndex
  );
}

function hasIdentifierMatch(haystack: string, needle: string, minLen = 3): boolean {
  const clean = needle.trim();
  if (clean.length < minLen) return false;
  let cursor = 0;
  while (cursor <= haystack.length - clean.length) {
    const idx = haystack.indexOf(clean, cursor);
    if (idx < 0) return false;
    const end = idx + clean.length;
    if (!isWordChar(haystack[idx - 1]) && !isWordChar(haystack[end])) {
      return true;
    }
    cursor = end;
  }
  return false;
}

function formatBridgeNextLabel(next: TourStep): string {
  const tool = (next.toolName ?? next.toolSummary ?? next.actionKind).trim();
  const shortTool = tool.split(/\s+/)[0] ?? next.actionKind;
  if (next.primaryFile) {
    const base = posixBasename(next.primaryFile);
    const sym = next.focusRange?.symbolName?.trim();
    return sym ? `${base} · ${sym}` : base;
  }
  const query =
    typeof next.toolArgs?.symbol === "string"
      ? next.toolArgs.symbol.trim()
      : typeof next.toolArgs?.name === "string"
        ? next.toolArgs.name.trim()
        : typeof next.toolArgs?.query === "string"
          ? next.toolArgs.query.trim()
          : "";
  if (query) {
    const clipped = query.length > 28 ? `${query.slice(0, 25)}…` : query;
    return `${shortTool} ${clipped}`;
  }
  const title = next.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim();
  return title ? (title.length > 28 ? `${title.slice(0, 25)}…` : title) : shortTool;
}

/**
 * Locates up to 3 concrete source lines in the active `read` step that directly bridge
 * into the next exploration step (skipping `glob` steps and cross-turn boundaries).
 */
export function extractStepBridgeBookmarks(
  session: TourSession | null,
  activeStep: TourStep | null,
  displayedFile: string | null,
  docLines?: readonly string[]
): StepBridgeBookmark[] {
  if (!session || !activeStep || !displayedFile) return [];
  if (activeStep.actionKind !== "read" || activeStep.primaryFile !== displayedFile) return [];
  const activeIndex = activeStep.index ?? session.activeStepIndex;
  const next = session.steps[activeIndex + 1];
  if (!next || next.actionKind === "glob" || isCrossTurnPair(activeStep, next)) return [];

  const terms: string[] = [];
  const addTerm = (value: unknown) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (term.length >= 3 && !terms.includes(term)) terms.push(term);
  };
  addTerm(next.toolArgs?.name);
  addTerm(next.toolArgs?.symbol);
  addTerm(next.toolArgs?.query);
  addTerm(next.focusRange?.symbolName);
  if (next.primaryFile && next.primaryFile !== activeStep.primaryFile) {
    const base = posixBasename(next.primaryFile);
    const stem = base.replace(/\.[^.]+$/, "");
    addTerm(next.primaryFile.replace(/\.[^.]+$/, "").replace(/\//g, "."));
    addTerm(base);
    if (!GENERIC_BRIDGE_FILE_STEMS.has(stem.toLowerCase())) addTerm(stem);
  }
  if (!terms.length) return [];

  const matchesTarget = (code: string) =>
    terms.some((term) =>
      term.includes(".") || term.includes("/")
        ? code.includes(term)
        : hasIdentifierMatch(code, term, 3)
    );
  const usage = activeStep.narrator.nextStepUsage ?? "";
  const citedLines = new Set(
    [...usage.matchAll(/\bL(\d+)\b/gi)].map((match) => Number(match[1]))
  );
  const scored: Array<{ bookmark: StepBridgeBookmark; score: number; order: number }> = [];
  const seenLines = new Set<number>();
  const nextStepIndex = next.index ?? activeIndex + 1;
  const nextLabel = formatBridgeNextLabel(next);

  const addCandidate = (line: number, source: string, order: number) => {
    const code = source.trim();
    if (!Number.isSafeInteger(line) || line < 1 || seenLines.has(line)) return;
    if (!code || !matchesTarget(code)) return;
    const isComment = /^(?:#|\/\/|\*|"""|<!--)/.test(code);
    const isImportOrDispatch =
      /\b(?:import|from|require|return|new|await)\b|\([A-Za-z0-9_*,=\s]*\)/.test(code);
    const clipped = code.length > 140 ? `${code.slice(0, 137)}...` : code;
    scored.push({
      bookmark: { line, nextStepIndex, nextLabel, snippet: clipped },
      score: (isComment ? 1 : 4) + (isImportOrDispatch ? 3 : 0) + (citedLines.has(line) ? 5 : 0),
      order
    });
    seenLines.add(line);
  };

  const previewLines = (activeStep.toolOutputPreview ?? "").split(/\r?\n/);
  previewLines.forEach((rawLine, idx) => {
    const raw = rawLine.trim();
    if (!raw || /^\/\/\s*Symbol:/i.test(raw)) return;
    const match = /^(?:L)?(\d+)\s*:\s?(.*)$/i.exec(raw);
    if (match) addCandidate(Number(match[1]), match[2], idx);
  });

  for (const match of usage.matchAll(/\bL(\d+)\s*:\s*([^\n]+)/gi)) {
    const line = Number(match[1]);
    const snippet = match[2].split(/[；。]/, 1)[0].trim();
    addCandidate(line, snippet, previewLines.length + line);
  }

  // When the open editor document is available and preview lines didn't find candidates
  // (e.g. truncated preview on a wide read), scan inside the step's focusRange (bounded to 250 lines).
  if (scored.length === 0 && docLines && docLines.length > 0 && activeStep.focusRange) {
    const start1 = Math.max(1, Math.min(docLines.length, activeStep.focusRange.startLine));
    const end1 = Math.max(
      start1,
      Math.min(docLines.length, activeStep.focusRange.endLine ?? start1, start1 + 249)
    );
    for (let line1 = start1; line1 <= end1; line1++) {
      addCandidate(line1, docLines[line1 - 1] ?? "", previewLines.length + line1);
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, 3)
    .map((item) => item.bookmark);
}

/**
 * Collects other steps in the session that focus on the same file (excluding `glob` steps
 * and the active step), used for VS Code Overview Ruler lanes and clickable CodeLens navigation.
 */
export function collectSameFileStepRanges(
  session: TourSession | null,
  displayedFile: string | null,
  activeStepIndex: number
): SameFileStepRange[] {
  if (!session || !displayedFile) return [];
  const pivotSet = new Set<number>(
    (session.dossier?.structuredPivots ?? []).map((p) => p.stepIndex)
  );
  const ranges: SameFileStepRange[] = [];

  for (const step of session.steps) {
    if (step.index === activeStepIndex) continue;
    if (step.actionKind === "glob" || step.primaryFile !== displayedFile) continue;
    if (!step.focusRange) continue;
    const startLine = Math.max(1, Math.trunc(step.focusRange.startLine));
    const endLine = Math.max(startLine, Math.trunc(step.focusRange.endLine ?? startLine));
    const title = step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() || step.toolSummary;
    ranges.push({
      stepIndex: step.index,
      startLine,
      endLine,
      title,
      isEdit:
        step.phase === "edit" ||
        step.actionKind === "edit" ||
        step.actionKind === "write" ||
        Boolean(step.editDiff?.files.length),
      isPivot: pivotSet.has(step.index) || Boolean(step.narrator.discardedHypothesis?.trim()),
      symbolName: step.focusRange.symbolName
    });
  }

  return ranges.sort((a, b) => a.startLine - b.startLine || a.stepIndex - b.stepIndex);
}

/**
 * Extracts the first line or line-range reference (and optional symbol term) from a
 * plain-language `codeExplanation` bullet so sidebar clicks jump directly to that code span.
 */
export function extractExplanationLineRef(text: string): ExplanationLineRef | undefined {
  const lineMatch =
    /\bL(\d+)(?:\s*[-–~]\s*L?(\d+))?\b|第\s*(\d+)(?:\s*[-–~]\s*(\d+))?\s*行/i.exec(text);
  if (!lineMatch) return undefined;
  const startRaw = lineMatch[1] ?? lineMatch[3];
  const endRaw = lineMatch[2] ?? lineMatch[4];
  const line = Number(startRaw);
  if (!Number.isSafeInteger(line) || line < 1) return undefined;
  const parsedEnd = endRaw ? Number(endRaw) : undefined;
  const endLine =
    parsedEnd && Number.isSafeInteger(parsedEnd) && parsedEnd >= line ? parsedEnd : undefined;

  let term: string | undefined;
  const backtick = /`([A-Za-z_$][\w$]{1,48})`/.exec(text);
  if (backtick) {
    term = backtick[1];
  } else {
    const parenSym = /[（(]\s*([A-Za-z_$][\w$]{1,48})(?:\s|\)|）|:|：|\()/.exec(text);
    if (parenSym && !IGNORE_TERMS.has(parenSym[1]) && !/^L\d+$/i.test(parenSym[1])) {
      term = parenSym[1];
    }
  }
  return { line, ...(endLine ? { endLine } : {}), ...(term ? { term } : {}) };
}

export interface TourCodeLensSpec {
  line1: number;
  title: string;
  tooltip?: string;
  command: "thoughtTour.openWorkbench" | "thoughtTour.selectStep" | "thoughtTour.openStepDiff";
  arguments?: unknown[];
}

function shortLensLabel(text: string, maxLen = 30): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Pure planner for ThoughtTour VS Code CodeLenses on a given workspace file:
 * - Active step anchor (+ native Diff shortcut when the step carries diff hunks)
 * - Clickable `→ #M` bridge bookmarks jumping directly to the next step
 * - Clickable `#K` anchors for other steps visiting the same file (non-`glob`)
 */
export function buildCodeLensSpecs(
  session: TourSession | null,
  relPath: string | null,
  docLines?: readonly string[]
): TourCodeLensSpec[] {
  if (!session || !relPath) return [];
  const specs: TourCodeLensSpec[] = [];
  const activeIndex = session.steps.length > 0
    ? Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1))
    : -1;
  const activeStep = activeIndex >= 0 ? (session.steps[activeIndex] ?? null) : null;
  const activeStartLine =
    activeStep && activeStep.primaryFile === relPath && activeStep.actionKind !== "glob"
      ? Math.max(1, activeStep.focusRange?.startLine ?? 1)
      : undefined;

  if (activeStep && activeStartLine !== undefined) {
    const cleanTitle =
      activeStep.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() || activeStep.toolSummary;
    const rangeTag =
      activeStep.focusRange &&
      activeStep.focusRange.endLine &&
      activeStep.focusRange.endLine !== activeStep.focusRange.startLine
        ? ` L${activeStep.focusRange.startLine}-${activeStep.focusRange.endLine}`
        : activeStep.focusRange
          ? ` L${activeStep.focusRange.startLine}`
          : "";
    specs.push({
      line1: activeStartLine,
      title: `ThoughtTour #${activeStep.index + 1}${rangeTag} · ${shortLensLabel(cleanTitle)}`,
      tooltip: activeStep.narrator.why || cleanTitle,
      command: "thoughtTour.openWorkbench"
    });

    if (stepHasNativeDiff(activeStep, relPath)) {
      const additions = activeStep.editDiff?.totalAdditions;
      const deletions = activeStep.editDiff?.totalDeletions;
      const stats =
        typeof additions === "number" && typeof deletions === "number"
          ? ` (+${additions}/-${deletions})`
          : "";
      specs.push({
        line1: activeStartLine,
        title: `$(diff) 查看本步原生 Diff${stats}`,
        tooltip: `使用 VS Code 原生对比视图查看 #${activeStep.index + 1} 对 ${relPath} 的改动`,
        command: "thoughtTour.openStepDiff",
        arguments: [activeStep.index, relPath]
      });
    }

    const bookmarks = extractStepBridgeBookmarks(session, activeStep, relPath, docLines);
    for (const bm of bookmarks) {
      specs.push({
        line1: bm.line,
        title: `→ #${bm.nextStepIndex + 1} ${shortLensLabel(bm.nextLabel, 28)}`,
        tooltip: `点击跳转到第 #${bm.nextStepIndex + 1} 步（关联代码：${bm.snippet}）`,
        command: "thoughtTour.selectStep",
        arguments: [bm.nextStepIndex]
      });
    }
  }

  const otherSteps = collectSameFileStepRanges(session, relPath, activeIndex);
  const usedOtherLines = new Set<number>();
  if (activeStartLine !== undefined) usedOtherLines.add(activeStartLine);
  let emittedOther = 0;

  for (const other of otherSteps) {
    if (emittedOther >= 12) break;
    if (usedOtherLines.has(other.startLine)) continue;
    usedOtherLines.add(other.startLine);
    emittedOther += 1;

    const tags: string[] = [];
    if (other.isEdit) tags.push("改");
    if (other.isPivot) tags.push("转折");
    const badge = tags.length ? ` [${tags.join("/")}]` : "";
    specs.push({
      line1: other.startLine,
      title: `ThoughtTour #${other.stepIndex + 1}${badge} · ${shortLensLabel(other.title, 26)}`,
      tooltip: `点击切换到第 #${other.stepIndex + 1} 步（L${other.startLine}-${other.endLine}）`,
      command: "thoughtTour.selectStep",
      arguments: [other.stepIndex]
    });
  }

  const REVIEW_LABELS: Record<string, string> = {
    bug: "缺陷",
    risk: "风险",
    suggestion: "建议",
    question: "疑问"
  };
  let emittedReviews = 0;
  for (const rev of session.reviewAnnotations ?? []) {
    if (emittedReviews >= 20) break;
    if (rev.resolved || rev.file !== relPath) continue;
    emittedReviews += 1;
    const label = REVIEW_LABELS[rev.kind] ?? rev.kind;
    const rangeTag = rev.endLine > rev.startLine ? `L${rev.startLine}-${rev.endLine}` : `L${rev.startLine}`;
    specs.push({
      line1: Math.max(1, rev.startLine),
      title: `$(comment-discussion) Review [${label}] · ${shortLensLabel(rev.comment, 34)}`,
      tooltip: `[${label}] ${rangeTag}: ${rev.comment}\n点击打开 ThoughtTour 工作台查看与派发修复`,
      command: "thoughtTour.openWorkbench"
    });
  }

  return specs;
}
