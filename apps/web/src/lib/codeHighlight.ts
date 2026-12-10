import { dedupeStrings, isIdentChar } from "./textHelpers.js";

export interface HighlightInterval {
  start: number;
  end: number;
}

export interface SelectionOccurrenceQuery {
  term: string;
  wholeWord: boolean;
  sourceLine: number;
  sourceStart: number;
  sourceEnd: number;
}

export interface FileFindMatch {
  /** 1-based line number */
  line: number;
  /** 0-based start column */
  start: number;
  /** 0-based end column */
  end: number;
}

export interface FileFindOptions {
  matchCase?: boolean;
  wholeWord?: boolean;
  maxMatches?: number;
}

export interface FileFindResult {
  matches: FileFindMatch[];
  truncated: boolean;
}

const DEFAULT_MAX_FIND_MATCHES = 2000;

/**
 * Find literal occurrences across all lines of a code file for in-viewer Ctrl+F search.
 * Works across virtualized files without dynamic RegExp compilation.
 */
export function findAllMatchesInLines(
  lines: readonly string[],
  query: string,
  options: FileFindOptions = {}
): FileFindResult {
  if (!query || !lines.length) {
    return { matches: [], truncated: false };
  }
  const matchCase = Boolean(options.matchCase);
  const wholeWord = Boolean(options.wholeWord);
  const maxMatches = options.maxMatches ?? DEFAULT_MAX_FIND_MATCHES;
  const needle = matchCase ? query : query.toLowerCase();
  const needleLen = needle.length;
  const matches: FileFindMatch[] = [];
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || rawLine.length < needleLen) continue;
    const haystack = matchCase ? rawLine : rawLine.toLowerCase();
    let cursor = 0;
    while (cursor <= haystack.length - needleLen) {
      const idx = haystack.indexOf(needle, cursor);
      if (idx < 0) break;
      const end = idx + needleLen;
      let valid = true;
      if (wholeWord) {
        const left = idx > 0 ? rawLine[idx - 1] : undefined;
        const right = end < rawLine.length ? rawLine[end] : undefined;
        if (isIdentChar(left) || isIdentChar(right)) {
          valid = false;
        }
      }
      if (valid) {
        if (matches.length >= maxMatches) {
          truncated = true;
          return { matches, truncated };
        }
        matches.push({ line: i + 1, start: idx, end });
        cursor = end;
      } else {
        cursor = idx + 1;
      }
    }
  }

  return { matches, truncated };
}

const IDENT_ONLY_RE = /^[A-Za-z0-9_$]+$/;
const WORD_LIKE_RE = /^[\u4e00-\u9fffA-Za-z0-9_$]+$/;

/**
 * Derive a VS Code-style selection occurrence query from a single-line code selection.
 * Returns null for empty, multi-line, whitespace-only, overly long, or trivial punctuation selections.
 */
export function buildSelectionOccurrenceQuery(
  rawSelectedText: string,
  lineText: string,
  sourceLine: number,
  rawStartCol: number,
  rawEndCol: number
): SelectionOccurrenceQuery | null {
  if (!rawSelectedText) return null;
  const leadLen = (/^[ \t\r\n]+/.exec(rawSelectedText)?.[0].length) ?? 0;
  const trailLen = (/[ \t\r\n]+$/.exec(rawSelectedText)?.[0].length) ?? 0;
  const term = rawSelectedText.slice(
    leadLen,
    Math.max(leadLen, rawSelectedText.length - trailLen)
  );
  if (!term || /[\r\n]/.test(term) || term.length > 120) return null;

  const startCol = Math.min(rawStartCol, rawEndCol);
  const endCol = Math.max(rawStartCol, rawEndCol);
  const sourceStart = Math.max(0, startCol + leadLen);
  const sourceEnd =
    lineText.slice(sourceStart, sourceStart + term.length) === term
      ? sourceStart + term.length
      : Math.max(sourceStart, endCol - trailLen);
  const isIdentTerm = IDENT_ONLY_RE.test(term);
  const isWordLike = isIdentTerm || WORD_LIKE_RE.test(term);

  const leftChar = sourceStart > 0 ? lineText[sourceStart - 1] : undefined;
  const rightChar = sourceEnd < lineText.length ? lineText[sourceEnd] : undefined;
  const isWholeWordBoundary = !isIdentChar(leftChar) && !isIdentChar(rightChar);

  if (term.length === 1) {
    if (!isWordLike || !isWholeWordBoundary) return null;
    return { term, wholeWord: isIdentTerm, sourceLine, sourceStart, sourceEnd };
  }

  return {
    term,
    wholeWord: isIdentTerm && isWholeWordBoundary,
    sourceLine,
    sourceStart,
    sourceEnd
  };
}

