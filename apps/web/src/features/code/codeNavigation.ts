import {
  isNoisePath,
  type CodeGraph,
  type ReviewAnnotation,
  type SymbolKind,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { isIdentChar } from "../../lib/textHelpers.js";
import { REVIEW_KIND_LABELS } from "../../lib/reviewPrompt.js";

export type OverviewMarkerKind =
  | "other-step"
  | "active-focus"
  | "bridge"
  | "review"
  | "hit"
  | "find"
  | "selection";

export interface OverviewRulerMarker {
  id: string;
  kind: OverviewMarkerKind;
  startLine: number;
  endLine: number;
  topPct: number;
  heightPct: number;
  stepIndex?: number;
  label: string;
}

export interface BuildOverviewRulerInput {
  totalLines: number;
  displayedFile: string | null;
  session: TourSession | null;
  activeStep: TourStep | null;
  activeFocusRange?: { startLine: number; endLine: number };
  bridgeLines?: readonly number[];
  hitLines?: readonly number[];
  findMatchLines?: readonly number[];
  selectionMatchLines?: readonly number[];
  reviewAnnotations?: readonly ReviewAnnotation[];
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function coalesceLineTicks(
  lines: readonly number[] | undefined,
  totalLines: number,
  minStepLines: number
): number[] {
  if (!lines?.length || totalLines <= 0) return [];
  const sorted = [...new Set(lines)]
    .filter((ln) => ln >= 1 && ln <= totalLines)
    .sort((a, b) => a - b);
  const out: number[] = [];
  let last = -Infinity;
  for (const ln of sorted) {
    if (ln - last >= minStepLines) {
      out.push(ln);
      last = ln;
    }
  }
  return out;
}

export function buildOverviewRulerMarkers(input: BuildOverviewRulerInput): OverviewRulerMarker[] {
  const { totalLines, displayedFile, session, activeStep, activeFocusRange } = input;
  if (totalLines <= 0) return [];

  const markers: OverviewRulerMarker[] = [];
  const toTop = (line: number) => clampPct(((Math.max(1, line) - 1) / totalLines) * 100);
  const toHeight = (start: number, end: number) => {
    const span = Math.max(1, Math.min(totalLines, end) - Math.max(1, start) + 1);
    return clampPct((span / totalLines) * 100);
  };

  // 1. Other steps' focus ranges on the same file (underneath active focus)
  if (displayedFile && session?.steps.length) {
    for (let idx = 0; idx < session.steps.length; idx++) {
      const step = session.steps[idx];
      if (!step || step.id === activeStep?.id) continue;
      if (step.primaryFile !== displayedFile || !step.focusRange) continue;
      const start = Math.max(1, Math.min(totalLines, step.focusRange.startLine));
      const end = Math.max(start, Math.min(totalLines, step.focusRange.endLine));
      const rangeText = end > start ? `L${start}–${end}` : `L${start}`;
      markers.push({
        id: `other-${step.id}-${start}-${end}`,
        kind: "other-step",
        startLine: start,
        endLine: end,
        topPct: toTop(start),
        heightPct: toHeight(start, end),
        stepIndex: idx,
        label: `#${idx + 1} ${step.narrator.title || step.toolName} (${rangeText})`
      });
    }
  }

  // 2. Active step focus range
  if (activeFocusRange) {
    const start = Math.max(1, Math.min(totalLines, activeFocusRange.startLine));
    const end = Math.max(start, Math.min(totalLines, activeFocusRange.endLine));
    const rangeText = end > start ? `L${start}–${end}` : `L${start}`;
    markers.push({
      id: `active-${start}-${end}`,
      kind: "active-focus",
      startLine: start,
      endLine: end,
      topPct: toTop(start),
      heightPct: toHeight(start, end),
      label: `当前聚焦 ${rangeText}`
    });
  }

  const minTickSpacing = Math.max(1, Math.floor(totalLines * 0.006));

  // 3. Bridge bookmarks
  for (const ln of coalesceLineTicks(input.bridgeLines, totalLines, 1)) {
    markers.push({
      id: `bridge-${ln}`,
      kind: "bridge",
      startLine: ln,
      endLine: ln,
      topPct: toTop(ln),
      heightPct: toHeight(ln, ln),
      label: `关键接线 L${ln}`
    });
  }

  // 4. Step search hits
  for (const ln of coalesceLineTicks(input.hitLines, totalLines, minTickSpacing)) {
    markers.push({
      id: `hit-${ln}`,
      kind: "hit",
      startLine: ln,
      endLine: ln,
      topPct: toTop(ln),
      heightPct: toHeight(ln, ln),
      label: `检索命中 L${ln}`
    });
  }

  // 5. Ctrl+F find matches
  for (const ln of coalesceLineTicks(input.findMatchLines, totalLines, minTickSpacing)) {
    markers.push({
      id: `find-${ln}`,
      kind: "find",
      startLine: ln,
      endLine: ln,
      topPct: toTop(ln),
      heightPct: toHeight(ln, ln),
      label: `查找命中 L${ln}`
    });
  }

  // 6. Selected variable occurrences
  for (const ln of coalesceLineTicks(input.selectionMatchLines, totalLines, minTickSpacing)) {
    markers.push({
      id: `sel-${ln}`,
      kind: "selection",
      startLine: ln,
      endLine: ln,
      topPct: toTop(ln),
      heightPct: toHeight(ln, ln),
      label: `相同变量 L${ln}`
    });
  }

  // 7. Unresolved inline Review Annotations on this file
  if (displayedFile && input.reviewAnnotations?.length) {
    for (const item of input.reviewAnnotations) {
      if (item.resolved || item.file !== displayedFile) continue;
      const start = Math.max(1, Math.min(totalLines, item.startLine));
      const end = Math.max(start, Math.min(totalLines, item.endLine));
      const rangeText = end > start ? `L${start}–${end}` : `L${start}`;
      const preview = item.comment.replace(/\s+/g, " ").trim().slice(0, 48);
      markers.push({
        id: `review-${item.id}`,
        kind: "review",
        startLine: start,
        endLine: end,
        topPct: toTop(start),
        heightPct: toHeight(start, end),
        label: `[${REVIEW_KIND_LABELS[item.kind]}] ${rangeText}${preview ? ` · ${preview}` : ""}`
      });
    }
  }

  return markers;
}

const IGNORED_KEYWORDS = new Set([
  "if", "else", "elif", "for", "while", "do", "switch", "case", "break", "continue",
  "return", "yield", "throw", "try", "catch", "except", "finally", "raise", "with", "as",
  "import", "from", "export", "default", "const", "let", "var", "function", "def", "class",
  "interface", "type", "enum", "struct", "trait", "impl", "fn", "pub", "mut", "async", "await",
  "new", "delete", "typeof", "instanceof", "void", "in", "of", "is", "not", "and", "or",
  "pass", "lambda", "global", "nonlocal", "assert", "del",
  "true", "false", "True", "False", "null", "None", "undefined", "NaN",
  "this", "self", "cls", "super", "arguments",
  "string", "number", "boolean", "object", "any", "unknown", "never", "int", "float", "str", "bool", "dict", "list", "set", "tuple"
]);

export function extractIdentifierAtOffset(
  lineText: string,
  offset: number
): { term: string; start: number; end: number } | null {
  if (!lineText || offset < 0 || offset > lineText.length) return null;
  let idx = offset;
  if (idx === lineText.length || !isIdentChar(lineText[idx])) {
    if (idx > 0 && isIdentChar(lineText[idx - 1])) {
      idx -= 1;
    } else {
      return null;
    }
  }
  let start = idx;
  while (start > 0 && isIdentChar(lineText[start - 1])) start -= 1;
  let end = idx + 1;
  while (end < lineText.length && isIdentChar(lineText[end])) end += 1;
  const term = lineText.slice(start, end);
  if (term.length < 2 || term.length > 96) return null;
  if (/^\d/.test(term)) return null;
  if (IGNORED_KEYWORDS.has(term)) return null;
  return { term, start, end };
}

export type DefinitionRelation = "imported" | "same-file" | "session" | "workspace" | "noise";

export interface SymbolDefinitionCandidate {
  symbolName: string;
  kind: SymbolKind;
  file: string;
  line: number;
  endLine: number;
  signature?: string;
  relation: DefinitionRelation;
  visitedSteps: number[];
}

const RELATION_RANK: Record<DefinitionRelation, number> = {
  imported: 0,
  "same-file": 1,
  session: 2,
  workspace: 3,
  noise: 4
};

export function resolveSymbolDefinitions(input: {
  graph: CodeGraph | null;
  session: TourSession | null;
  currentFile: string | null;
  symbolName: string;
  currentLine?: number;
  limit?: number;
}): SymbolDefinitionCandidate[] {
  const { graph, session, currentFile, currentLine } = input;
  const limit = input.limit ?? 12;
  const term = input.symbolName.trim();
  if (!graph || term.length < 2 || IGNORED_KEYWORDS.has(term)) return [];

  const directDeps = new Set<string>();
  if (currentFile) {
    for (const edge of graph.edges) {
      if (edge.source === currentFile) directDeps.add(edge.target);
    }
    for (const symEdge of graph.symbolEdges ?? []) {
      if (symEdge.sourceFile === currentFile && symEdge.targetSymbol === term) {
        directDeps.add(symEdge.targetFile);
      }
    }
  }

  const visitedStepsByFile = new Map<string, number[]>();
  if (session?.steps.length) {
    session.steps.forEach((step, idx) => {
      const files = new Set<string>();
      if (step.primaryFile) files.add(step.primaryFile);
      for (const f of step.targetFiles) files.add(f);
      for (const f of files) {
        let list = visitedStepsByFile.get(f);
        if (!list) {
          list = [];
          visitedStepsByFile.set(f, list);
        }
        list.push(idx);
      }
    });
  }

  const candidates: SymbolDefinitionCandidate[] = [];
  for (const node of graph.nodes) {
    for (const sym of node.symbols) {
      if (sym.name !== term) continue;
      // Skip jumping to the exact definition line the cursor is already on
      if (currentFile && node.id === currentFile && currentLine === sym.startLine) continue;

      const visitedSteps = visitedStepsByFile.get(node.id) ?? [];
      let relation: DefinitionRelation;
      if (directDeps.has(node.id)) {
        relation = "imported";
      } else if (currentFile && node.id === currentFile) {
        relation = "same-file";
      } else if (isNoisePath(node.id)) {
        relation = "noise";
      } else if (visitedSteps.length > 0) {
        relation = "session";
      } else {
        relation = "workspace";
      }

      candidates.push({
        symbolName: sym.name,
        kind: sym.kind,
        file: node.id,
        line: sym.startLine,
        endLine: sym.endLine,
        signature: sym.signature,
        relation,
        visitedSteps
      });
    }
  }

  candidates.sort((a, b) => {
    const relDiff = RELATION_RANK[a.relation] - RELATION_RANK[b.relation];
    if (relDiff !== 0) return relDiff;
    const visDiff = b.visitedSteps.length - a.visitedSteps.length;
    if (visDiff !== 0) return visDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    return a.line - b.line;
  });

  return candidates.slice(0, limit);
}

/** Decide if Ctrl/Cmd+Click should jump directly to candidates[0] instead of opening a disambiguation popover. */
export function shouldAutoJumpDefinition(candidates: readonly SymbolDefinitionCandidate[]): boolean {
  if (candidates.length === 0) return false;
  if (candidates.length === 1) return true;
  const [first, second] = candidates;
  // Auto-jump if there's a unique top-tier imported/same-file match and the runner-up is lower tier
  if (
    (first.relation === "imported" || first.relation === "same-file") &&
    RELATION_RANK[first.relation] < RELATION_RANK[second.relation]
  ) {
    return true;
  }
  // Auto-jump if only one non-noise match exists
  if (first.relation !== "noise" && second.relation === "noise") {
    return true;
  }
  return false;
}
