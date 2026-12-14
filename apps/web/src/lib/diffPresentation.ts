import {
  computeInlineWordDiff,
  renderStepEditDiffUnified,
  type InlineDiffSegment,
  type LanguageKind,
  type StepDiffLine,
  type StepEditDiff,
  type StepFileEditDiff,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import {
  findAllMatchesInLines,
  type FileFindMatch,
  type FileFindOptions
} from "./stepPresentation.js";
import { tokenizeDocumentCached, type SyntaxToken } from "./syntaxHighlight.js";

export type DiffLayout = "unified" | "split";

const DIFF_LANGUAGES: Record<string, LanguageKind> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python", go: "go", rs: "rust",
  kt: "kotlin", kts: "kotlin", java: "java", c: "c", h: "c",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", inl: "cpp", ipp: "cpp",
  cs: "csharp", swift: "swift", dart: "dart", php: "php", phtml: "php", rb: "ruby", rake: "ruby",
  json: "json", jsonc: "json", md: "markdown", mdx: "markdown",
  css: "css", html: "html", htm: "html", xml: "html", yml: "yaml", yaml: "yaml"
};

export function findMatchesInDiff(file: StepFileEditDiff, query: string, options: FileFindOptions = {}) {
  const lines = file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text));
  return findAllMatchesInLines(lines, query, { maxMatches: Infinity, ...options });
}

export function getDiffLanguage(filePath: string): LanguageKind {
  const extension = /\.([a-z0-9]+)$/i.exec(filePath)?.[1]?.toLowerCase() ?? "";
  return DIFF_LANGUAGES[extension] ?? "other";
}

export interface DiffLine {
  /** 1-based position within the file diff (positive for hunk lines, negative for expanded context). */
  id: number;
  line: StepDiffLine;
  oldTokens?: SyntaxToken[];
  newTokens?: SyntaxToken[];
  words?: InlineDiffSegment[];
  expanded?: boolean;
}

export type SplitDiffRow = [old: DiffLine | undefined, current: DiffLine | undefined];

export interface DiffContextGap {
  /** 0 = leading, 1..hunks.length-1 = between hunks, hunks.length = trailing */
  gapIndex: number;
  position: "leading" | "middle" | "trailing";
  oldStart: number;
  newStart: number;
  totalLines: number;
  sourceSide: "new" | "old";
}

export interface DiffGapExpansion {
  /** Lines expanded downward from the top of the gap (below the previous hunk). */
  top: number;
  /** Lines expanded upward from the bottom of the gap (above the next hunk). */
  bottom: number;
}

export function detectDiffSourceSide(
  file: StepFileEditDiff,
  sourceLines: readonly string[]
): "new" | "old" {
  if (file.changeKind === "create") return "new";
  let newMatches = 0;
  let oldMatches = 0;
  let checked = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (checked >= 40) break;
      if (line.newLine !== undefined && line.newLine >= 1 && line.newLine <= sourceLines.length) {
        if (sourceLines[line.newLine - 1] === line.text) newMatches++;
        checked++;
      }
      if (line.oldLine !== undefined && line.oldLine >= 1 && line.oldLine <= sourceLines.length) {
        if (sourceLines[line.oldLine - 1] === line.text) oldMatches++;
        checked++;
      }
    }
    if (checked >= 40) break;
  }
  return oldMatches > newMatches ? "old" : "new";
}

function getHunkLineBounds(hunk: StepFileEditDiff["hunks"][number]) {
  let minOld = Infinity;
  let maxOld = -Infinity;
  let minNew = Infinity;
  let maxNew = -Infinity;
  for (const line of hunk.lines) {
    if (line.oldLine !== undefined) {
      if (line.oldLine < minOld) minOld = line.oldLine;
      if (line.oldLine > maxOld) maxOld = line.oldLine;
    }
    if (line.newLine !== undefined) {
      if (line.newLine < minNew) minNew = line.newLine;
      if (line.newLine > maxNew) maxNew = line.newLine;
    }
  }
  const firstOld = Number.isFinite(minOld)
    ? minOld
    : hunk.oldLines > 0
      ? hunk.oldStart
      : hunk.oldStart + 1;
  const lastOld = Number.isFinite(maxOld)
    ? maxOld
    : hunk.oldLines > 0
      ? hunk.oldStart + hunk.oldLines - 1
      : hunk.oldStart;
  const firstNew = Number.isFinite(minNew)
    ? minNew
    : hunk.newLines > 0
      ? hunk.newStart
      : hunk.newStart + 1;
  const lastNew = Number.isFinite(maxNew)
    ? maxNew
    : hunk.newLines > 0
      ? hunk.newStart + hunk.newLines - 1
      : hunk.newStart;
  return { firstOld, lastOld, firstNew, lastNew };
}