/**
 * Find all case-sensitive occurrences of the active selection query across the entire file.
 */
export function findAllSelectionOccurrencesInLines(
  lines: readonly string[],
  query: SelectionOccurrenceQuery | null,
  maxMatches = DEFAULT_MAX_FIND_MATCHES
): FileFindResult {
  if (!query || !query.term || !lines.length) {
    return { matches: [], truncated: false };
  }
  return findAllMatchesInLines(lines, query.term, {
    matchCase: true,
    wholeWord: query.wholeWord,
    maxMatches
  });
}

/**
 * Find case-sensitive selection occurrence spans on a line, optionally excluding the active
 * selection span itself and any higher-priority intervals (pinned/hovered keyword or search marks).
 */
export function findSelectionOccurrenceIntervals(
  lineText: string,
  lineNumber: number,
  query: SelectionOccurrenceQuery | null,
  blockedIntervals: readonly HighlightInterval[] = [],
  excludeSource = true
): HighlightInterval[] {
  if (!query || !lineText || !query.term) return [];
  const term = query.term;
  const out: HighlightInterval[] = [];
  let cursor = 0;

  while (cursor <= lineText.length - term.length) {
    const idx = lineText.indexOf(term, cursor);
    if (idx < 0) break;
    const end = idx + term.length;

    let valid = true;
    if (query.wholeWord) {
      const left = idx > 0 ? lineText[idx - 1] : undefined;
      const right = end < lineText.length ? lineText[end] : undefined;
      if (isIdentChar(left) || isIdentChar(right)) {
        valid = false;
      }
    }

    if (
      valid &&
      excludeSource &&
      lineNumber === query.sourceLine &&
      idx < query.sourceEnd &&
      end > query.sourceStart
    ) {
      valid = false;
    }

    if (
      valid &&
      blockedIntervals.some((blocked) => blocked.start < end && blocked.end > idx)
    ) {
      valid = false;
    }

    if (valid) {
      out.push({ start: idx, end });
      cursor = end;
    } else {
      cursor = idx + 1;
    }
  }

  return out;
}

const REGEX_META_NO_PIPE = /[\\^$.*+?()[\]{}]/;

function findBoundedOccurrence(
  lower: string,
  term: string,
  fromIndex: number,
  wholeWord: boolean
): number {
  let idx = lower.indexOf(term, fromIndex);
  while (idx >= 0) {
    if (!wholeWord) return idx;
    const left = idx > 0 ? lower[idx - 1] : undefined;
    const right = idx + term.length < lower.length ? lower[idx + term.length] : undefined;
    if (!isIdentChar(left) && !isIdentChar(right)) {
      return idx;
    }
    idx = lower.indexOf(term, idx + 1);
  }
  return -1;
}

function collectLiteralIntervals(
  text: string,
  terms: string[],
  wholeWord = false
): HighlightInterval[] {
  const lower = text.toLowerCase();
  const intervals: HighlightInterval[] = [];
  const cleanTerms = dedupeStrings(
    terms
      .map((term) => term.trim().toLowerCase())
      .filter((term) => term.length > 0)
  ).sort((a, b) => b.length - a.length);

  if (!cleanTerms.length) return intervals;

  let cursor = 0;
  while (cursor < lower.length) {
    let bestStart = -1;
    let bestLen = 0;
    for (const term of cleanTerms) {
      const idx = findBoundedOccurrence(lower, term, cursor, wholeWord);
      if (idx < 0) continue;
      if (
        bestStart < 0 ||
        idx < bestStart ||
        (idx === bestStart && term.length > bestLen)
      ) {
        bestStart = idx;
        bestLen = term.length;
      }
    }
    if (bestStart < 0 || bestLen <= 0) break;
    intervals.push({ start: bestStart, end: bestStart + bestLen });
    cursor = bestStart + bestLen;
  }

  return intervals;
}

