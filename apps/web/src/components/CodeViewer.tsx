import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent
} from "react";
import {
  Braces,
  ChevronDown,
  ChevronUp,
  CornerUpLeft,
  ExternalLink,
  FileCode2,
  Flag,
  GitBranch,
  Lightbulb,
  Navigation,
  Paperclip,
  Search,
  Sparkles,
  X
} from "lucide-react";
import { extractStepEditDiff } from "@thought-tour/shared";
import type {
  CodeGraph,
  FileContentResponse,
  ReviewAnnotation,
  ReviewAnnotationKind,
  SymbolKind,
  TourSession,
  TourStep,
  WorkspaceFileEntry
} from "@thought-tour/shared";
import type { ExplorationNodeKind } from "../lib/explorationGraph.js";
import {
  buildSelectionOccurrenceQuery,
  computeFocusSweepWindow,
  extractCodeBridgeBookmarks,
  findAllMatchesInLines,
  findAllSelectionOccurrencesInLines,
  findHighlightIntervals,
  findSelectionOccurrenceIntervals,
  getStepFileSearchContext,
  highlightSyntaxTokens,
  resolveCodeFindKeyAction,
  type CodeHoverTarget,
  type HighlightInterval,
  type SelectionOccurrenceQuery
} from "../lib/stepPresentation.js";
import { CodeOverviewRuler } from "../features/code/CodeOverviewRuler.js";
import { CallHierarchyPanel } from "../features/code/CallHierarchyPanel.js";
import {
  buildOverviewRulerMarkers,
  extractIdentifierAtOffset,
  resolveSymbolDefinitions,
  shouldAutoJumpDefinition,
  type SymbolDefinitionCandidate
} from "../features/code/codeNavigation.js";
import { REVIEW_KIND_LABELS } from "../lib/reviewPrompt.js";
import { tokenizeDocumentCached } from "../lib/syntaxHighlight.js";
import { findMatchesInDiff, type DiffLayout } from "../lib/diffPresentation.js";
import {
  ChangeKindTag,
  DiffCounts,
  DiffLayoutToggle,
  UnifiedDiff,
  type DiffSelectionBoxRect
} from "./UnifiedDiff.js";

export type FileDiscoveryState = ExplorationNodeKind | "active";

interface CodeViewerProps {
  graph: CodeGraph | null;
  workspaceFiles: WorkspaceFileEntry[];
  discoveredRoles?: Map<string, FileDiscoveryState>;
  session: TourSession | null;
  activeStep: TourStep | null;
  fileContent: FileContentResponse | null;
  loadingFile: boolean;
  displayedFile: string | null;
  inspectedLine: number | null;
  hoverTarget?: CodeHoverTarget | null;
  pinnedTarget?: CodeHoverTarget | null;
  hasToolResult?: boolean;
  toolResultOpen?: boolean;
  onToggleToolResult?: () => void;
  onSelectFile: (path: string, line?: number) => void;
  onResetToStepFile: () => void;
  onSelectStep: (index: number) => void;
  onAskSelection?: (payload: {
    relPath: string;
    startLine: number;
    endLine: number;
    selectedText: string;
  }) => void;
  onSendToNarrator?: (payload: {
    relPath: string;
    startLine?: number;
    endLine?: number;
    text?: string;
  }) => void;
  reviewAnnotations?: ReviewAnnotation[];
  onAddReviewAnnotation?: (payload: {
    file: string;
    startLine: number;
    endLine: number;
    kind: ReviewAnnotationKind;
    comment: string;
    codeSnippet?: string;
    stepIndex?: number;
  }) => Promise<unknown> | void;
  onOpenReviewQueue?: () => void;
}

const LINE_HEIGHT = 23;
const CODE_TOP_PAD = 14;
const VIRTUAL_THRESHOLD = 400;
const VIRTUAL_OVERSCAN = 30;

const SYMBOL_KIND_SHORT: Record<SymbolKind, string> = {
  function: "fn",
  class: "cls",
  interface: "if",
  type: "type",
  const: "val",
  method: "m"
};

function findLineNumber(node: Node | null): number | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.line) {
      const parsed = Number(current.dataset.line);
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
    current = current.parentNode;
  }
  return null;
}

function getTextOffsetInElement(
  container: HTMLElement,
  targetNode: Node,
  targetOffset: number
): number | null {
  if (!container.contains(targetNode)) return null;
  const range = document.createRange();
  try {
    range.setStart(container, 0);
    range.setEnd(targetNode, targetOffset);
    return range.toString().length;
  } catch {
    return null;
  }
}