/**
 * Computes expandable collapsed context gaps before the first hunk, between
 * adjacent hunks, and after the last hunk. When `sourceLines` is supplied,
 * validates bounds against the file length and auto-detects whether the local
 * file corresponds to the new or old side of the diff.
 */
export function computeDiffContextGaps(
  file: StepFileEditDiff,
  sourceLines?: readonly string[] | null
): Array<DiffContextGap | null> {
  const count = file.hunks.length;
  if (count === 0) return [];
  const hasSource = Boolean(sourceLines && sourceLines.length > 0);
  const sourceSide = hasSource && sourceLines ? detectDiffSourceSide(file, sourceLines) : "new";
  const bounds = file.hunks.map(getHunkLineBounds);
  const gaps: Array<DiffContextGap | null> = new Array(count + 1).fill(null);

  // Leading gap before hunk 0
  {
    const first = bounds[0];
    const oldCount = first.firstOld - 1;
    const newCount = first.firstNew - 1;
    if (oldCount > 0 && oldCount === newCount) {
      const sourceEnd = sourceSide === "new" ? newCount : oldCount;
      if (!hasSource || (sourceLines && sourceLines.length >= sourceEnd)) {
        gaps[0] = {
          gapIndex: 0,
          position: "leading",
          oldStart: 1,
          newStart: 1,
          totalLines: newCount,
          sourceSide
        };
      }
    }
  }

  // Middle gaps between hunk i-1 and hunk i
  for (let i = 1; i < count; i++) {
    const prev = bounds[i - 1];
    const cur = bounds[i];
    const oldStart = prev.lastOld + 1;
    const oldEnd = cur.firstOld - 1;
    const newStart = prev.lastNew + 1;
    const newEnd = cur.firstNew - 1;
    const oldCount = oldEnd - oldStart + 1;
    const newCount = newEnd - newStart + 1;
    if (oldCount > 0 && oldCount === newCount) {
      const sourceEnd = sourceSide === "new" ? newEnd : oldEnd;
      if (!hasSource || (sourceLines && sourceLines.length >= sourceEnd)) {
        gaps[i] = {
          gapIndex: i,
          position: "middle",
          oldStart,
          newStart,
          totalLines: newCount,
          sourceSide
        };
      }
    }
  }

  // Trailing gap after last hunk (requires sourceLines to know total file length)
  if (hasSource && sourceLines) {
    const last = bounds[count - 1];
    const oldStart = last.lastOld + 1;
    const newStart = last.lastNew + 1;
    const canExpandTail =
      sourceSide === "new" ? file.changeKind !== "delete" : file.changeKind !== "create";
    const sourceStart = sourceSide === "new" ? newStart : oldStart;
    const remaining = sourceLines.length - sourceStart + 1;
    if (canExpandTail && remaining > 0) {
      gaps[count] = {
        gapIndex: count,
        position: "trailing",
        oldStart,
        newStart,
        totalLines: remaining,
        sourceSide
      };
    }
  }

  return gaps;
}

export function buildExpandedGapLines(
  gap: DiffContextGap,
  offsetStart: number,
  offsetEnd: number,
  sourceLines: readonly string[],
  sourceTokens?: readonly SyntaxToken[][]
): DiffLine[] {
  const clampedStart = Math.max(0, Math.min(gap.totalLines, offsetStart));
  const clampedEnd = Math.max(clampedStart, Math.min(gap.totalLines, offsetEnd));
  const result: DiffLine[] = [];
  for (let offset = clampedStart; offset < clampedEnd; offset++) {
    const oldLine = gap.oldStart + offset;
    const newLine = gap.newStart + offset;
    const sourceIndex = (gap.sourceSide === "new" ? newLine : oldLine) - 1;
    const text = sourceLines[sourceIndex] ?? "";
    const tokens = sourceTokens?.[sourceIndex] ?? [{ kind: "plain" as const, text }];
    result.push({
      id: -((gap.gapIndex + 1) * 1_000_000 + offset + 1),
      line: {
        kind: "context",
        oldLine,
        newLine,
        text
      },
      oldTokens: tokens,
      newTokens: tokens,
      expanded: true
    });
  }
  return result;
}