/** Find non-overlapping case-insensitive literal match spans without dynamic RegExp. */
export function findHighlightIntervals(
  text: string,
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): HighlightInterval[] {
  const trimmed = query?.trim();
  if (!trimmed || !text) return [];

  const exact = collectLiteralIntervals(text, [trimmed], wholeWord);
  if (exact.length > 0) return exact;

  if (trimmed.includes("|") && !REGEX_META_NO_PIPE.test(trimmed)) {
    const branches = trimmed
      .split("|")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (branches.length > 1) {
      const alt = collectLiteralIntervals(text, branches, wholeWord);
      if (alt.length > 0) return alt;
    }
  }

  if (allowWhitespaceFallback && /\s/.test(trimmed)) {
    const words = trimmed
      .split(/\s+/)
      .map((word) => word.trim())
      .filter((word) => word.length >= 2);
    if (words.length > 1) {
      return collectLiteralIntervals(text, words, wholeWord);
    }
  }

  return [];
}

/** Split text into matched and unmatched literal substrings case-insensitively without dynamic RegExp. */
export function highlightQuerySegments(
  text: string,
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): Array<{ text: string; match: boolean }> {
  if (!text) return [{ text: "", match: false }];
  const intervals = findHighlightIntervals(text, query, allowWhitespaceFallback, wholeWord);
  if (!intervals.length) {
    return [{ text, match: false }];
  }
  const segments: Array<{ text: string; match: boolean }> = [];
  let cursor = 0;
  for (const span of intervals) {
    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start), match: false });
    }
    segments.push({ text: text.slice(span.start, span.end), match: true });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length ? segments : [{ text, match: false }];
}

/** Overlay search-query match spans onto syntax-highlighted tokens across token boundaries. */
export function highlightSyntaxTokens<T extends { kind: string; text: string }>(
  tokens: T[],
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): Array<{ kind: T["kind"]; text: string; match: boolean }> {
  if (!tokens.length) return [];
  if (!query?.trim()) {
    return tokens.map((tok) => ({ kind: tok.kind, text: tok.text, match: false }));
  }

  let fullLine = "";
  for (const tok of tokens) fullLine += tok.text;
  const intervals = findHighlightIntervals(
    fullLine,
    query,
    allowWhitespaceFallback,
    wholeWord
  );
  if (!intervals.length) {
    return tokens.map((tok) => ({ kind: tok.kind, text: tok.text, match: false }));
  }

  const out: Array<{ kind: T["kind"]; text: string; match: boolean }> = [];
  let intervalIdx = 0;
  let lineOffset = 0;

  for (const tok of tokens) {
    const tokStart = lineOffset;
    const tokEnd = lineOffset + tok.text.length;
    lineOffset = tokEnd;

    while (intervalIdx < intervals.length && intervals[intervalIdx].end <= tokStart) {
      intervalIdx++;
    }

    if (intervalIdx >= intervals.length || intervals[intervalIdx].start >= tokEnd) {
      out.push({ kind: tok.kind, text: tok.text, match: false });
      continue;
    }

    let localPos = tokStart;
    let scanIdx = intervalIdx;
    while (scanIdx < intervals.length && intervals[scanIdx].start < tokEnd) {
      const span = intervals[scanIdx];
      const matchStart = Math.max(localPos, span.start);
      const matchEnd = Math.min(tokEnd, span.end);
      if (matchStart > localPos) {
        out.push({
          kind: tok.kind,
          text: tok.text.slice(localPos - tokStart, matchStart - tokStart),
          match: false
        });
      }
      if (matchEnd > matchStart) {
        out.push({
          kind: tok.kind,
          text: tok.text.slice(matchStart - tokStart, matchEnd - tokStart),
          match: true
        });
      }
      localPos = matchEnd;
      if (span.end <= tokEnd) {
        scanIdx++;
      } else {
        break;
      }
    }
    intervalIdx = scanIdx;

    if (localPos < tokEnd) {
      out.push({
        kind: tok.kind,
        text: tok.text.slice(localPos - tokStart),
        match: false
      });
    }
  }

  return out;
}

export type CodeFindKeyAction =
  | { type: "step-find"; delta: 1 | -1 }
  | { type: "toggle-case" }
  | { type: "toggle-whole-word" }
  | { type: "close-find" }
  | { type: "step-selection"; delta: 1 | -1 };

export interface CodeFindKeyInput {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  findOpen: boolean;
  canFind: boolean;
  inFindBar: boolean;
  inFindInput: boolean;
  inCodePane: boolean;
  inViewer: boolean;
  inEditableOther: boolean;
  hasSelectionOccurrences: boolean;
  pickerOrSymbolOpen: boolean;
}

