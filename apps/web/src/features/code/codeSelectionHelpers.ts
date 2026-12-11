import {
  buildSelectionOccurrenceQuery,
  type HighlightInterval,
  type SelectionOccurrenceQuery
} from "../../lib/stepPresentation.js";
import type { DiffSelectionBoxRect } from "../../components/UnifiedDiff.js";

export interface ActiveSelectionOccurrence extends SelectionOccurrenceQuery {
  sourceDiffKey?: string;
}

export interface SelectionBoxRect extends DiffSelectionBoxRect {}

export interface FindBoxRect extends SelectionBoxRect {
  active: boolean;
}

export function findLineNumber(node: Node | null): number | null {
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

export function getTextOffsetInElement(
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

export function resolveDiffSelection(pane: HTMLElement, range: Range) {
  const selected: Array<{ number: number; text: string }> = [];
  const seen = new Set<string>();
  for (const code of pane.querySelectorAll<HTMLElement>("[data-diff-line] > .code-diff-text")) {
    if (!range.intersectsNode(code)) continue;
    const data = code.parentElement?.dataset;
    if (!data) continue;
    const number = Number(
      data.diffSide === "old" || data.diffSign === "-" ? data.diffOldLine : data.diffNewLine
    );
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

export function isSameSelectionOccurrence(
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

export function resolveEndpointLine(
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

export function resolveOffsetInSource(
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

export function resolveSourceSelection(
  pane: HTMLElement,
  range: Range
): {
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

export function findDiffCell(node: Node | null): HTMLElement | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.diffLine) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

export function resolveDiffSelectionOccurrence(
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

export function measureTextIntervals(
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