function resolveDiffSelection(pane: HTMLElement, range: Range) {
  const selected: Array<{ number: number; text: string }> = [];
  const seen = new Set<string>();
  for (const code of pane.querySelectorAll<HTMLElement>("[data-diff-line] > .code-diff-text")) {
    if (!range.intersectsNode(code)) continue;
    const data = code.parentElement?.dataset;
    if (!data) continue;
    const number = Number(data.diffSide === "old" || data.diffSign === "-"
      ? data.diffOldLine
      : data.diffNewLine);
    if (!Number.isSafeInteger(number) || number < 1) continue;

    const text = code.textContent ?? "";
    const start = getTextOffsetInElement(code, range.startContainer, range.startOffset) ?? 0;
    const end = getTextOffsetInElement(code, range.endContainer, range.endOffset) ?? text.length;
    if (text && start >= end) continue;
    const excerpt = text.slice(start, end);
    const key = `${data.diffLine}:${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push({ number, text: `${data.diffSign ?? " "}${excerpt}` });
  }
  if (!selected.length) return null;
  const numbers = selected.map((line) => line.number);
  return {
    startLine: Math.min(...numbers),
    endLine: Math.max(...numbers),
    selectedText: selected.map((line) => line.text).join("\n")
  };
}

interface ActiveSelectionOccurrence extends SelectionOccurrenceQuery {
  sourceDiffKey?: string;
}

function isSameSelectionOccurrence(
  a: ActiveSelectionOccurrence | null,
  b: ActiveSelectionOccurrence | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.term === b.term &&
    a.wholeWord === b.wholeWord &&
    a.sourceLine === b.sourceLine &&
    a.sourceStart === b.sourceStart &&
    a.sourceEnd === b.sourceEnd &&
    a.sourceDiffKey === b.sourceDiffKey
  );
}

function resolveEndpointLine(
  pane: HTMLElement,
  node: Node,
  offset: number,
  isEnd: boolean
): number | null {
  const direct = findLineNumber(node);
  if (direct) return direct;
  if (node === pane && pane.childNodes.length > 0) {
    const idx = isEnd ? Math.max(0, offset - 1) : Math.min(pane.childNodes.length - 1, offset);
    return findLineNumber(pane.childNodes[idx] ?? null);
  }
  return null;
}

function resolveOffsetInSource(
  containerEl: HTMLElement,
  sourceEl: HTMLElement,
  node: Node,
  offset: number
): number {
  const textLen = (sourceEl.textContent ?? "").length;
  if (sourceEl.contains(node)) {
    return getTextOffsetInElement(sourceEl, node, offset) ?? 0;
  }
  if (node === containerEl) {
    const srcIndex = Array.prototype.indexOf.call(containerEl.childNodes, sourceEl);
    return offset <= srcIndex ? 0 : textLen;
  }
  const rel = sourceEl.compareDocumentPosition(node);
  if (rel & Node.DOCUMENT_POSITION_PRECEDING) return 0;
  if (rel & Node.DOCUMENT_POSITION_FOLLOWING) return textLen;
  return 0;
}

function resolveSourceSelection(pane: HTMLElement, range: Range): {
  lineA: number | null;
  lineB: number | null;
  occurrence: ActiveSelectionOccurrence | null;
  sourceEl: HTMLElement | null;
  selectedText?: string;
} {
  const lineA = resolveEndpointLine(pane, range.startContainer, range.startOffset, false);
  const lineB = resolveEndpointLine(pane, range.endContainer, range.endOffset, true);
  if (!lineA || !lineB) {
    return { lineA, lineB, occurrence: null, sourceEl: null };
  }
  const startLine = Math.min(lineA, lineB);
  const endLine = Math.max(lineA, lineB);

  const buildSingleLine = (
    ln: number,
    endAtLineEnd: boolean
  ): {
    lineA: number;
    lineB: number;
    occurrence: ActiveSelectionOccurrence | null;
    sourceEl: HTMLElement | null;
    selectedText?: string;
  } => {
    const lineEl = pane.querySelector<HTMLElement>(`[data-line="${ln}"]`);
    const sourceEl = lineEl?.querySelector<HTMLElement>(".code-src") ?? null;
    if (!lineEl || !sourceEl) {
      return { lineA: ln, lineB: ln, occurrence: null, sourceEl: null };
    }
    const lineText = sourceEl.textContent ?? "";
    const start = resolveOffsetInSource(lineEl, sourceEl, range.startContainer, range.startOffset);
    const end = endAtLineEnd
      ? lineText.length
      : resolveOffsetInSource(lineEl, sourceEl, range.endContainer, range.endOffset);
    if (end <= start) {
      return { lineA: ln, lineB: ln, occurrence: null, sourceEl };
    }
    const slice = lineText.slice(start, end);
    const occurrence = buildSelectionOccurrenceQuery(slice, lineText, ln, start, end);
    return {
      lineA: ln,
      lineB: ln,
      occurrence,
      sourceEl,
      selectedText: slice.trim()
    };
  };

  if (startLine === endLine) {
    return buildSingleLine(startLine, false);
  }

  // Handle dragging past the end of lineA so Chromium lands on offset 0 (or gutter) of lineA + 1.
  if (endLine === startLine + 1) {
    const nextLineEl = pane.querySelector<HTMLElement>(`[data-line="${endLine}"]`);
    const nextSourceEl = nextLineEl?.querySelector<HTMLElement>(".code-src") ?? null;
    if (
      nextLineEl &&
      nextSourceEl &&
      resolveOffsetInSource(nextLineEl, nextSourceEl, range.endContainer, range.endOffset) === 0
    ) {
      return buildSingleLine(startLine, true);
    }
  }

  return { lineA: startLine, lineB: endLine, occurrence: null, sourceEl: null };
}

function findDiffCell(node: Node | null): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.diffLine) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

function resolveDiffSelectionOccurrence(
  pane: HTMLElement,
  range: Range
): ActiveSelectionOccurrence | null {
  const cellA = findDiffCell(range.startContainer);
  const cellB = findDiffCell(range.endContainer);
  if (!cellA || !pane.contains(cellA)) return null;

  const codeA = cellA.querySelector<HTMLElement>(".code-diff-text");
  if (!codeA) return null;
  const lineText = codeA.textContent ?? "";
  let endAtLineEnd = false;
  if (cellB !== cellA) {
    if (!cellB || !pane.contains(cellB)) return null;
    const codeB = cellB.querySelector<HTMLElement>(".code-diff-text");
    if (!codeB) return null;
    if (resolveOffsetInSource(cellB, codeB, range.endContainer, range.endOffset) !== 0) {
      return null;
    }
    endAtLineEnd = true;
  }

  const start = resolveOffsetInSource(cellA, codeA, range.startContainer, range.startOffset);
  const end = endAtLineEnd
    ? lineText.length
    : resolveOffsetInSource(cellA, codeA, range.endContainer, range.endOffset);
  if (end <= start) return null;

  const diffLineNum = Number(cellA.dataset.diffLine);
  if (!Number.isSafeInteger(diffLineNum)) return null;
  const slice = lineText.slice(start, end);
  const base = buildSelectionOccurrenceQuery(slice, lineText, diffLineNum, start, end);
  if (!base) return null;
  return {
    ...base,
    sourceDiffKey: `${cellA.dataset.diffLine}:${cellA.dataset.diffSide ?? "unified"}`
  };
}

interface SelectionBoxRect extends DiffSelectionBoxRect {}

interface FindBoxRect extends SelectionBoxRect {
  active: boolean;
}

function measureTextIntervals(
  srcEl: HTMLElement,
  lineEl: HTMLElement,
  intervals: readonly HighlightInterval[],
  includeVertical = false
): SelectionBoxRect[] {
  if (!intervals.length) return [];
  const walker = document.createTreeWalker(srcEl, NodeFilter.SHOW_TEXT);
  const textNodes: Array<{ node: Text; start: number; end: number }> = [];
  let offset = 0;
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    const len = node.data.length;
    if (len > 0) {
      textNodes.push({ node, start: offset, end: offset + len });
      offset += len;
    }
    current = walker.nextNode();
  }
  if (!textNodes.length) return [];

  const lineRect = lineEl.getBoundingClientRect();
  const originLeft = lineRect.left + lineEl.clientLeft;
  const originTop = lineRect.top + lineEl.clientTop;
  const boxes: SelectionBoxRect[] = [];
  const range = document.createRange();

  let nodeIdx = 0;
  for (const span of intervals) {
    while (nodeIdx < textNodes.length && textNodes[nodeIdx].end <= span.start) {
      nodeIdx++;
    }
    if (nodeIdx >= textNodes.length) break;
    const startEntry = textNodes[nodeIdx];
    if (startEntry.start > span.start) continue;
    let endIdx = nodeIdx;
    while (endIdx < textNodes.length && textNodes[endIdx].end < span.end) {
      endIdx++;
    }
    if (endIdx >= textNodes.length) break;
    const endEntry = textNodes[endIdx];
    const startOff = Math.max(0, span.start - startEntry.start);
    const endOff = Math.min(endEntry.node.data.length, span.end - endEntry.start);
    if (endOff < 0) continue;
    try {
      range.setStart(startEntry.node, startOff);
      range.setEnd(endEntry.node, endOff);
      // Merge rects on the same visual row so multi-token spans (e.g. `self.cfg`) render as one clean box.
      const rows: Array<{
        minLeft: number;
        maxRight: number;
        minTop: number;
        maxBottom: number;
      }> = [];
      for (const rect of range.getClientRects()) {
        if (rect.width <= 0) continue;
        const existing = rows.find((row) => Math.abs(rect.top - row.minTop) <= 3);
        if (existing) {
          existing.minLeft = Math.min(existing.minLeft, rect.left);
          existing.maxRight = Math.max(existing.maxRight, rect.right);
          existing.minTop = Math.min(existing.minTop, rect.top);
          existing.maxBottom = Math.max(existing.maxBottom, rect.bottom);
        } else {
          rows.push({
            minLeft: rect.left,
            maxRight: rect.right,
            minTop: rect.top,
            maxBottom: rect.bottom
          });
        }
      }
      for (const row of rows) {
        boxes.push({
          left: Math.max(0, row.minLeft - originLeft - 1.5),
          width: row.maxRight - row.minLeft + 3,
          ...(includeVertical
            ? {
                top: Math.max(0, row.minTop - originTop - 1),
                height: Math.max(16, row.maxBottom - row.minTop + 2)
              }
            : {})
        });
      }
    } catch {
      // Ignore detached or out-of-range edge cases
    }
  }
  return boxes;
}

const ROLE_LABELS: Record<FileDiscoveryState, string> = {
  active: "当前焦点",
  visited: "已访问",
  edited: "已编辑/待改",
  candidate: "搜索线索",
  dependency: "关联依赖",
  blast: "影响范围"
};

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export const CodeViewer = memo(function CodeViewer({
  graph,
  workspaceFiles,
  discoveredRoles,
  session,
  activeStep,
  fileContent,
  loadingFile,
  displayedFile,
  inspectedLine,
  hoverTarget = null,
  pinnedTarget = null,
  hasToolResult,
  toolResultOpen,
  onToggleToolResult,
  onSelectFile,
  onResetToStepFile,
  onSelectStep,
  onAskSelection,
  onSendToNarrator,
  reviewAnnotations = [],
  onAddReviewAnnotation,
  onOpenReviewQueue
}: CodeViewerProps) {
  const [focusMode, setFocusMode] = useState(true);
  const [focusSweep, setFocusSweep] = useState<{
    id: number;
    startLine: number;
    endLine: number;
    variant: "wide" | "narrow" | "hit";
  } | null>(null);
  const focusSweepSeqRef = useRef(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [symbolOpen, setSymbolOpen] = useState(false);
  const [symbolQuery, setSymbolQuery] = useState("");
  const [scrollState, setScrollState] = useState({ scrollTop: 0, height: 600 });
  const [selectionPrompt, setSelectionPrompt] = useState<{
    startLine: number;
    endLine: number;
    selectedText: string;
    top: number;
    left: number;
  } | null>(null);
  const [selectionOccurrence, setSelectionOccurrence] = useState<ActiveSelectionOccurrence | null>(
    null
  );
  const [selectionNativeActive, setSelectionNativeActive] = useState(false);
  const [activeOccIndex, setActiveOccIndex] = useState(-1);
  const [selectionBoxesByLine, setSelectionBoxesByLine] = useState<
    Map<number, SelectionBoxRect[]>
  >(() => new Map());
  const [diffSelectionBoxesByCell, setDiffSelectionBoxesByCell] = useState<
    Map<string, SelectionBoxRect[]>
  >(() => new Map());
  const [layoutMeasureTick, setLayoutMeasureTick] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findWholeWord, setFindWholeWord] = useState(false);
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findJumpNonce, setFindJumpNonce] = useState(0);
  const [diffLayout, setDiffLayout] = useState<DiffLayout>("unified");
  const [viewModeOverride, setViewModeOverride] = useState<{
    step: string;
    mode: "source" | "diff";
  } | null>(null);
  const [findBoxesByLine, setFindBoxesByLine] = useState<Map<number, FindBoxRect[]>>(
    () => new Map()
  );
  const [defModActive, setDefModActive] = useState(false);
  const [definitionPicker, setDefinitionPicker] = useState<{
    symbolName: string;
    candidates: SymbolDefinitionCandidate[];
    top: number;
    left: number;
  } | null>(null);
  const [callHierarchyTarget, setCallHierarchyTarget] = useState<{
    file: string;
    symbol: string;
  } | null>(null);
  const [reviewDraft, setReviewDraft] = useState<{
    file: string;
    startLine: number;
    endLine: number;
    codeSnippet: string;
    kind: ReviewAnnotationKind;
    comment: string;
    top: number;
    left: number;
  } | null>(null);
  const [savingReview, setSavingReview] = useState(false);
  const viewerRef = useRef<HTMLElement>(null);
  const findBarRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const selectionNavRef = useRef<{ active: boolean; step: (delta: number) => void }>({
    active: false,
    step: () => {}
  });
  const picker = useRef<HTMLDivElement>(null);
  const symbolPicker = useRef<HTMLDivElement>(null);
  const symbolTrigger = useRef<HTMLButtonElement>(null);
  const fileTrigger = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const diffReader = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const lastScrolledFile = useRef<FileContentResponse | null>(null);
  const selectionOccurrenceRef = useRef<ActiveSelectionOccurrence | null>(null);
  const isPointerSelectingRef = useRef(false);
  const explicitClearPendingRef = useRef(false);
  const pinnedOccurrenceByStepRef = useRef(false);
  const occurrenceScrollPendingRef = useRef(false);
  const visibleRangeRef = useRef({ start: 0, end: 0, isVirtualized: false });
  selectionOccurrenceRef.current = selectionOccurrence;

  const stepEditDiff = useMemo(() => activeStep ? extractStepEditDiff(activeStep) : null, [activeStep]);
  const isEditStep = activeStep?.actionKind === "edit" || activeStep?.actionKind === "write";
  const diffModeLabel = isEditStep ? "本步改动" : "Git Diff";
  const stepKey = JSON.stringify([session?.id, activeStep?.id]);
  const activeFileDiff = displayedFile
    ? stepEditDiff?.files.find((file) => file.filePath === displayedFile || file.oldFilePath === displayedFile)
    : undefined;
  const hasActiveFileDiff = Boolean(activeFileDiff);
  const showDiff = hasActiveFileDiff &&
    (viewModeOverride?.step !== stepKey || viewModeOverride.mode === "diff");

  useEffect(() => {
    setViewModeOverride((current) => current?.step === stepKey ? current : null);
  }, [stepKey]);

  useEffect(() => {
    if (hasActiveFileDiff && pinnedTarget?.preferDiff && pinnedTarget.file === displayedFile) {
      setViewModeOverride({ step: stepKey, mode: "diff" });
    }
  }, [displayedFile, hasActiveFileDiff, pinnedTarget, stepKey]);

  const showCurrentSource = useCallback(() => {
    setViewModeOverride({ step: stepKey, mode: "source" });
  }, [stepKey]);

  const isViewingStepPrimary = !!displayedFile && displayedFile === activeStep?.primaryFile;
  const isInspectingOtherFile = !!activeStep?.primaryFile && !isViewingStepPrimary;
  const targetRange = inspectedLine
    ? { startLine: inspectedLine, endLine: inspectedLine }
    : isViewingStepPrimary
      ? activeStep?.focusRange
      : undefined;

  const searchContext = useMemo(
    () => getStepFileSearchContext(activeStep, displayedFile),
    [activeStep, displayedFile]
  );
  const bridgeBookmarks = useMemo(
    () => extractCodeBridgeBookmarks(session, activeStep, displayedFile),
    [activeStep, displayedFile, session]
  );
  const bridgeBookmarkByLine = useMemo(
    () => new Map(bridgeBookmarks.map((bookmark) => [bookmark.line, bookmark])),
    [bridgeBookmarks]
  );
  const quickBridgeBookmark = bridgeBookmarks[0];
  const hitLines = searchContext.hitLineSet;
  const sortedHitLines = searchContext.hitLines;
  const searchQuery = searchContext.query;
  const allowSecondaryInlineMatch =
    activeStep?.actionKind === "grep" &&
    activeStep.toolName !== "find_symbol" &&
    Boolean(searchQuery && searchQuery.trim().length >= 2);

  const anchorLine = targetRange?.startLine ?? sortedHitLines[0];
  const isWideFocus = Boolean(
    targetRange && targetRange.endLine - targetRange.startLine >= 12
  );
  const activeTermTarget = useMemo(() => {
    if (hoverTarget && hoverTarget.file === displayedFile) return hoverTarget;
    if (pinnedTarget && pinnedTarget.file === displayedFile) return pinnedTarget;
    return null;
  }, [displayedFile, hoverTarget, pinnedTarget]);
  const diffTargetLine = activeTermTarget?.line ?? inspectedLine ?? undefined;
  const diffTargetEndLine = activeTermTarget?.endLine ?? diffTargetLine;

  useEffect(() => {
    const pane = diffReader.current;
    const target = pane?.querySelector<HTMLElement>(".is-diff-target");
    if (!pane || !target) return;
    const top = pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    pane.scrollTo({ top: Math.max(0, top - pane.clientHeight * 0.34), behavior: reduced ? "instant" : "smooth" });
  }, [activeFileDiff, activeTermTarget, diffLayout, diffTargetEndLine, diffTargetLine, showDiff, stepKey]);

  const activeHitIndex = useMemo(() => {
    if (!sortedHitLines.length) return -1;
    if (anchorLine !== undefined) {
      const exactIdx = sortedHitLines.indexOf(anchorLine);
      if (exactIdx >= 0) return exactIdx;
    }
    return 0;
  }, [anchorLine, sortedHitLines]);
  const activeHitLine = activeHitIndex >= 0 ? sortedHitLines[activeHitIndex] : undefined;

  const jumpToHitOffset = useCallback(
    (delta: number) => {
      if (!displayedFile || !sortedHitLines.length) return;
      const base = activeHitIndex >= 0 ? activeHitIndex : 0;
      const nextIdx = (base + delta + sortedHitLines.length) % sortedHitLines.length;
      onSelectFile(displayedFile, sortedHitLines[nextIdx]);
    },
    [activeHitIndex, displayedFile, onSelectFile, sortedHitLines]
  );

  const files: WorkspaceFileEntry[] = useMemo(() => {
    if (workspaceFiles.length > 0) return workspaceFiles;
    return [...(graph?.nodes ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((node) => {
        const slash = node.id.lastIndexOf("/");
        return {
          relPath: node.id,
          name: slash >= 0 ? node.id.slice(slash + 1) : node.id,
          dir: slash >= 0 ? node.id.slice(0, slash) : ".",
          language: node.language,
          size: node.lineCount * 32,
          inGraph: true,
          lineCount: node.lineCount,
          isEntryPoint: node.isEntryPoint
        };
      });
  }, [graph?.nodes, workspaceFiles]);

  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle
      ? files.filter((file) => file.relPath.toLowerCase().includes(needle))
      : files;
    if (!discoveredRoles?.size) return list;
    // Surface explored files gently toward the top when browsing unfiltered
    if (needle) return list;
    return [...list].sort((a, b) => {
      const aSeen = discoveredRoles.has(a.relPath) ? 0 : 1;
      const bSeen = discoveredRoles.has(b.relPath) ? 0 : 1;
      if (aSeen !== bSeen) return aSeen - bSeen;
      return a.relPath.localeCompare(b.relPath);
    });
  }, [discoveredRoles, files, query]);

  useEffect(() => {
    if (!pickerOpen) return;
    function closeOutside(event: PointerEvent) {
      if (!picker.current?.contains(event.target as Node)) setPickerOpen(false);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setPickerOpen(false);
      fileTrigger.current?.focus();
    }
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", dismiss);
    };
  }, [pickerOpen]);

  const rawFileLines = useMemo(
    () => (fileContent?.content ? fileContent.content.split(/\r?\n/) : []),
    [fileContent]
  );

  const tokenizedLines = useMemo(() => {
    if (!fileContent?.content) return [];
    return tokenizeDocumentCached(fileContent.content, fileContent.language);
  }, [fileContent]);

  const canFind = showDiff || Boolean(fileContent?.content);
  const findResult = useMemo(() => {
    if (!findOpen || !findQuery) return { matches: [], truncated: false };
    const options = { matchCase: findMatchCase, wholeWord: findWholeWord };
    return showDiff && activeFileDiff
      ? findMatchesInDiff(activeFileDiff, findQuery, options)
      : findAllMatchesInLines(rawFileLines, findQuery, options);
  }, [activeFileDiff, findMatchCase, findOpen, findQuery, findWholeWord, rawFileLines, showDiff]);
  const findMatches = findResult.matches;
  const findMatchLines = useMemo(
    () => new Set(findMatches.map((match) => match.line)),
    [findMatches]
  );
  const activeFindIndex =
    findMatches.length > 0 ? Math.min(findMatchIndex, findMatches.length - 1) : -1;
  const activeFindMatch = activeFindIndex >= 0 ? findMatches[activeFindIndex] : null;

  const stepFindMatch = useCallback(
    (delta: number) => {
      if (!findMatches.length) return;
      setFindMatchIndex((prev) => {
        const base = prev >= 0 && prev < findMatches.length ? prev : 0;
        return (base + delta + findMatches.length) % findMatches.length;
      });
      setFindJumpNonce((n) => n + 1);
    },
    [findMatches.length]
  );

  const openFind = useCallback(() => {
    if (!canFind) return;
    let seed: string | null = null;
    const sel = window.getSelection();
    const pane = showDiff ? diffReader.current : reader.current;
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && pane) {
      const range = sel.getRangeAt(0);
      if (
        pane.contains(range.startContainer) &&
        pane.contains(range.endContainer)
      ) {
        const raw = sel.toString();
        if (raw && !/[\r\n]/.test(raw) && raw.trim().length > 0 && raw.length <= 120) {
          seed = raw.trim();
        }
      }
    }
    setFindOpen(true);
    if (seed !== null) {
      setFindQuery(seed);
    }
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, [canFind, showDiff]);

  useLayoutEffect(() => {
    if (findOpen && canFind) {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }
  }, [canFind, findOpen]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    (showDiff ? diffReader.current : reader.current)?.focus({ preventScroll: true });
  }, [showDiff]);

  useEffect(() => {
    if (showDiff || !findOpen || !findMatches.length) {
      setFindMatchIndex(0);
      return;
    }
    const pane = reader.current;
    const topVisibleLine = pane
      ? Math.max(1, Math.floor(Math.max(0, pane.scrollTop - CODE_TOP_PAD) / LINE_HEIGHT) + 1)
      : anchorLine ?? 1;
    const nearestIdx = findMatches.findIndex((match) => match.line >= topVisibleLine);
    setFindMatchIndex(nearestIdx >= 0 ? nearestIdx : 0);
  }, [displayedFile, fileContent, findMatches, findOpen, showDiff]);

  const applyFindKeyAction = useCallback(
    (action: ReturnType<typeof resolveCodeFindKeyAction>, event: { preventDefault: () => void; stopPropagation?: () => void }) => {
      if (!action) return false;
      event.preventDefault();
      if (action.type === "step-find") {
        stepFindMatch(action.delta);
        return true;
      }
      if (action.type === "toggle-case") {
        setFindMatchCase((v) => !v);
        findInputRef.current?.focus();
        return true;
      }
      if (action.type === "toggle-whole-word") {
        setFindWholeWord((v) => !v);
        findInputRef.current?.focus();
        return true;
      }
      if (action.type === "close-find") {
        event.stopPropagation?.();
        closeFind();
        return true;
      }
      if (action.type === "step-selection") {
        selectionNavRef.current.step(action.delta);
        return true;
      }
      return false;
    },
    [closeFind, stepFindMatch]
  );

  useEffect(() => {
    function onGlobalKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      const activeEl = document.activeElement;
      const externalDialog =
        activeEl instanceof HTMLElement ? activeEl.closest('dialog, [role="dialog"]') : null;
      if (externalDialog && !viewerRef.current?.contains(externalDialog)) return;
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        if (!canFind) return;
        event.preventDefault();
        openFind();
        return;
      }

      const targetNode = event.target instanceof Node ? event.target : activeEl;
      const inFindBar = Boolean(targetNode && findBarRef.current?.contains(targetNode));
      const inFindInput = targetNode === findInputRef.current;
      const inCodePane = targetNode === reader.current || targetNode === diffReader.current;
      const inViewer = Boolean(targetNode && viewerRef.current?.contains(targetNode));
      const targetEl = targetNode instanceof HTMLElement ? targetNode : null;
      const isEditable = Boolean(
        targetEl &&
          (targetEl.tagName === "INPUT" ||
            targetEl.tagName === "TEXTAREA" ||
            targetEl.tagName === "SELECT" ||
            targetEl.isContentEditable)
      );

      const action = resolveCodeFindKeyAction({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
        findOpen,
        canFind,
        inFindBar,
        inFindInput,
        inCodePane,
        inViewer,
        inEditableOther: isEditable && !inFindInput,
        hasSelectionOccurrences: selectionNavRef.current.active,
        pickerOrSymbolOpen: pickerOpen || symbolOpen
      });
      applyFindKeyAction(action, event);
    }
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [applyFindKeyAction, canFind, findOpen, openFind, pickerOpen, symbolOpen]);

  const fileSymbols = useMemo(() => {
    if (!graph || !displayedFile) return [];
    const node = graph.nodes.find((n) => n.id === displayedFile);
    return node ? [...node.symbols].sort((a, b) => a.startLine - b.startLine) : [];
  }, [graph, displayedFile]);

  const filteredSymbols = useMemo(() => {
    const q = symbolQuery.trim().toLowerCase();
    if (!q) return fileSymbols;
    return fileSymbols.filter(
      (sym) => sym.name.toLowerCase().includes(q) || sym.kind.toLowerCase().includes(q)
    );
  }, [fileSymbols, symbolQuery]);

  const isVirtualized = tokenizedLines.length > VIRTUAL_THRESHOLD;

  useEffect(() => {
    if (!findOpen || !activeFindMatch) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (showDiff) {
      const pane = diffReader.current;
      const match = pane?.querySelector<HTMLElement>(".code-diff-find-match.is-active");
      if (!pane || !match) return;
      const viewport = pane.getBoundingClientRect();
      const rect = match.getBoundingClientRect();
      const targetTop = Math.max(0, pane.scrollTop + rect.top - viewport.top - pane.clientHeight * 0.36);
      const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
      const horizontalJump = rect.left < viewport.left || rect.right > viewport.right;
      pane.scrollTo({
        top: targetTop,
        left: horizontalJump ? Math.max(0, pane.scrollLeft + rect.left - viewport.left - 24) : pane.scrollLeft,
        behavior: reduced || farJump ? "instant" : "smooth"
      });
      return;
    }

    const pane = reader.current;
    if (!pane) return;
    if (isVirtualized) {
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (activeFindMatch.line - 1) * LINE_HEIGHT - pane.clientHeight * 0.36
      );
      const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
      pane.scrollTo({ top: targetTop, behavior: reduced || farJump ? "instant" : "smooth" });
      setScrollState((prev) => ({ ...prev, scrollTop: targetTop }));
      return;
    }
    const lineEl = pane.querySelector<HTMLElement>(`[data-line="${activeFindMatch.line}"]`);
    if (!lineEl) return;
    const top =
      lineEl.getBoundingClientRect().top -
      pane.getBoundingClientRect().top +
      pane.scrollTop;
    const targetTop = Math.max(0, top - pane.clientHeight * 0.36);
    const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
    pane.scrollTo({
      top: targetTop,
      behavior: reduced || farJump ? "instant" : "smooth"
    });
  }, [activeFindMatch, diffLayout, findJumpNonce, findOpen, isVirtualized, showDiff]);
  const visibleStart = isVirtualized
    ? Math.max(0, Math.floor(Math.max(0, scrollState.scrollTop - CODE_TOP_PAD) / LINE_HEIGHT) - VIRTUAL_OVERSCAN)
    : 0;
  const visibleEnd = isVirtualized
    ? Math.min(
        tokenizedLines.length,
        Math.ceil((scrollState.scrollTop + Math.max(scrollState.height, 400)) / LINE_HEIGHT) +
          VIRTUAL_OVERSCAN
      )
    : tokenizedLines.length;
  const renderedLines = useMemo(
    () =>
      isVirtualized
        ? tokenizedLines.slice(visibleStart, visibleEnd)
        : tokenizedLines,
    [isVirtualized, tokenizedLines, visibleEnd, visibleStart]
  );

  useEffect(() => {
    if (!symbolOpen) return;
    function closeOutside(event: PointerEvent) {
      if (!symbolPicker.current?.contains(event.target as Node)) setSymbolOpen(false);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setSymbolOpen(false);
      symbolTrigger.current?.focus();
    }
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", dismiss);
    };
  }, [symbolOpen]);

  useEffect(() => {
    setSymbolOpen(false);
  }, [displayedFile, activeStep?.id]);

  useEffect(() => {
    setSelectionPrompt(null);
    setSelectionOccurrence(null);
    setSelectionNativeActive(false);
    setActiveOccIndex(-1);
    setDefinitionPicker(null);
    pinnedOccurrenceByStepRef.current = false;
    explicitClearPendingRef.current = false;
  }, [displayedFile, activeStep?.id, showDiff, diffLayout]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Control" || e.key === "Meta") setDefModActive(true);
      if (e.key === "Escape" && definitionPicker) {
        e.stopPropagation();
        setDefinitionPicker(null);
      }
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.key === "Control" || e.key === "Meta") setDefModActive(false);
    }
    function onBlur() {
      setDefModActive(false);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [definitionPicker]);

  useEffect(() => {
    if (!definitionPicker) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".code-def-popover")) return;
      setDefinitionPicker(null);
    }
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [definitionPicker]);

  useEffect(() => {
    const pane = showDiff ? diffReader.current : reader.current;
    if (!pane) return;
    if (!showDiff) {
      setScrollState({ scrollTop: pane.scrollTop, height: pane.clientHeight || 600 });
    }
    const observer = new ResizeObserver(() => {
      if (!showDiff) {
        setScrollState({ scrollTop: pane.scrollTop, height: pane.clientHeight || 600 });
      }
      setLayoutMeasureTick((t) => t + 1);
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [fileContent, showDiff, tokenizedLines.length, diffLayout, activeFileDiff]);

  useEffect(() => {
    let active = true;
    document.fonts?.ready?.then(() => {
      if (active) setLayoutMeasureTick((t) => t + 1);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!fileContent || !reader.current) return;
    const pane = reader.current;
    const changedFile = fileContent !== lastScrolledFile.current;
    lastScrolledFile.current = fileContent;
    if (!anchorLine) {
      if (changedFile) {
        pane.scrollTop = 0;
        setScrollState((prev) => ({ ...prev, scrollTop: 0 }));
      }
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isVirtualized) {
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (anchorLine - 1) * LINE_HEIGHT - pane.clientHeight * 0.34
      );
      if (Math.abs(pane.scrollTop - targetTop) >= 2) {
        pane.scrollTo({ top: targetTop, behavior: reduced ? "instant" : "smooth" });
        setScrollState((prev) =>
          Math.abs(prev.scrollTop - targetTop) < 1 ? prev : { ...prev, scrollTop: targetTop }
        );
      }
      return;
    }
    if (!anchor.current) {
      if (changedFile) pane.scrollTop = 0;
      return;
    }
    const top =
      anchor.current.getBoundingClientRect().top -
      pane.getBoundingClientRect().top +
      pane.scrollTop;
    const targetTop = Math.max(0, top - pane.clientHeight * 0.34);
    if (Math.abs(pane.scrollTop - targetTop) >= 2) {
      pane.scrollTo({
        top: targetTop,
        behavior: reduced ? "instant" : "smooth"
      });
    }
  }, [fileContent, anchorLine, activeStep?.id, isVirtualized, showDiff]);

  useEffect(() => {
    if (!activeTermTarget || !fileContent || !reader.current) return;
    if (fileContent.relPath !== activeTermTarget.file) return;
    const pane = reader.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isVirtualized) {
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (activeTermTarget.line - 1) * LINE_HEIGHT - pane.clientHeight * 0.34
      );
      pane.scrollTo({ top: targetTop, behavior: reduced ? "instant" : "smooth" });
      setScrollState((prev) => ({ ...prev, scrollTop: targetTop }));
      return;
    }
    const lineEl = pane.querySelector<HTMLElement>(`[data-line="${activeTermTarget.line}"]`);
    if (!lineEl) return;
    const top =
      lineEl.getBoundingClientRect().top -
      pane.getBoundingClientRect().top +
      pane.scrollTop;
    pane.scrollTo({
      top: Math.max(0, top - pane.clientHeight * 0.34),
      behavior: reduced ? "instant" : "smooth"
    });
  }, [
    activeTermTarget?.endLine,
    activeTermTarget?.file,
    activeTermTarget?.line,
    activeTermTarget?.term,
    fileContent,
    isVirtualized,
    showDiff
  ]);

  visibleRangeRef.current = {
    start: visibleStart,
    end: visibleEnd,
    isVirtualized
  };

  const syncSelectionOccurrenceFromDom = useCallback(() => {
    const pane = showDiff ? diffReader.current : reader.current;
    if (!displayedFile || !pane) return;
    const sel = window.getSelection();
    const range = sel && !sel.isCollapsed && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    if (!range || !pane.contains(range.startContainer) || !pane.contains(range.endContainer)) {
      const current = selectionOccurrenceRef.current;
      const vr = visibleRangeRef.current;
      const unmountedByScroll =
        !showDiff &&
        current !== null &&
        vr.isVirtualized &&
        (current.sourceLine < vr.start + 1 || current.sourceLine > vr.end);
      const keepPinned =
        current !== null &&
        !explicitClearPendingRef.current &&
        (pinnedOccurrenceByStepRef.current || (unmountedByScroll && (!sel || sel.isCollapsed)));
      if (keepPinned) {
        setSelectionNativeActive(false);
        setSelectionPrompt(null);
        return;
      }
      pinnedOccurrenceByStepRef.current = false;
      explicitClearPendingRef.current = false;
      setSelectionNativeActive(false);
      setSelectionPrompt(null);
      setSelectionOccurrence((prev) => (prev === null ? prev : null));
      return;
    }

    explicitClearPendingRef.current = false;
    pinnedOccurrenceByStepRef.current = false;
    const nextOccurrence = showDiff
      ? resolveDiffSelectionOccurrence(pane, range)
      : resolveSourceSelection(pane, range).occurrence;
    setSelectionNativeActive(Boolean(nextOccurrence));
    setSelectionOccurrence((prev) =>
      isSameSelectionOccurrence(prev, nextOccurrence) ? prev : nextOccurrence
    );
  }, [displayedFile, showDiff]);

  const inspectSelection = useCallback(() => {
    const pane = showDiff ? diffReader.current : reader.current;
    if (!displayedFile || !pane || !viewerRef.current) return;
    syncSelectionOccurrenceFromDom();

    const sel = window.getSelection();
    const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
    const rawSelectedText = sel?.toString() ?? "";
    if (
      !range ||
      !rawSelectedText.trim() ||
      !pane.contains(range.startContainer) ||
      !pane.contains(range.endContainer)
    ) {
      setSelectionPrompt(null);
      return;
    }

    let sourceEl: HTMLElement | null = null;
    let selected: { startLine: number; endLine: number; selectedText: string } | null = null;
    if (showDiff) {
      selected = resolveDiffSelection(pane, range);
    } else {
      const resolved = resolveSourceSelection(pane, range);
      sourceEl = resolved.sourceEl;
      if (resolved.lineA && resolved.lineB) {
        const text = resolved.selectedText || rawSelectedText.trim();
        if (text) {
          selected = {
            startLine: resolved.lineA,
            endLine: resolved.lineB,
            selectedText: text
          };
        }
      }
    }

    if (!selected || (!onAskSelection && !onSendToNarrator && !onAddReviewAnnotation)) {
      setSelectionPrompt(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const hostRect = viewerRef.current.getBoundingClientRect();
    const pillWidth = onAskSelection && onSendToNarrator ? 226 : 122;

    // For single-line source selections, prefer placing the action pill inline to the right
    // of the line when empty horizontal space exists so adjacent occurrences above stay visible.
    let left: number;
    let top: number;
    if (!showDiff && selected.startLine === selected.endLine && sourceEl) {
      const srcRect = sourceEl.getBoundingClientRect();
      const inlineLeft = Math.max(
        rect.right - hostRect.left + 14,
        srcRect.right - hostRect.left + 4
      );
      if (inlineLeft + pillWidth <= hostRect.width - 10) {
        left = inlineLeft;
        top = Math.max(44, Math.min(hostRect.height - 38, rect.top - hostRect.top - 5));
        setSelectionPrompt({ ...selected, top, left });
        return;
      }
    }

    const midX = (rect.left + rect.right) / 2 - hostRect.left;
    left = Math.max(12, Math.min(hostRect.width - pillWidth - 10, midX - pillWidth / 2));
    const aboveTop = rect.top - hostRect.top - 36;
    top =
      aboveTop >= 52
        ? aboveTop
        : Math.min(hostRect.height - 44, rect.bottom - hostRect.top + 8);
    setSelectionPrompt({ ...selected, top, left });
  }, [displayedFile, onAskSelection, onSendToNarrator, showDiff, syncSelectionOccurrenceFromDom]);

  // Continuously track browser selection changes so double-clicks, live drags, drags ending
  // outside the pane, and keyboard selections all update occurrence highlights reliably.
  useEffect(() => {
    if (!displayedFile || (!showDiff && !fileContent)) return;
    function onDocSelectionChange() {
      syncSelectionOccurrenceFromDom();
    }
    function onWindowMouseUp() {
      if (!isPointerSelectingRef.current) return;
      isPointerSelectingRef.current = false;
      inspectSelection();
    }
    document.addEventListener("selectionchange", onDocSelectionChange);
    window.addEventListener("mouseup", onWindowMouseUp);
    return () => {
      document.removeEventListener("selectionchange", onDocSelectionChange);
      window.removeEventListener("mouseup", onWindowMouseUp);
    };
  }, [displayedFile, fileContent, inspectSelection, showDiff, syncSelectionOccurrenceFromDom]);

  useEffect(() => {
    if (!selectionPrompt && !selectionOccurrence) return;
    function onDocPointerDown(event: PointerEvent) {
      const target =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (
        target?.closest(".code-selection-actions") ||
        target?.closest(".code-sel-occ-nav")
      ) {
        return;
      }
      // Clicking/dragging the pane's native scrollbar should never clear an active highlight.
      if (target === reader.current || target === diffReader.current) {
        return;
      }
      // When occurrences are pinned via ↑/↓ navigation or virtualized scroll, keep them active
      // during scrollbar drags and side-panel interactions; only clear when clicking code lines.
      const clickedCodeLine = Boolean(
        target?.closest(".code-line, .code-diff-row, .code-diff-pane")
      );
      if (!selectionNativeActive) {
        if (!clickedCodeLine) return;
        explicitClearPendingRef.current = true;
        pinnedOccurrenceByStepRef.current = false;
        setSelectionOccurrence(null);
        setSelectionPrompt(null);
        setActiveOccIndex(-1);
        return;
      }
      explicitClearPendingRef.current = true;
      pinnedOccurrenceByStepRef.current = false;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        explicitClearPendingRef.current = true;
        pinnedOccurrenceByStepRef.current = false;
        occurrenceScrollPendingRef.current = false;
        const pane = showDiff ? diffReader.current : reader.current;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.rangeCount > 0 && pane) {
          const range = sel.getRangeAt(0);
          if (pane.contains(range.startContainer) && pane.contains(range.endContainer)) {
            sel.removeAllRanges();
          }
        }
        setSelectionPrompt(null);
        setSelectionOccurrence(null);
        setSelectionNativeActive(false);
        setActiveOccIndex(-1);
      }
    }
    document.addEventListener("pointerdown", onDocPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selectionNativeActive, selectionOccurrence, selectionPrompt, showDiff]);

  const allSelectionOccurrences = useMemo(() => {
    if (showDiff || !selectionOccurrence || !rawFileLines.length) {
      return { matches: [], truncated: false };
    }
    return findAllSelectionOccurrencesInLines(rawFileLines, selectionOccurrence);
  }, [rawFileLines, selectionOccurrence, showDiff]);

  const selectionOccurrenceLines = useMemo(
    () => new Set(allSelectionOccurrences.matches.map((match) => match.line)),
    [allSelectionOccurrences.matches]
  );

  useEffect(() => {
    if (!selectionOccurrence || !allSelectionOccurrences.matches.length) {
      setActiveOccIndex(-1);
      return;
    }
    const idx = allSelectionOccurrences.matches.findIndex(
      (match) =>
        match.line === selectionOccurrence.sourceLine &&
        match.start === selectionOccurrence.sourceStart
    );
    setActiveOccIndex(idx >= 0 ? idx : 0);
  }, [allSelectionOccurrences.matches, selectionOccurrence]);

  const activeSelectionOccMatch =
    !selectionNativeActive &&
    activeOccIndex >= 0 &&
    activeOccIndex < allSelectionOccurrences.matches.length
      ? allSelectionOccurrences.matches[activeOccIndex]
      : null;

  const stepSelectionOccurrence = useCallback(
    (delta: number) => {
      const matches = allSelectionOccurrences.matches;
      if (!matches.length || showDiff) return;
      const base = activeOccIndex >= 0 && activeOccIndex < matches.length ? activeOccIndex : 0;
      const nextIdx = (base + delta + matches.length) % matches.length;
      const target = matches[nextIdx];
      pinnedOccurrenceByStepRef.current = true;
      explicitClearPendingRef.current = false;
      occurrenceScrollPendingRef.current = true;
      setSelectionNativeActive(false);
      setSelectionPrompt(null);
      setActiveOccIndex(nextIdx);
      window.getSelection()?.removeAllRanges();

      const pane = reader.current;
      if (!pane || !target) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (isVirtualized) {
        const targetTop = Math.max(
          0,
          CODE_TOP_PAD + (target.line - 1) * LINE_HEIGHT - pane.clientHeight * 0.36
        );
        const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
        const behavior: ScrollBehavior = reduced || farJump ? "instant" : "smooth";
        pane.scrollTo({ top: targetTop, behavior });
        setScrollState((prev) => ({ ...prev, scrollTop: targetTop }));
        return;
      }
      const lineEl = pane.querySelector<HTMLElement>(`[data-line="${target.line}"]`);
      if (!lineEl) return;
      const top =
        lineEl.getBoundingClientRect().top -
        pane.getBoundingClientRect().top +
        pane.scrollTop;
      const targetTop = Math.max(0, top - pane.clientHeight * 0.36);
      const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
      pane.scrollTo({
        top: targetTop,
        behavior: reduced || farJump ? "instant" : "smooth"
      });
    },
    [activeOccIndex, allSelectionOccurrences.matches, isVirtualized, showDiff]
  );

  selectionNavRef.current = {
    active: !showDiff && Boolean(selectionOccurrence) && allSelectionOccurrences.matches.length >= 2,
    step: stepSelectionOccurrence
  };

  const findIntervalsByLine = useMemo(() => {
    const map = new Map<number, Array<HighlightInterval & { active: boolean }>>();
    if (showDiff || !findOpen || !findMatches.length || !renderedLines.length) return map;
    const minLine = visibleStart + 1;
    const maxLine = visibleEnd;
    const hoverStart = activeTermTarget?.line;
    const hoverEnd = activeTermTarget?.endLine ?? activeTermTarget?.line;

    for (const match of findMatches) {
      if (match.line < minLine || match.line > maxLine) continue;
      const lineIdx = match.line - visibleStart - 1;
      const tokens = renderedLines[lineIdx];
      if (!tokens?.length) continue;

      let blockedByHover = false;
      if (
        hoverStart !== undefined &&
        hoverEnd !== undefined &&
        match.line >= hoverStart &&
        match.line <= hoverEnd &&
        activeTermTarget?.term
      ) {
        let lineText = "";
        for (const tok of tokens) lineText += tok.text;
        const hoverSpans = findHighlightIntervals(lineText, activeTermTarget.term, false, true);
        blockedByHover = hoverSpans.some(
          (span) => span.start < match.end && span.end > match.start
        );
      }
      if (blockedByHover) continue;

      const isActive =
        activeFindMatch !== null &&
        match.line === activeFindMatch.line &&
        match.start === activeFindMatch.start &&
        match.end === activeFindMatch.end;
      const list = map.get(match.line);
      const entry = { start: match.start, end: match.end, active: isActive };
      if (list) list.push(entry);
      else map.set(match.line, [entry]);
    }
    return map;
  }, [activeFindMatch, activeTermTarget, findMatches, findOpen, renderedLines, showDiff, visibleEnd, visibleStart]);

  const selectionIntervalsByLine = useMemo(() => {
    const map = new Map<number, Array<HighlightInterval & { active: boolean }>>();
    if (showDiff || !selectionOccurrence || !renderedLines.length) return map;
    const hoverStart = activeTermTarget?.line;
    const hoverEnd = activeTermTarget?.endLine ?? activeTermTarget?.line;

    for (let idx = 0; idx < renderedLines.length; idx++) {
      const tokens = renderedLines[idx];
      if (!tokens.length) continue;
      const ln = visibleStart + idx + 1;
      let lineText = "";
      for (const tok of tokens) lineText += tok.text;

      // Never overlay selection occurrence highlights onto higher-priority keyword/search/find marks.
      const blocked: HighlightInterval[] = [];
      const inHoverRange =
        hoverStart !== undefined &&
        hoverEnd !== undefined &&
        ln >= hoverStart &&
        ln <= hoverEnd;
      if (inHoverRange && activeTermTarget?.term) {
        blocked.push(...findHighlightIntervals(lineText, activeTermTarget.term, false, true));
      }
      if (!blocked.length && searchQuery) {
        const isHit = hitLines.has(ln);
        if (isHit || allowSecondaryInlineMatch) {
          blocked.push(
            ...findHighlightIntervals(
              lineText,
              searchQuery,
              isHit ? searchContext.allowWhitespaceFallback : false
            )
          );
        }
      }
      const findSpans = findIntervalsByLine.get(ln);
      if (findSpans?.length) {
        blocked.push(...findSpans);
      }

      const intervals = findSelectionOccurrenceIntervals(
        lineText,
        ln,
        selectionOccurrence,
        blocked,
        selectionNativeActive
      );
      if (intervals.length > 0) {
        map.set(
          ln,
          intervals.map((span) => ({
            ...span,
            active:
              activeSelectionOccMatch !== null &&
              activeSelectionOccMatch.line === ln &&
              activeSelectionOccMatch.start === span.start &&
              activeSelectionOccMatch.end === span.end
          }))
        );
      }
    }
    return map;
  }, [
    activeSelectionOccMatch,
    activeTermTarget,
    allowSecondaryInlineMatch,
    findIntervalsByLine,
    hitLines,
    renderedLines,
    searchContext.allowWhitespaceFallback,
    searchQuery,
    selectionNativeActive,
    selectionOccurrence,
    showDiff,
    visibleStart
  ]);

  useLayoutEffect(() => {
    const pane = reader.current;
    if (!pane || !findOpen || findIntervalsByLine.size === 0) {
      setFindBoxesByLine((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    const next = new Map<number, FindBoxRect[]>();
    let activeBoxLeft: number | undefined;
    let activeBoxWidth = 0;
    for (const [ln, entries] of findIntervalsByLine) {
      const lineEl = pane.querySelector<HTMLElement>(`[data-line="${ln}"]`);
      const srcEl = lineEl?.querySelector<HTMLElement>(".code-src") ?? null;
      if (!lineEl || !srcEl) continue;
      const boxes: FindBoxRect[] = [];
      for (const entry of entries) {
        const measured = measureTextIntervals(srcEl, lineEl, [entry]);
        for (const rect of measured) {
          boxes.push({ ...rect, active: entry.active });
          if (entry.active && activeBoxLeft === undefined) {
            activeBoxLeft = rect.left;
            activeBoxWidth = rect.width;
          }
        }
      }
      if (boxes.length > 0) next.set(ln, boxes);
    }
    setFindBoxesByLine(next);

    if (activeBoxLeft !== undefined) {
      const viewLeft = pane.scrollLeft;
      const viewRight = viewLeft + pane.clientWidth;
      if (activeBoxLeft < viewLeft + 48 || activeBoxLeft + activeBoxWidth > viewRight - 48) {
        pane.scrollLeft = Math.max(0, activeBoxLeft - pane.clientWidth * 0.35);
      }
    }
  }, [
    activeFindMatch,
    activeStep?.id,
    activeTermTarget,
    bridgeBookmarkByLine,
    displayedFile,
    fileContent,
    findIntervalsByLine,
    findOpen,
    layoutMeasureTick,
    visibleEnd,
    visibleStart
  ]);

  useLayoutEffect(() => {
    const pane = reader.current;
    if (showDiff || !pane || !selectionOccurrence || selectionIntervalsByLine.size === 0) {
      setSelectionBoxesByLine((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    const next = new Map<number, SelectionBoxRect[]>();
    let activeBoxLeft: number | undefined;
    let activeBoxWidth = 0;
    for (const [ln, entries] of selectionIntervalsByLine) {
      const lineEl = pane.querySelector<HTMLElement>(`[data-line="${ln}"]`);
      const srcEl = lineEl?.querySelector<HTMLElement>(".code-src") ?? null;
      if (!lineEl || !srcEl) continue;
      const boxes: SelectionBoxRect[] = [];
      for (const entry of entries) {
        const measured = measureTextIntervals(srcEl, lineEl, [entry]);
        for (const rect of measured) {
          boxes.push({ ...rect, active: entry.active });
          if (entry.active && activeBoxLeft === undefined) {
            activeBoxLeft = rect.left;
            activeBoxWidth = rect.width;
          }
        }
      }
      if (boxes.length > 0) next.set(ln, boxes);
    }
    setSelectionBoxesByLine(next);

    if (occurrenceScrollPendingRef.current && activeBoxLeft !== undefined) {
      occurrenceScrollPendingRef.current = false;
      const viewLeft = pane.scrollLeft;
      const viewRight = viewLeft + pane.clientWidth;
      if (activeBoxLeft < viewLeft + 48 || activeBoxLeft + activeBoxWidth > viewRight - 48) {
        pane.scrollLeft = Math.max(0, activeBoxLeft - pane.clientWidth * 0.35);
      }
    }
  }, [
    activeStep?.id,
    activeTermTarget,
    bridgeBookmarkByLine,
    displayedFile,
    fileContent,
    layoutMeasureTick,
    selectionIntervalsByLine,
    selectionOccurrence,
    showDiff,
    visibleEnd,
    visibleStart
  ]);

  useLayoutEffect(() => {
    const pane = diffReader.current;
    if (!showDiff || !pane || !selectionOccurrence) {
      setDiffSelectionBoxesByCell((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    const next = new Map<string, SelectionBoxRect[]>();
    for (const cell of pane.querySelectorAll<HTMLElement>("[data-diff-line]")) {
      const codeEl = cell.querySelector<HTMLElement>(".code-diff-text");
      if (!codeEl) continue;
      const diffLineNum = Number(cell.dataset.diffLine);
      if (!Number.isSafeInteger(diffLineNum)) continue;
      const cellKey = `${cell.dataset.diffLine}:${cell.dataset.diffSide ?? "unified"}`;
      const isSourceCell =
        selectionNativeActive &&
        selectionOccurrence.sourceDiffKey !== undefined &&
        cellKey === selectionOccurrence.sourceDiffKey;
      const intervals = findSelectionOccurrenceIntervals(
        codeEl.textContent ?? "",
        diffLineNum,
        selectionOccurrence,
        [],
        isSourceCell
      );
      if (!intervals.length) continue;
      const boxes = measureTextIntervals(codeEl, cell, intervals, true);
      if (boxes.length > 0) next.set(cellKey, boxes);
    }
    setDiffSelectionBoxesByCell(next);
  }, [
    activeFileDiff,
    diffLayout,
    layoutMeasureTick,
    selectionNativeActive,
    selectionOccurrence,
    showDiff,
    stepKey
  ]);

  const sweepReady =
    !showDiff &&
    Boolean(targetRange) &&
    Boolean(displayedFile) &&
    fileContent?.relPath === displayedFile &&
    tokenizedLines.length > 0;
  const sweepRangeStart = targetRange?.startLine ?? 0;
  const sweepRangeEnd = targetRange?.endLine ?? 0;
  const sweepIsHit = Boolean(
    targetRange &&
      targetRange.startLine === targetRange.endLine &&
      hitLines.has(targetRange.startLine)
  );
  const sweepTriggerKey = sweepReady
    ? `${session?.id ?? ""}|${activeStep?.id ?? ""}|${displayedFile}|${sweepRangeStart}-${sweepRangeEnd}|${sweepIsHit ? 1 : 0}`
    : null;

  useLayoutEffect(() => {
    if (!sweepTriggerKey || !targetRange) {
      setFocusSweep(null);
      return;
    }
    if (
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setFocusSweep(null);
      return;
    }
    const vis = visibleRangeRef.current;
    const win = computeFocusSweepWindow(
      targetRange,
      tokenizedLines.length,
      vis.start + 1,
      Math.max(vis.start + 1, vis.end)
    );
    if (!win) {
      setFocusSweep(null);
      return;
    }
    const id = ++focusSweepSeqRef.current;
    const variant: "wide" | "narrow" | "hit" = sweepIsHit
      ? "hit"
      : isWideFocus
        ? "wide"
        : "narrow";
    setFocusSweep({ id, startLine: win.startLine, endLine: win.endLine, variant });
    const fallbackTimer = window.setTimeout(() => {
      setFocusSweep((cur) => (cur?.id === id ? null : cur));
    }, 580);
    return () => window.clearTimeout(fallbackTimer);
  }, [sweepTriggerKey]);

  const jumpToSourceLine = useCallback(
    (line: number) => {
      const pane = reader.current;
      if (!pane || tokenizedLines.length === 0) return;
      const clamped = Math.max(1, Math.min(tokenizedLines.length, line));
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (clamped - 1) * LINE_HEIGHT - pane.clientHeight * 0.34
      );
      const farJump = Math.abs(targetTop - pane.scrollTop) > Math.max(pane.clientHeight * 2, 900);
      pane.scrollTo({ top: targetTop, behavior: reduced || farJump ? "instant" : "smooth" });
      if (isVirtualized) {
        setScrollState((prev) =>
          Math.abs(prev.scrollTop - targetTop) < 1 ? prev : { ...prev, scrollTop: targetTop }
        );
      }
    },
    [isVirtualized, tokenizedLines.length]
  );

  const fileReviewState = useMemo(() => {
    const byStartLine = new Map<number, ReviewAnnotation[]>();
    const coveredKind = new Map<number, ReviewAnnotationKind>();
    const fileItems: ReviewAnnotation[] = [];
    if (!displayedFile || !reviewAnnotations.length) {
      return { fileItems, byStartLine, coveredKind };
    }
    const severity: Record<ReviewAnnotationKind, number> = {
      bug: 4,
      risk: 3,
      suggestion: 2,
      question: 1
    };
    for (const item of reviewAnnotations) {
      if (item.file !== displayedFile) continue;
      fileItems.push(item);
      if (item.resolved) continue;
      const list = byStartLine.get(item.startLine);
      if (list) list.push(item);
      else byStartLine.set(item.startLine, [item]);
      const start = Math.max(1, item.startLine);
      const end = Math.max(start, Math.min(start + 200, item.endLine));
      for (let ln = start; ln <= end; ln++) {
        const cur = coveredKind.get(ln);
        if (!cur || severity[item.kind] > severity[cur]) {
          coveredKind.set(ln, item.kind);
        }
      }
    }
    return { fileItems, byStartLine, coveredKind };
  }, [displayedFile, reviewAnnotations]);

  const overviewMarkers = useMemo(() => {
    if (showDiff || tokenizedLines.length === 0) return [];
    const bridgeLines = bridgeBookmarks.map((b) => b.line);
    const findLineList = findOpen ? [...findMatchLines] : undefined;
    const selLineList = selectionOccurrenceLines.size > 0 ? [...selectionOccurrenceLines] : undefined;
    return buildOverviewRulerMarkers({
      totalLines: tokenizedLines.length,
      displayedFile,
      session,
      activeStep,
      activeFocusRange: targetRange,
      bridgeLines,
      hitLines: sortedHitLines,
      findMatchLines: findLineList,
      selectionMatchLines: selLineList,
      reviewAnnotations: fileReviewState.fileItems
    });
  }, [
    activeStep,
    bridgeBookmarks,
    displayedFile,
    fileReviewState.fileItems,
    findMatchLines,
    findOpen,
    selectionOccurrenceLines,
    session,
    showDiff,
    sortedHitLines,
    targetRange,
    tokenizedLines.length
  ]);

  const totalContentHeight = Math.max(1, tokenizedLines.length * LINE_HEIGHT);
  const viewportTopPct = Math.max(
    0,
    Math.min(100, (Math.max(0, scrollState.scrollTop - CODE_TOP_PAD) / totalContentHeight) * 100)
  );
  const viewportHeightPct = Math.max(
    2.5,
    Math.min(100 - viewportTopPct, (Math.max(scrollState.height, 120) / totalContentHeight) * 100)
  );

  const selectionDefinitions = useMemo(() => {
    if (showDiff || !selectionPrompt || selectionPrompt.startLine !== selectionPrompt.endLine) {
      return [];
    }
    const raw = selectionPrompt.selectedText.trim();
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{1,95}$/.test(raw)) return [];
    return resolveSymbolDefinitions({
      graph,
      session,
      currentFile: displayedFile,
      symbolName: raw,
      currentLine: selectionPrompt.startLine
    });
  }, [displayedFile, graph, selectionPrompt, session, showDiff]);

  const triggerDefinitionJump = useCallback(
    (
      symbolName: string,
      candidates: SymbolDefinitionCandidate[],
      anchorPos: { top: number; left: number }
    ) => {
      if (!candidates.length) return;
      if (shouldAutoJumpDefinition(candidates)) {
        const target = candidates[0];
        setDefinitionPicker(null);
        setSelectionPrompt(null);
        onSelectFile(target.file, target.line);
        return;
      }
      setDefinitionPicker({
        symbolName,
        candidates,
        top: anchorPos.top,
        left: anchorPos.left
      });
    },
    [onSelectFile]
  );

  const handleCtrlClickDefinition = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (showDiff || !(event.ctrlKey || event.metaKey) || event.altKey || !displayedFile || !graph) {
        return;
      }
      const lineEl = (event.target as Element | null)?.closest<HTMLElement>(".code-line");
      const srcEl = lineEl?.querySelector<HTMLElement>(".code-src");
      if (!lineEl || !srcEl) return;
      const ln = Number(lineEl.dataset.line);
      if (!Number.isSafeInteger(ln) || ln < 1) return;

      let caretNode: Node | null = null;
      let caretOffset = 0;
      const doc = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      };
      if (typeof doc.caretRangeFromPoint === "function") {
        const range = doc.caretRangeFromPoint(event.clientX, event.clientY);
        if (range) {
          caretNode = range.startContainer;
          caretOffset = range.startOffset;
        }
      } else if (typeof doc.caretPositionFromPoint === "function") {
        const pos = doc.caretPositionFromPoint(event.clientX, event.clientY);
        if (pos) {
          caretNode = pos.offsetNode;
          caretOffset = pos.offset;
        }
      }
      if (!caretNode || !srcEl.contains(caretNode)) return;
      const textOffset = getTextOffsetInElement(srcEl, caretNode, caretOffset);
      if (textOffset === null) return;
      const lineText = rawFileLines[ln - 1] ?? srcEl.textContent ?? "";
      const ident = extractIdentifierAtOffset(lineText, textOffset);
      if (!ident) return;

      const defs = resolveSymbolDefinitions({
        graph,
        session,
        currentFile: displayedFile,
        symbolName: ident.term,
        currentLine: ln
      });
      if (!defs.length) return;
      event.preventDefault();
      event.stopPropagation();
      const viewerRect = viewerRef.current?.getBoundingClientRect();
      const top = viewerRect
        ? Math.max(48, Math.min(viewerRect.height - 180, event.clientY - viewerRect.top + 14))
        : 80;
      const left = viewerRect
        ? Math.max(16, Math.min(viewerRect.width - 320, event.clientX - viewerRect.left))
        : 40;
      triggerDefinitionJump(ident.term, defs, { top, left });
    },
    [displayedFile, graph, rawFileLines, session, showDiff, triggerDefinitionJump]
  );

  const touchingSteps = useMemo(() => {
    if (!displayedFile || !session || isViewingStepPrimary) return [];
    return session.steps.flatMap((step, index) =>
      step.primaryFile === displayedFile ||
      step.targetFiles.includes(displayedFile) ||
      step.discoveredFiles?.some((d) => d.file === displayedFile) ||
      step.searchHits?.some((hit) => hit.file === displayedFile)
        ? [{ step, index }]
        : []
    );
  }, [displayedFile, session, isViewingStepPrimary]);

  const vscodeHref = fileContent
    ? `vscode://file/${fileContent.absPath
        .replace(/^\//, "")
        .split("/")
        .map(encodeURIComponent)
        .join("/")}:${anchorLine ?? 1}`
    : undefined;

  function selectFile(path: string) {
    onSelectFile(path);
    setPickerOpen(false);
    fileTrigger.current?.focus();
  }

  return (
    <section className={`code-viewer${activeFileDiff ? " has-diff" : ""}`} ref={viewerRef} aria-label="代码文件查看器">
      <div className="pane-header code-viewer-header">
        <div className="file-picker" ref={picker}>
          <button
            type="button"
            className="file-trigger"
            ref={fileTrigger}
            disabled={!files.length}
            title={displayedFile ?? "浏览工作区文件"}
            aria-label={displayedFile ? `浏览文件，当前 ${displayedFile}` : "浏览工作区文件"}
            aria-expanded={pickerOpen}
            aria-haspopup="dialog"
            onClick={() => {
              setQuery("");
              setPickerOpen(!pickerOpen);
            }}
          >
            <FileCode2 size={16} />
            {displayedFile ? (() => {
              const slashIdx = displayedFile.lastIndexOf("/");
              return slashIdx >= 0 ? (
                <span className="file-trigger-label input-mono">
                  <span className="file-trigger-dir">{displayedFile.slice(0, slashIdx + 1)}</span>
                  <span className="file-trigger-name">{displayedFile.slice(slashIdx + 1)}</span>
                </span>
              ) : (
                <span className="file-trigger-label input-mono">
                  <span className="file-trigger-name">{displayedFile}</span>
                </span>
              );
            })() : (
              <span className="file-trigger-label input-mono">
                <span className="file-trigger-name">代码文件</span>
              </span>
            )}
            {files.length > 0 && <ChevronDown size={13} />}
          </button>

          {pickerOpen && (
            <div className="file-picker-popover" role="dialog" aria-label="选择代码文件">
              <div className="file-picker-search-wrap">
                <input
                  className="input input-mono"
                  type="search"
                  placeholder={`搜索 ${files.length} 个文件…`}
                  aria-label="搜索文件路径"
                  autoFocus
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && matching[0]) selectFile(matching[0].relPath);
                  }}
                />
              </div>
              <div className="file-picker-list">
                {matching.slice(0, 200).map((file) => {
                  const role = discoveredRoles?.get(file.relPath);
                  return (
                    <button
                      type="button"
                      key={file.relPath}
                      aria-current={file.relPath === displayedFile || undefined}
                      title={file.relPath}
                      onClick={() => selectFile(file.relPath)}
                    >
                      <span className="file-picker-row">
                        <span className="file-picker-main">
                          {role && (
                            <i
                              className={`discovery-dot is-${role}`}
                              title={ROLE_LABELS[role]}
                              aria-hidden="true"
                            />
                          )}
                          <span className="file-picker-name">{file.name}</span>
                          {file.dir !== "." && (
                            <span className="file-picker-dir">{file.dir}</span>
                          )}
                        </span>
                        {file.isEntryPoint && <small className="file-picker-tag">入口</small>}
                      </span>
                    </button>
                  );
                })}
                {!matching.length && <p>没有匹配的文件。</p>}
              </div>
            </div>
          )}
        </div>

        <div className="code-viewer-actions">
          {activeFileDiff && (
            <div className="code-diff-mode" role="group" aria-label="源码与改动视图">
              <button type="button" aria-pressed={showDiff} onClick={() => setViewModeOverride({ step: stepKey, mode: "diff" })}>
                {diffModeLabel} (+{activeFileDiff.additions} / -{activeFileDiff.deletions})
              </button>
              <button type="button" aria-pressed={!showDiff} onClick={showCurrentSource}>当前源码</button>
            </div>
          )}
          {!showDiff && isWideFocus && quickBridgeBookmark && displayedFile && (
            <button
              type="button"
              className="code-bridge-quick"
              onClick={() => onSelectFile(displayedFile, quickBridgeBookmark.line)}
              title={`滚动到关键接线 L${quickBridgeBookmark.line} · ${quickBridgeBookmark.snippet}`}
            >
              <span>关键接线 L{quickBridgeBookmark.line}</span>
              <span>→ #{quickBridgeBookmark.nextStepIndex + 1}</span>
            </button>
          )}
          {hasToolResult && onToggleToolResult && (
            <button
              type="button"
              className={`code-tool-toggle${toolResultOpen ? " active" : ""}`}
              onClick={onToggleToolResult}
              aria-pressed={Boolean(toolResultOpen)}
              title={toolResultOpen ? "收起工具结果区" : "显示当前步骤的工具结果区"}
            >
              工具结果
            </button>
          )}
          {!showDiff && targetRange && (
            <span className="code-range-badge" title="当前焦点行区间">
              L{targetRange.startLine}
              {targetRange.endLine > targetRange.startLine ? `–${targetRange.endLine}` : ""}
            </span>
          )}
          {!showDiff && (targetRange || hitLines.size > 0) && (
            <div className="focus-switch" role="group" aria-label="代码显示模式">
              <button type="button" aria-pressed={focusMode} onClick={() => setFocusMode(true)}>
                聚焦
              </button>
              <button type="button" aria-pressed={!focusMode} onClick={() => setFocusMode(false)}>
                全景
              </button>
            </div>
          )}
          {canFind && (
            <button
              type="button"
              className={`code-tool-toggle code-find-trigger${findOpen ? " active" : ""}`}
              onClick={() => (findOpen ? closeFind() : openFind())}
              aria-pressed={findOpen}
              title="在当前文件内查找 (Ctrl+F)"
              aria-label="在当前文件内查找"
            >
              <Search size={12} />
            </button>
          )}
          {fileSymbols.length > 0 && displayedFile && (
            <div className="symbol-picker" ref={symbolPicker}>
              <button
                type="button"
                className={`symbol-trigger${symbolOpen ? " open" : ""}`}
                ref={symbolTrigger}
                aria-expanded={symbolOpen}
                aria-haspopup="dialog"
                title="查看当前文件符号大纲并跳转"
                onClick={() => {
                  setSymbolQuery("");
                  setSymbolOpen((v) => !v);
                }}
              >
                <Braces size={12} />
                <span>符号 ({fileSymbols.length})</span>
              </button>
              {symbolOpen && (
                <div className="symbol-popover" role="dialog" aria-label="文件符号大纲">
                  {fileSymbols.length > 6 && (
                    <input
                      className="input input-mono"
                      type="search"
                      placeholder="筛选函数 / 类 / 类型…"
                      autoFocus
                      value={symbolQuery}
                      onChange={(e) => setSymbolQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && filteredSymbols[0]) {
                          onSelectFile(displayedFile, filteredSymbols[0].startLine);
                          setSymbolOpen(false);
                        }
                      }}
                    />
                  )}
                  <div className="symbol-list">
                    {filteredSymbols.map((sym) => (
                      <div
                        key={`${sym.kind}:${sym.name}:${sym.startLine}`}
                        className="symbol-row-wrap"
                      >
                        <button
                          type="button"
                          className="symbol-row"
                          onClick={() => {
                            onSelectFile(displayedFile, sym.startLine);
                            setSymbolOpen(false);
                          }}
                        >
                          <span className={`symbol-kind is-${sym.kind}`}>
                            {SYMBOL_KIND_SHORT[sym.kind]}
                          </span>
                          <span className="symbol-name">{sym.name}</span>
                          <span className="symbol-ln">L{sym.startLine}</span>
                        </button>
                        {graph && (
                          <button
                            type="button"
                            className="symbol-call-btn"
                            title={`查看 ${sym.name} 的调用链`}
                            aria-label={`查看 ${sym.name} 的调用链`}
                            onClick={() => {
                              setCallHierarchyTarget({ file: displayedFile, symbol: sym.name });
                              setSymbolOpen(false);
                            }}
                          >
                            <GitBranch size={11} />
                          </button>
                        )}
                      </div>
                    ))}
                    {!filteredSymbols.length && (
                      <div className="symbol-empty">没有匹配的符号</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
          {displayedFile && reviewAnnotations.some((a) => a.file === displayedFile && !a.resolved) && onOpenReviewQueue && (
            <button
              type="button"
              className="code-external is-review-badge"
              onClick={onOpenReviewQueue}
              title="查看当前文件的 Review 批注清单"
            >
              <Flag size={12} />
              <span>
                批注 ({reviewAnnotations.filter((a) => a.file === displayedFile && !a.resolved).length})
              </span>
            </button>
          )}
          {displayedFile && onSendToNarrator && (
            <button
              type="button"
              className="code-external"
              onClick={() =>
                onSendToNarrator({
                  relPath: displayedFile,
                  text: fileContent?.content
                })
              }
              title="将左侧当前文件放入右侧拆解对话附件"
              aria-label="放入拆解对话"
            >
              <Paperclip size={12} />
              <span>放入拆解</span>
            </button>
          )}
          {vscodeHref && (
            <a
              className="code-external"
              href={vscodeHref}
              title="在 VS Code 中打开对应行"
              aria-label="在 VS Code 中打开"
            >
              <ExternalLink size={12} />
              <span>VS Code</span>
            </a>
          )}
        </div>
      </div>

      {findOpen && canFind && (
        <div
          ref={findBarRef}
          className="code-find-bar"
          role="search"
          aria-label={showDiff ? "差异内查找" : "文件内查找"}
          onKeyDown={(event) => {
            const action = resolveCodeFindKeyAction({
              key: event.key,
              code: event.code,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              shiftKey: event.shiftKey,
              isComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
              findOpen,
              canFind,
              inFindBar: true,
              inFindInput: event.target === findInputRef.current,
              inCodePane: false,
              inViewer: true,
              inEditableOther: false,
              hasSelectionOccurrences: selectionNavRef.current.active,
              pickerOrSymbolOpen: pickerOpen || symbolOpen
            });
            applyFindKeyAction(action, event);
          }}
        >
          <div className="code-find-input-wrap">
            <Search size={13} className="code-find-icon" aria-hidden="true" />
            <input
              ref={findInputRef}
              type="text"
              className="code-find-input input-mono"
              placeholder={
                showDiff
                  ? "在本步差异中查找… (↑/↓ 或 Enter 切换)"
                  : "在当前文件中查找… (↑/↓ 或 Enter 切换)"
              }
              aria-label="查找关键词"
              value={findQuery}
              onChange={(event) => setFindQuery(event.target.value)}
            />
            <div className="code-find-flags" role="group" aria-label="查找选项">
              <button
                type="button"
                className={`code-find-flag${findMatchCase ? " active" : ""}`}
                aria-pressed={findMatchCase}
                onClick={() => {
                  setFindMatchCase((v) => !v);
                  findInputRef.current?.focus();
                }}
                title="区分大小写 (Alt+C)"
              >
                Aa
              </button>
              <button
                type="button"
                className={`code-find-flag${findWholeWord ? " active" : ""}`}
                aria-pressed={findWholeWord}
                onClick={() => {
                  setFindWholeWord((v) => !v);
                  findInputRef.current?.focus();
                }}
                title="全词匹配 (Alt+W)"
              >
                Ab
              </button>
            </div>
          </div>

          <span
            className={`code-find-count input-mono${
              findQuery && findMatches.length === 0 ? " is-empty" : ""
            }`}
            aria-live="polite"
          >
            {!findQuery
              ? ""
              : findMatches.length === 0
                ? "无结果"
                : `${activeFindIndex + 1} / ${findMatches.length}${findResult.truncated ? "+" : ""}`}
          </span>

          <div className="code-find-nav" role="group" aria-label="切换查找结果">
            <button
              type="button"
              className="code-find-btn"
              disabled={findMatches.length === 0}
              onClick={() => stepFindMatch(-1)}
              title="上一个匹配 (↑ / Shift+Enter / Shift+F3)"
              aria-label="上一个匹配"
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="code-find-btn"
              disabled={findMatches.length === 0}
              onClick={() => stepFindMatch(1)}
              title="下一个匹配 (↓ / Enter / F3)"
              aria-label="下一个匹配"
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="code-find-btn"
              onClick={closeFind}
              title="关闭查找 (Esc)"
              aria-label="关闭查找"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {sortedHitLines.length > 0 && displayedFile && (
        <div className="code-hit-bar" role="region" aria-label="文件内搜索命中导航">
          <div className="code-hit-info">
            <Search size={13} />
            <span className="code-hit-count">
              {sortedHitLines.length > 1
                ? `搜索命中 ${activeHitIndex + 1} / ${sortedHitLines.length}`
                : "本文件命中 1 处"}
            </span>
            {searchQuery && (
              <mark className="code-hit-query" title={`搜索关键词：${searchQuery}`}>
                {searchQuery}
              </mark>
            )}
            {activeHitLine !== undefined && (
              <span className="code-hit-ln-badge">L{activeHitLine}</span>
            )}
          </div>
          {sortedHitLines.length > 1 && (
            <div className="code-hit-nav" role="group" aria-label="切换命中行">
              <button
                type="button"
                className="code-hit-btn"
                onClick={() => jumpToHitOffset(-1)}
                title="跳转到上一处命中"
              >
                <ChevronUp size={13} />
                <span>上一处</span>
              </button>
              <button
                type="button"
                className="code-hit-btn"
                onClick={() => jumpToHitOffset(1)}
                title="跳转到下一处命中"
              >
                <span>下一处</span>
                <ChevronDown size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      {isInspectingOtherFile && activeStep?.primaryFile && (
        <div className="code-return">
          <button type="button" className="btn btn-sm" onClick={onResetToStepFile}>
            <CornerUpLeft size={12} />
            回到第 #{activeStep.index + 1} 步 · {basename(activeStep.primaryFile)}
          </button>
        </div>
      )}

      {isViewingStepPrimary && activeStep?.narrator.focusHint && (
        <div className="code-callout">
          <Lightbulb size={14} />
          <span>{activeStep.narrator.focusHint}</span>
        </div>
      )}

      {showDiff && activeFileDiff ? (
        <>
          <div className="code-diff-banner">
            <ChangeKindTag kind={activeFileDiff.changeKind} />
            <DiffCounts additions={activeFileDiff.additions} deletions={activeFileDiff.deletions} />
            <span>{activeFileDiff.hunks.length} 个改动片段</span>
            {activeFileDiff.truncated && <span className="code-diff-truncated">仅展示部分改动</span>}
            <DiffLayoutToggle layout={diffLayout} onChange={setDiffLayout} />
            {stepEditDiff && stepEditDiff.files.length > 1 && (
              <div className="code-diff-files" role="group" aria-label="本步改动的文件">
                {stepEditDiff.files.map((file) => (
                  <button
                    key={file.filePath}
                    type="button"
                    title={file.filePath}
                    aria-label={file.filePath}
                    aria-pressed={file === activeFileDiff}
                    onClick={() => onSelectFile(file.filePath)}
                  >
                    {basename(file.filePath)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div
            key={JSON.stringify([stepKey, activeFileDiff.filePath])}
            className="code-diff-scroll"
            ref={diffReader}
            tabIndex={0}
            aria-label="本步改动"
            onMouseDown={() => {
              isPointerSelectingRef.current = true;
              setSelectionPrompt(null);
            }}
            onMouseUp={inspectSelection}
            onDoubleClick={inspectSelection}
            onKeyUp={(e) => {
              if (e.key !== "Escape") inspectSelection();
            }}
            onScroll={() => setSelectionPrompt(null)}
          >
            <UnifiedDiff
              file={activeFileDiff}
              targetLine={diffTargetLine}
              targetEndLine={diffTargetEndLine}
              layout={diffLayout}
              matches={findMatches}
              activeMatch={activeFindMatch}
              selectionBoxesByCell={diffSelectionBoxesByCell}
            />
          </div>
        </>
      ) : loadingFile ? (
        <div className="code-placeholder" role="status">
          正在读取源码…
        </div>
      ) : !fileContent || !tokenizedLines.length ? (
        <div className="code-placeholder">
          {displayedFile
            ? fileContent
              ? "此文件为空。"
              : "无法读取此文件。"
            : graph
              ? "当前仓库没有可显示的代码文件。"
              : "选择一个本地仓库以查看代码。"}
        </div>
      ) : (
        <div className="code-scroll-shell">
          <div
            className={`code-scroll${isWideFocus ? " is-wide-focus" : ""}${
              defModActive && graph ? " is-def-mod" : ""
            }`}
            ref={reader}
            tabIndex={0}
            aria-label={`源码 ${displayedFile}`}
            onClick={handleCtrlClickDefinition}
            onScroll={(e) => {
              if (selectionPrompt) setSelectionPrompt(null);
              if (definitionPicker) setDefinitionPicker(null);
              const target = e.currentTarget;
              const nextTop = target.scrollTop;
              const nextHeight = target.clientHeight || 600;
              const atEdge =
                nextTop <= CODE_TOP_PAD ||
                nextTop + nextHeight >= target.scrollHeight - LINE_HEIGHT;
              setScrollState((prev) =>
                !atEdge &&
                Math.abs(nextTop - prev.scrollTop) < LINE_HEIGHT * 6 &&
                nextHeight === prev.height
                  ? prev
                  : prev.scrollTop === nextTop && prev.height === nextHeight
                    ? prev
                    : { scrollTop: nextTop, height: nextHeight }
              );
            }}
            onMouseDown={(e) => {
              if (e.ctrlKey || e.metaKey) return;
              isPointerSelectingRef.current = true;
              setSelectionPrompt(null);
            }}
            onMouseUp={inspectSelection}
            onDoubleClick={inspectSelection}
            onKeyUp={(e) => {
              if (e.key !== "Escape") inspectSelection();
            }}
          >
          <div className="code-lines-stage">
            {focusSweep && (
              <div
                key={`sweep-${focusSweep.id}`}
                className={`code-focus-sweep${
                  focusSweep.variant === "hit"
                    ? " is-hit"
                    : focusSweep.variant === "narrow"
                      ? " is-narrow"
                      : ""
                }`}
                style={{
                  top: (focusSweep.startLine - 1) * LINE_HEIGHT,
                  height: (focusSweep.endLine - focusSweep.startLine + 1) * LINE_HEIGHT
                }}
                onAnimationEnd={() =>
                  setFocusSweep((cur) => (cur?.id === focusSweep.id ? null : cur))
                }
                aria-hidden="true"
              />
            )}
            {isVirtualized && visibleStart > 0 && (
              <div style={{ height: visibleStart * LINE_HEIGHT }} aria-hidden="true" />
            )}
            {renderedLines.map((tokens, idx) => {
            const ln = visibleStart + idx + 1;
            const inFocus =
              targetRange !== undefined &&
              ln >= targetRange.startLine &&
              ln <= targetRange.endLine;
            const focusStart = inFocus && ln === targetRange!.startLine;
            const focusEnd = inFocus && ln === targetRange!.endLine;
            const isHit = hitLines.has(ln);
            const isActiveHit = isHit && ln === activeHitLine;
            const bridgeBookmark = bridgeBookmarkByLine.get(ln);
            const hoverStart = activeTermTarget?.line;
            const hoverEnd = activeTermTarget?.endLine ?? activeTermTarget?.line;
            const inHoverRange =
              hoverStart !== undefined &&
              hoverEnd !== undefined &&
              ln >= hoverStart &&
              ln <= hoverEnd;
            const isHoverTargetLine = hoverStart !== undefined && ln === hoverStart;
            const inHoverContext =
              hoverStart !== undefined &&
              hoverEnd !== undefined &&
              ln >= hoverStart - 2 &&
              ln <= hoverEnd + 2;
            const isFindMatchLine = findOpen && findMatchLines.has(ln);
            const isActiveFindLine = findOpen && activeFindMatch?.line === ln;
            const isSelectionOccLine = selectionOccurrenceLines.has(ln);
            const reviewKind = fileReviewState.coveredKind.get(ln);
            const lineReviews = fileReviewState.byStartLine.get(ln);
            const dim =
              focusMode &&
              anchorLine !== undefined &&
              !inFocus &&
              !isHit &&
              !isFindMatchLine &&
              !isSelectionOccLine &&
              !bridgeBookmark &&
              !reviewKind &&
              !inHoverContext &&
              Math.abs(ln - anchorLine) > 4;
            const hoverHighlighted =
              tokens.length > 0 && inHoverRange && activeTermTarget?.term
                ? highlightSyntaxTokens(tokens, activeTermTarget.term, false, true)
                : null;
            const hasHoverWordMatch = Boolean(hoverHighlighted?.some((tok) => tok.match));
            const searchHighlighted =
              !hasHoverWordMatch &&
              tokens.length > 0 &&
              searchQuery &&
              (isHit || allowSecondaryInlineMatch)
                ? highlightSyntaxTokens(
                    tokens,
                    searchQuery,
                    isHit ? searchContext.allowWhitespaceFallback : false
                  )
                : null;

            return (
              <div
                key={ln}
                data-line={ln}
                ref={ln === anchorLine ? anchor : undefined}
                className={`code-line${inFocus ? " focus" : ""}${
                  focusStart ? " focus-start" : ""
                }${focusEnd ? " focus-end" : ""}${
                  isHit ? " hit-line" : ""
                }${isActiveHit ? " hit-active" : ""}${inHoverRange ? " hover-range" : ""}${
                  isHoverTargetLine ? " hover-target" : ""
                }${isActiveFindLine ? " find-active-line" : ""}${
                  bridgeBookmark ? " bridge-line" : ""
                }${reviewKind ? ` has-review is-review-${reviewKind}` : ""}${
                  lineReviews?.length ? " has-review-flag" : ""
                }${dim ? " dim" : ""}`}
              >
                <span className="code-ln" aria-hidden="true">
                  {ln}
                </span>
                {lineReviews && lineReviews.length > 0 && (
                  <button
                    type="button"
                    className={`code-review-gutter-pill is-${reviewKind ?? lineReviews[0].kind}${
                      bridgeBookmark ? " is-beside-bridge" : ""
                    }`}
                    onClick={() => onOpenReviewQueue?.()}
                    title={lineReviews
                      .map((r) => `[${REVIEW_KIND_LABELS[r.kind]}] L${r.startLine}${r.endLine > r.startLine ? `–${r.endLine}` : ""}: ${r.comment}`)
                      .join("\n")}
                    aria-label={`查看第 ${ln} 行的 ${lineReviews.length} 条 Review 批注`}
                  >
                    <Flag size={10} />
                    {lineReviews.length > 1 && <span>{lineReviews.length}</span>}
                  </button>
                )}
                {bridgeBookmark && (
                  <button
                    type="button"
                    className="code-bridge-pill"
                    onClick={() => onSelectStep(bridgeBookmark.nextStepIndex)}
                    title={`关键接线 · 引出 #${bridgeBookmark.nextStepIndex + 1} ${bridgeBookmark.nextLabel}\n${bridgeBookmark.snippet}`}
                    aria-label={`关键接线，跳转到第 ${bridgeBookmark.nextStepIndex + 1} 步`}
                  >
                    → #{bridgeBookmark.nextStepIndex + 1}
                  </button>
                )}
                <span className="code-src">
                  {tokens.length === 0
                    ? " "
                    : hasHoverWordMatch && hoverHighlighted
                      ? hoverHighlighted.map((tok, tokIdx) =>
                          tok.match ? (
                            <mark key={tokIdx} className="code-hover-mark">
                              {tok.text}
                            </mark>
                          ) : tok.kind === "plain" ? (
                            tok.text
                          ) : (
                            <span key={tokIdx} className={`tok-${tok.kind}`}>
                              {tok.text}
                            </span>
                          )
                        )
                      : searchHighlighted
                        ? searchHighlighted.map((tok, tokIdx) =>
                            tok.match ? (
                              <mark
                                key={tokIdx}
                                className={`code-match-mark${
                                  isActiveHit || inFocus
                                    ? " is-active"
                                    : isHit
                                      ? ""
                                      : " is-secondary"
                                }`}
                              >
                                {tok.text}
                              </mark>
                            ) : tok.kind === "plain" ? (
                              tok.text
                            ) : (
                              <span key={tokIdx} className={`tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            )
                          )
                        : tokens.map((tok, tokIdx) =>
                            tok.kind === "plain" ? (
                              tok.text
                            ) : (
                              <span key={tokIdx} className={`tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            )
                          )}
                </span>
                {selectionBoxesByLine.get(ln)?.map((box, boxIdx) => (
                  <span
                    key={`sel-occ-${boxIdx}`}
                    className={`code-sel-occ${box.active ? " is-active" : ""}`}
                    aria-hidden="true"
                    style={{ left: box.left, width: box.width }}
                  />
                ))}
                {findBoxesByLine.get(ln)?.map((box, boxIdx) => (
                  <span
                    key={`find-occ-${boxIdx}`}
                    className={`code-find-occ${box.active ? " is-active" : ""}`}
                    aria-hidden="true"
                    style={{ left: box.left, width: box.width }}
                  />
                ))}
              </div>
            );
          })}
            {isVirtualized && visibleEnd < tokenizedLines.length && (
              <div
                style={{ height: (tokenizedLines.length - visibleEnd) * LINE_HEIGHT }}
                aria-hidden="true"
              />
            )}
          </div>
        </div>
          {tokenizedLines.length > 0 && (
            <CodeOverviewRuler
              totalLines={tokenizedLines.length}
              markers={overviewMarkers}
              viewportTopPct={viewportTopPct}
              viewportHeightPct={viewportHeightPct}
              onJumpToLine={jumpToSourceLine}
              onSelectStep={onSelectStep}
            />
          )}
        </div>
      )}

      {!showDiff && selectionOccurrence && allSelectionOccurrences.matches.length >= 2 && (
        <div
          className={`code-sel-occ-nav${touchingSteps.length > 0 ? " has-step-links" : ""}`}
          role="group"
          aria-label="选中变量出现位置导航"
          onMouseDown={(e) => e.preventDefault()}
        >
          <span
            className="code-sel-occ-term input-mono"
            title={selectionOccurrence.term}
          >
            {selectionOccurrence.term}
          </span>
          <span
            className="code-sel-occ-badge input-mono"
            title={`"${selectionOccurrence.term}" 在当前文件共出现 ${allSelectionOccurrences.matches.length}${allSelectionOccurrences.truncated ? "+" : ""} 处`}
          >
            {activeOccIndex >= 0 ? `${activeOccIndex + 1}/` : ""}
            {allSelectionOccurrences.matches.length}
            {allSelectionOccurrences.truncated ? "+" : ""} 处
          </span>
          <button
            type="button"
            className="code-sel-occ-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => stepSelectionOccurrence(-1)}
            title="上一个相同变量 (Alt+↑ / Shift+F3)"
            aria-label="上一个相同变量"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="code-sel-occ-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => stepSelectionOccurrence(1)}
            title="下一个相同变量 (Alt+↓ / F3)"
            aria-label="下一个相同变量"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="code-sel-occ-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              explicitClearPendingRef.current = true;
              pinnedOccurrenceByStepRef.current = false;
              setSelectionOccurrence(null);
              setSelectionPrompt(null);
              setSelectionNativeActive(false);
              setActiveOccIndex(-1);
              window.getSelection()?.removeAllRanges();
            }}
            title="清除高亮 (Esc)"
            aria-label="清除同名变量高亮"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {selectionPrompt && displayedFile && (onAskSelection || onSendToNarrator || onAddReviewAnnotation || selectionDefinitions.length > 0) && (
        <div
          className="code-selection-actions"
          style={{ top: selectionPrompt.top, left: selectionPrompt.left }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {selectionDefinitions.length > 0 && (
            <>
              <button
                type="button"
                className="code-selection-ask-pill is-definition"
                onClick={() => {
                  triggerDefinitionJump(
                    selectionPrompt.selectedText.trim(),
                    selectionDefinitions,
                    { top: selectionPrompt.top + 34, left: selectionPrompt.left }
                  );
                }}
                title={
                  selectionDefinitions.length === 1
                    ? `跳转到定义 ${selectionDefinitions[0].file}:${selectionDefinitions[0].line}（或按住 Ctrl/Cmd 点击符号）`
                    : `找到 ${selectionDefinitions.length} 处同名定义，点击选择跳转`
                }
              >
                <Navigation size={12} />
                <span>
                  跳定义
                  {selectionDefinitions.length > 1 ? ` (${selectionDefinitions.length})` : ""}
                </span>
              </button>
              <button
                type="button"
                className="code-selection-ask-pill is-secondary"
                onClick={() => {
                  const first = selectionDefinitions[0];
                  setCallHierarchyTarget({ file: first.file, symbol: first.symbolName });
                  setSelectionPrompt(null);
                }}
                title={`追踪 ${selectionDefinitions[0].symbolName} 的上下游调用链`}
              >
                <GitBranch size={12} />
                <span>调用链</span>
              </button>
            </>
          )}
          {onAskSelection && (
            <button
              type="button"
              className="code-selection-ask-pill"
              onClick={() => {
                onAskSelection({
                  relPath: displayedFile,
                  startLine: selectionPrompt.startLine,
                  endLine: selectionPrompt.endLine,
                  selectedText: selectionPrompt.selectedText
                });
                explicitClearPendingRef.current = true;
                pinnedOccurrenceByStepRef.current = false;
                setSelectionPrompt(null);
                setSelectionOccurrence(null);
                setSelectionNativeActive(false);
                setActiveOccIndex(-1);
                window.getSelection()?.removeAllRanges();
              }}
            >
              <Sparkles size={12} />
              <span>
                {showDiff ? "追问选区" : "问拆解助手"} L{selectionPrompt.startLine}
                {selectionPrompt.endLine > selectionPrompt.startLine
                  ? `–${selectionPrompt.endLine}`
                  : ""}
              </span>
            </button>
          )}
          {onSendToNarrator && (
            <button
              type="button"
              className="code-selection-ask-pill is-secondary"
              onClick={() => {
                onSendToNarrator({
                  relPath: displayedFile,
                  startLine: selectionPrompt.startLine,
                  endLine: selectionPrompt.endLine,
                  text: selectionPrompt.selectedText
                });
                explicitClearPendingRef.current = true;
                pinnedOccurrenceByStepRef.current = false;
                setSelectionPrompt(null);
                setSelectionOccurrence(null);
                setSelectionNativeActive(false);
                setActiveOccIndex(-1);
                window.getSelection()?.removeAllRanges();
              }}
              title="仅将该选区加入拆解对话输入框附件，稍后再补充问题"
            >
              <Paperclip size={12} />
              <span>
                {showDiff ? "发送到拆解" : "放入拆解"} L{selectionPrompt.startLine}
                {selectionPrompt.endLine > selectionPrompt.startLine
                  ? `–${selectionPrompt.endLine}`
                  : ""}
              </span>
            </button>
          )}
          {onAddReviewAnnotation && (
            <button
              type="button"
              className="code-selection-ask-pill is-review"
              onClick={() => {
                setReviewDraft({
                  file: displayedFile,
                  startLine: selectionPrompt.startLine,
                  endLine: selectionPrompt.endLine,
                  codeSnippet: selectionPrompt.selectedText.slice(0, 1200),
                  kind: "risk",
                  comment: "",
                  top: Math.max(48, selectionPrompt.top + 36),
                  left: Math.max(12, Math.min(selectionPrompt.left, 320))
                });
                setSelectionPrompt(null);
              }}
              title="对选中代码添加 Review 批注，稍后一键生成结构化 Fix Prompt 回写给 Agent"
            >
              <Flag size={12} />
              <span>批注</span>
            </button>
          )}
        </div>
      )}

      {reviewDraft && onAddReviewAnnotation && (
        <div
          className="code-review-composer"
          style={{ top: reviewDraft.top, left: reviewDraft.left }}
          role="dialog"
          aria-label="添加行内 Review 批注"
        >
          <div className="code-review-composer-head">
            <span className="code-review-composer-loc input-mono">
              {reviewDraft.file.split("/").pop()}:L{reviewDraft.startLine}
              {reviewDraft.endLine > reviewDraft.startLine ? `–${reviewDraft.endLine}` : ""}
            </span>
            <div className="code-review-kind-pills">
              {([
                ["bug", "缺陷"],
                ["risk", "风险"],
                ["suggestion", "建议"],
                ["question", "疑问"]
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`code-review-kind-pill is-${k} ${reviewDraft.kind === k ? "is-active" : ""}`}
                  onClick={() => setReviewDraft((prev) => (prev ? { ...prev, kind: k } : prev))}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="code-review-close"
              onClick={() => setReviewDraft(null)}
              aria-label="取消批注"
            >
              <X size={13} />
            </button>
          </div>
          <textarea
            className="code-review-textarea"
            rows={3}
            autoFocus
            placeholder="写下问题原因或期望修复方式（Ctrl+Enter 保存）…"
            value={reviewDraft.comment}
            onChange={(e) =>
              setReviewDraft((prev) => (prev ? { ...prev, comment: e.target.value } : prev))
            }
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && reviewDraft.comment.trim() && !savingReview) {
                e.preventDefault();
                setSavingReview(true);
                void Promise.resolve(
                  onAddReviewAnnotation({
                    file: reviewDraft.file,
                    startLine: reviewDraft.startLine,
                    endLine: reviewDraft.endLine,
                    kind: reviewDraft.kind,
                    comment: reviewDraft.comment.trim(),
                    codeSnippet: reviewDraft.codeSnippet,
                    stepIndex: activeStep?.index
                  })
                ).finally(() => {
                  setSavingReview(false);
                  setReviewDraft(null);
                });
              } else if (e.key === "Escape") {
                e.preventDefault();
                setReviewDraft(null);
              }
            }}
          />
          <div className="code-review-composer-foot">
            <span className="code-review-hint">保存后可在顶部「Review 清单」一键生成 Fix Prompt</span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!reviewDraft.comment.trim() || savingReview}
              onClick={() => {
                if (!reviewDraft.comment.trim() || savingReview) return;
                setSavingReview(true);
                void Promise.resolve(
                  onAddReviewAnnotation({
                    file: reviewDraft.file,
                    startLine: reviewDraft.startLine,
                    endLine: reviewDraft.endLine,
                    kind: reviewDraft.kind,
                    comment: reviewDraft.comment.trim(),
                    codeSnippet: reviewDraft.codeSnippet,
                    stepIndex: activeStep?.index
                  })
                ).finally(() => {
                  setSavingReview(false);
                  setReviewDraft(null);
                });
              }}
            >
              保存批注
            </button>
          </div>
        </div>
      )}

      {definitionPicker && (
        <div
          className="code-def-popover"
          role="dialog"
          aria-label={`选择 ${definitionPicker.symbolName} 的定义位置`}
          style={{ top: definitionPicker.top, left: definitionPicker.left }}
        >
          <div className="code-def-popover-head">
            <span className="code-def-popover-title input-mono">
              {definitionPicker.symbolName}
            </span>
            <span className="code-def-popover-meta">
              {definitionPicker.candidates.length} 处定义
            </span>
            <button
              type="button"
              className="btn-icon"
              onClick={() => setDefinitionPicker(null)}
              aria-label="关闭定义选择"
            >
              <X size={12} />
            </button>
          </div>
          <div className="code-def-popover-list">
            {definitionPicker.candidates.map((cand) => {
              const relLabel =
                cand.relation === "imported"
                  ? "直接依赖"
                  : cand.relation === "same-file"
                    ? "同文件"
                    : cand.relation === "session"
                      ? `本会话 #${cand.visitedSteps[0] + 1}`
                      : cand.relation === "noise"
                        ? "测试/外围"
                        : "工作区";
              return (
                <button
                  key={`${cand.file}:${cand.line}:${cand.kind}`}
                  type="button"
                  className={`code-def-item${cand.relation === "noise" ? " is-noise" : ""}`}
                  onClick={() => {
                    setDefinitionPicker(null);
                    setSelectionPrompt(null);
                    onSelectFile(cand.file, cand.line);
                  }}
                >
                  <span className={`sym-kind kind-${cand.kind}`}>
                    {SYMBOL_KIND_SHORT[cand.kind]}
                  </span>
                  <span className="code-def-path input-mono">
                    {cand.file}:{cand.line}
                  </span>
                  <span className={`code-def-badge is-${cand.relation}`}>{relLabel}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {callHierarchyTarget && graph && (
        <CallHierarchyPanel
          graph={graph}
          target={callHierarchyTarget}
          onSelectLocation={(file, line) => onSelectFile(file, line)}
          onFocusSymbol={(file, symbol) => setCallHierarchyTarget({ file, symbol })}
          onClose={() => setCallHierarchyTarget(null)}
        />
      )}

      {touchingSteps.length > 0 && (
        <div className="code-step-links" role="group" aria-label="触及此文件的步骤">
          <span>相关步骤</span>
          {touchingSteps.map(({ step, index }) => {
            const rangeText =
              step.actionKind === "read" &&
              step.primaryFile === displayedFile &&
              step.focusRange
                ? step.focusRange.endLine > step.focusRange.startLine
                  ? ` L${step.focusRange.startLine}–${step.focusRange.endLine}`
                  : ` L${step.focusRange.startLine}`
                : "";
            return (
              <button
                key={step.id}
                type="button"
                className="btn btn-sm"
                title={
                  rangeText
                    ? `#${index + 1} (${rangeText.trim()}) · ${step.narrator.title}`
                    : step.narrator.title
                }
                aria-label={`跳转到第 ${index + 1} 步${rangeText ? `（${rangeText.trim()}）` : ""}`}
                aria-current={index === session?.activeStepIndex ? "step" : undefined}
                onClick={() => onSelectStep(index)}
              >
                #{index + 1}
                {rangeText && <span className="code-step-link-range input-mono">{rangeText}</span>}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
});