export function prepareDiffHunks(file: StepFileEditDiff) {
  const language = getDiffLanguage(file.filePath);
  let nextId = 1;

  return file.hunks.map((hunk) => {
    const lines: DiffLine[] = hunk.lines.map((line) => ({ id: nextId++, line }));
    const oldLines = lines.filter(({ line }) => line.kind !== "add");
    const newLines = lines.filter(({ line }) => line.kind !== "del");
    const oldTokens = tokenizeDocumentCached(oldLines.map(({ line }) => line.text).join("\n"), language);
    const newTokens = tokenizeDocumentCached(newLines.map(({ line }) => line.text).join("\n"), language);
    oldLines.forEach((line, index) => { line.oldTokens = oldTokens[index]; });
    newLines.forEach((line, index) => { line.newTokens = newTokens[index]; });

    const pairs: SplitDiffRow[] = [];
    let index = 0;
    while (index < lines.length) {
      const current = lines[index];
      if (current.line.kind === "context") {
        pairs.push([current, current]);
        index++;
        continue;
      }

      const deleted: DiffLine[] = [];
      const added: DiffLine[] = [];
      while (index < lines.length && lines[index].line.kind !== "context") {
        const changed = lines[index++];
        (changed.line.kind === "del" ? deleted : added).push(changed);
      }
      for (let offset = 0; offset < Math.max(deleted.length, added.length); offset++) {
        const oldLine = deleted[offset];
        const newLine = added[offset];
        if (oldLine && newLine) {
          const { oldSegments, newSegments } = computeInlineWordDiff(oldLine.line.text, newLine.line.text);
          oldLine.words = oldSegments;
          newLine.words = newSegments;
        }
        pairs.push([oldLine, newLine]);
      }
    }
    return { hunk, lines, pairs };
  });
}

export type DiffFindMatch = FileFindMatch & { active: boolean };

export function overlayDiffTokens(
  tokens: readonly SyntaxToken[],
  words: readonly InlineDiffSegment[] = [],
  matches: readonly DiffFindMatch[] = []
) {
  const changed: Array<{ start: number; end: number }> = [];
  let wordEnd = 0;
  for (const word of words) {
    const start = wordEnd;
    wordEnd += word.text.length;
    if (word.changed) changed.push({ start, end: wordEnd });
  }

  const fragments: Array<SyntaxToken & { changed: boolean; match?: DiffFindMatch }> = [];
  let start = 0;
  let wordIndex = 0;
  let matchIndex = 0;
  for (const token of tokens) {
    const tokenStart = start;
    const tokenEnd = start + token.text.length;
    while (start < tokenEnd) {
      while (changed[wordIndex]?.end <= start) wordIndex++;
      while (matches[matchIndex]?.end <= start) matchIndex++;
      const word = changed[wordIndex];
      const match = matches[matchIndex];
      const inWord = Boolean(word && word.start <= start);
      const inMatch = match && match.start <= start ? match : undefined;
      const end = Math.min(
        tokenEnd,
        (inWord ? word?.end : word?.start) ?? tokenEnd,
        (inMatch ? match.end : match?.start) ?? tokenEnd
      );
      fragments.push({
        kind: token.kind,
        text: token.text.slice(start - tokenStart, end - tokenStart),
        changed: inWord,
        match: inMatch
      });
      start = end;
    }
  }
  return fragments;
}

export function buildWorkspaceGitDiffUrl(scope: WorkspaceGitDiffScope, ref?: string): string {
  const params = new URLSearchParams({ scope });
  if (scope === "ref" && ref?.trim()) {
    params.set("ref", ref.trim());
  }
  return `/api/workspace/git-diff?${params.toString()}`;
}

export function formatDiffAttachmentText(
  title: string,
  target: StepEditDiff | StepFileEditDiff,
  maxChars = 16_000
): string {
  const files = "files" in target ? target.files : [target];
  const additions = "files" in target ? target.totalAdditions : target.additions;
  const deletions = "files" in target ? target.totalDeletions : target.deletions;
  const header = `# ${title} (${files.length} 个文件, +${additions} / -${deletions})`;
  const body =
    "files" in target && target.unifiedDiff?.trim()
      ? target.unifiedDiff.trim().slice(0, maxChars)
      : renderStepEditDiffUnified({ files }, maxChars);
  return `${header}\n\n${body}`;
}
