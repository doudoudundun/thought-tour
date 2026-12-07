import type { TourStep } from "@thought-tour/shared";

export interface TermMatch {
  line0: number;
  startCol: number;
  endCol: number;
}

export interface StepTermLink {
  label: string;
  line?: number;
}

const SENSITIVE_SEGMENT =
  /^(?:\.(?:git|dsh|claude|codex|gemini|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;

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
  return value.split("/").every((part) => part && part !== "." && part !== ".." && !SENSITIVE_SEGMENT.test(part));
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