/** Resolve keyboard shortcuts for CodeViewer's in-file find bar and selection occurrence navigator. */
export function resolveCodeFindKeyAction(input: CodeFindKeyInput): CodeFindKeyAction | null {
  if (input.isComposing || input.keyCode === 229) return null;

  const lowerKey = input.key.toLowerCase();
  const noMods = !input.ctrlKey && !input.metaKey && !input.altKey && !input.shiftKey;
  const noCtrlMetaAlt = !input.ctrlKey && !input.metaKey && !input.altKey;
  const altOnly = input.altKey && !input.ctrlKey && !input.metaKey && !input.shiftKey;
  const ctrlOrMeta = (input.ctrlKey || input.metaKey) && !input.altKey;

  if (input.findOpen && input.canFind) {
    if (input.key === "Escape") {
      if (input.inFindBar) return { type: "close-find" };
      if (!input.pickerOrSymbolOpen && input.inViewer) return { type: "close-find" };
      return null;
    }

    if (input.inFindBar) {
      if (noMods && input.key === "ArrowDown") return { type: "step-find", delta: 1 };
      if (noMods && input.key === "ArrowUp") return { type: "step-find", delta: -1 };
      if (input.inFindInput && noCtrlMetaAlt && input.key === "Enter") {
        return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
      }
      if (altOnly && (input.code === "KeyC" || lowerKey === "c")) return { type: "toggle-case" };
      if (altOnly && (input.code === "KeyW" || lowerKey === "w")) return { type: "toggle-whole-word" };
    }

    if (noCtrlMetaAlt && input.key === "F3") {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (ctrlOrMeta && (input.code === "KeyG" || lowerKey === "g")) {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (
      altOnly &&
      (input.key === "ArrowDown" || input.key === "ArrowUp") &&
      (input.inFindBar || input.inViewer || !input.inEditableOther)
    ) {
      return { type: "step-find", delta: input.key === "ArrowDown" ? 1 : -1 };
    }
    if (input.inCodePane && noCtrlMetaAlt && input.key === "Enter") {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (input.inViewer && !input.inEditableOther && altOnly) {
      if (input.code === "KeyC" || lowerKey === "c") return { type: "toggle-case" };
      if (input.code === "KeyW" || lowerKey === "w") return { type: "toggle-whole-word" };
    }
    return null;
  }

  if (!input.findOpen && input.hasSelectionOccurrences && !input.inEditableOther && !input.pickerOrSymbolOpen) {
    if (noCtrlMetaAlt && input.key === "F3") {
      return { type: "step-selection", delta: input.shiftKey ? -1 : 1 };
    }
    if (altOnly && (input.key === "ArrowDown" || input.key === "ArrowUp")) {
      return { type: "step-selection", delta: input.key === "ArrowDown" ? 1 : -1 };
    }
  }

  return null;
}

export interface FocusSweepWindow {
  startLine: number;
  endLine: number;
}

/**
 * Clamp a code focus range to a bounded GPU-friendly overlay window so wide
 * reads (e.g. 180+ lines) animate as a single composited opacity layer without
 * exceeding GPU tile budgets or flashing scrolled-in lines later.
 */
export function computeFocusSweepWindow(
  range: { startLine: number; endLine: number } | undefined,
  totalLines: number,
  visibleStartLine: number,
  visibleEndLine: number,
  maxLines = 120
): FocusSweepWindow | null {
  if (!range || totalLines <= 0 || maxLines <= 0) return null;
  const start = Math.max(1, Math.min(totalLines, Math.floor(range.startLine)));
  const end = Math.max(start, Math.min(totalLines, Math.floor(range.endLine)));
  const span = end - start + 1;
  if (span <= maxLines) {
    return { startLine: start, endLine: end };
  }

  // If the viewport is already scrolled inside the range (past startLine), anchor near the visible top;
  // otherwise anchor at startLine where scrollTo positions the step focus.
  const clampedVisStart = Math.max(1, Math.min(totalLines, Math.floor(visibleStartLine)));
  const clampedVisEnd = Math.max(clampedVisStart, Math.min(totalLines, Math.floor(visibleEndLine)));
  const anchoredInside = clampedVisStart > start && clampedVisStart <= end;
  let winStart = anchoredInside ? clampedVisStart : start;
  let winEnd = Math.min(end, Math.max(winStart + maxLines - 1, Math.min(end, clampedVisEnd)));
  if (winEnd - winStart + 1 > maxLines) {
    winEnd = winStart + maxLines - 1;
  }
  if (winEnd - winStart + 1 < maxLines) {
    winStart = Math.max(start, winEnd - maxLines + 1);
  }
  return { startLine: winStart, endLine: winEnd };
}
