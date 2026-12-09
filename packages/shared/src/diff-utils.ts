import type {
  FileChangeKind,
  SessionChangeSummary,
  SessionFileChangeSummary,
  StepDiffHunk,
  StepDiffLine,
  StepEditDiff,
  StepFileEditDiff,
  TourStep
} from "./types.js";

export interface InlineDiffSegment {
  text: string;
  changed: boolean;
}

export interface ComputeLineDiffOptions {
  /** 1-based starting line number in the old text (default 1). */
  oldStartLine?: number;
  /** 1-based starting line number in the new text (default 1). */
  newStartLine?: number;
  /** Number of unchanged context lines kept around changes (default 3). */
  contextLines?: number;
  /** Cap total emitted diff lines across hunks (default 320). */
  maxLines?: number;
}

export interface ExtractEditDiffOptions {
  normalizePath?: (rawPath: string) => string | undefined;
  /** Optional lookup returning current file text for a normalized repo-relative path to recover exact line numbers. */
  fileContentResolver?: (relPath: string) => string | undefined;
  /** Cap emitted lines per file (default 320). */
  maxLinesPerFile?: number;
  /** Cap rendered unifiedDiff string length (default 8000). */
  maxUnifiedChars?: number;
}

export interface RawFileTextEdit {
  filePath: string;
  oldText?: string;
  newText?: string;
  oldFilePath?: string;
  changeKind?: FileChangeKind;
  startLine?: number;
}

const DEFAULT_MAX_LINES = 320;
const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_UNIFIED_CHARS = 8000;
const MAX_LCS_CELLS = 240_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmed && !normalized.includes("\n")) return [];
  return trimmed.split("\n");
}

function cleanDiffPath(raw: string): string {
  let cleaned = raw.trim().replace(/^["']|["']$/g, "");
  if (cleaned === "/dev/null") return "";
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function positiveInt(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

interface RawEditOp {
  kind: "context" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
}

/**
 * Compute clean unified-style diff hunks between oldText and newText.
 * Trims common prefix/suffix first so single-hunk edits in large files stay O(N).
 */
export function computeLineDiffHunks(
  oldText: string,
  newText: string,
  options: ComputeLineDiffOptions = {}
): { hunks: StepDiffHunk[]; additions: number; deletions: number; truncated: boolean } {
  const oldStartBase = options.oldStartLine ?? 1;
  const newStartBase = options.newStartLine ?? 1;
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_CONTEXT_LINES);
  const maxLines = Math.max(20, options.maxLines ?? DEFAULT_MAX_LINES);

  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  if (oldLines.length === 0 && newLines.length === 0) {
    return { hunks: [], additions: 0, deletions: 0, truncated: false };
  }

  // Fast path: pure create
  if (oldLines.length === 0) {
    const truncated = newLines.length > maxLines;
    const shown = truncated ? newLines.slice(0, maxLines) : newLines;
    const lines: StepDiffLine[] = shown.map((text, idx) => ({
      kind: "add",
      text,
      newLine: newStartBase + idx
    }));
    return {
      hunks: [
        {
          oldStart: 0,
          oldLines: 0,
          newStart: newStartBase,
          newLines: newLines.length,
          lines
        }
      ],
      additions: newLines.length,
      deletions: 0,
      truncated
    };
  }

  // Fast path: pure delete
  if (newLines.length === 0) {
    const truncated = oldLines.length > maxLines;
    const shown = truncated ? oldLines.slice(0, maxLines) : oldLines;
    const lines: StepDiffLine[] = shown.map((text, idx) => ({
      kind: "del",
      text,
      oldLine: oldStartBase + idx
    }));
    return {
      hunks: [
        {
          oldStart: oldStartBase,
          oldLines: oldLines.length,
          newStart: 0,
          newLines: 0,
          lines
        }
      ],
      additions: 0,
      deletions: oldLines.length,
      truncated
    };
  }

  // Trim common prefix & suffix
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix === oldLines.length && prefix === newLines.length) {
    return { hunks: [], additions: 0, deletions: 0, truncated: false };
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const ops: RawEditOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({
      kind: "context",
      text: oldLines[i],
      oldLine: oldStartBase + i,
      newLine: newStartBase + i
    });
  }

  let additions = 0;
  let deletions = 0;

  if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
    // Standard LCS DP over the changed middle window.
    const m = midOld.length;
    const n = midNew.length;
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      const rowOff = i * stride;
      const nextRowOff = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
        } else {
          const down = dp[nextRowOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          kind: "context",
          text: midOld[i],
          oldLine: oldStartBase + prefix + i,
          newLine: newStartBase + prefix + j
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({
          kind: "del",
          text: midOld[i],
          oldLine: oldStartBase + prefix + i
        });
        deletions++;
        i++;
      } else {
        ops.push({
          kind: "add",
          text: midNew[j],
          newLine: newStartBase + prefix + j
        });
        additions++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: midOld[i], oldLine: oldStartBase + prefix + i });
      deletions++;
      i++;
    }
    while (j < n) {
      ops.push({ kind: "add", text: midNew[j], newLine: newStartBase + prefix + j });
      additions++;
      j++;
    }
  } else {
    // Fallback for gigantic wholesale rewrites: emit deletions then additions.
    for (let i = 0; i < midOld.length; i++) {
      ops.push({ kind: "del", text: midOld[i], oldLine: oldStartBase + prefix + i });
      deletions++;
    }
    for (let j = 0; j < midNew.length; j++) {
      ops.push({ kind: "add", text: midNew[j], newLine: newStartBase + prefix + j });
      additions++;
    }
  }

  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let k = 0; k < suffix; k++) {
    ops.push({
      kind: "context",
      text: oldLines[oldSuffixStart + k],
      oldLine: oldStartBase + oldSuffixStart + k,
      newLine: newStartBase + newSuffixStart + k
    });
  }

  // Group changed op indices into contiguous hunks with contextLines padding.
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "context") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) {
    return { hunks: [], additions: 0, deletions: 0, truncated: false };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let curStart = Math.max(0, changeIndices[0] - contextLines);
  let curEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);
  for (let idx = 1; idx < changeIndices.length; idx++) {
    const nextStart = Math.max(0, changeIndices[idx] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changeIndices[idx] + contextLines);
    if (nextStart <= curEnd + 1) {
      curEnd = Math.max(curEnd, nextEnd);
    } else {
      ranges.push({ start: curStart, end: curEnd });
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  ranges.push({ start: curStart, end: curEnd });

  const hunks: StepDiffHunk[] = [];
  let emitted = 0;
  let truncated = false;

  for (const range of ranges) {
    if (emitted >= maxLines) {
      truncated = true;
      break;
    }
    const slice = ops.slice(range.start, range.end + 1);
    const allowed = Math.max(1, maxLines - emitted);
    const kept = slice.length > allowed ? slice.slice(0, allowed) : slice;
    if (kept.length < slice.length) truncated = true;
    emitted += kept.length;

    const firstOld = slice.find((l) => l.oldLine !== undefined)?.oldLine ?? oldStartBase;
    const firstNew = slice.find((l) => l.newLine !== undefined)?.newLine ?? newStartBase;
    const oldCount = slice.filter((l) => l.kind !== "add").length;
    const newCount = slice.filter((l) => l.kind !== "del").length;

    hunks.push({
      oldStart: oldCount > 0 ? firstOld : Math.max(0, firstOld - 1),
      oldLines: oldCount,
      newStart: newCount > 0 ? firstNew : Math.max(0, firstNew - 1),
      newLines: newCount,
      lines: kept
    });
  }

  return { hunks, additions, deletions, truncated };
}

/**
 * Compute intra-line token diff for paired removed/added lines so UI can highlight exact changed words.
 */
export function computeInlineWordDiff(
  oldLine: string,
  newLine: string
): { oldSegments: InlineDiffSegment[]; newSegments: InlineDiffSegment[] } {
  if (oldLine === newLine) {
    return {
      oldSegments: oldLine ? [{ text: oldLine, changed: false }] : [],
      newSegments: newLine ? [{ text: newLine, changed: false }] : []
    };
  }
  if (oldLine.length > 600 || newLine.length > 600) {
    return {
      oldSegments: oldLine ? [{ text: oldLine, changed: true }] : [],
      newSegments: newLine ? [{ text: newLine, changed: true }] : []
    };
  }

  const tokenize = (line: string): string[] =>
    line.match(/[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/gu) ?? [];

  const a = tokenize(oldLine);
  const b = tokenize(newLine);
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }

  const buildSegments = (tokens: string[]): InlineDiffSegment[] => {
    const out: InlineDiffSegment[] = [];
    const push = (text: string, changed: boolean) => {
      if (!text) return;
      const last = out[out.length - 1];
      if (last && last.changed === changed) last.text += text;
      else out.push({ text, changed });
    };
    if (prefix > 0) push(tokens.slice(0, prefix).join(""), false);
    const midEnd = tokens.length - suffix;
    if (midEnd > prefix) push(tokens.slice(prefix, midEnd).join(""), true);
    if (suffix > 0) push(tokens.slice(midEnd).join(""), false);
    return out;
  };

  return {
    oldSegments: buildSegments(a),
    newSegments: buildSegments(b)
  };
}

/**
 * Render a structured StepEditDiff back into a compact unified diff string.
 */
export function renderStepEditDiffUnified(
  diff: Pick<StepEditDiff, "files">,
  maxChars = DEFAULT_MAX_UNIFIED_CHARS
): string {
  const parts: string[] = [];
  let len = 0;
  for (const file of diff.files) {
    const header =
      file.changeKind === "create"
        ? `*** Add File: ${file.filePath}`
        : file.changeKind === "delete"
          ? `*** Delete File: ${file.filePath}`
          : file.changeKind === "rename" && file.oldFilePath
            ? `*** Rename File: ${file.oldFilePath} -> ${file.filePath}`
            : `*** Update File: ${file.filePath}`;
    parts.push(header);
    len += header.length + 1;
    for (const hunk of file.hunks) {
      const hunkHeader = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${hunk.header ? ` ${hunk.header}` : ""}`;
      parts.push(hunkHeader);
      len += hunkHeader.length + 1;
      for (const line of hunk.lines) {
        const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        const row = `${prefix}${line.text}`;
        if (len + row.length + 1 > maxChars) {
          parts.push("... (diff truncated)");
          return parts.join("\n");
        }
        parts.push(row);
        len += row.length + 1;
      }
    }
  }
  return parts.join("\n");
}

/**
 * Format structured diff specifically for LLM narrator prompts with explicit line numbers
 * so the narrator can cite exact lines and distinguish removed vs added code accurately.
 */
export function formatEditDiffForPrompt(diff: StepEditDiff, maxChars = 3600): string {
  const lines: string[] = [];
  let totalLen = 0;
  const push = (row: string): boolean => {
    if (totalLen + row.length + 1 > maxChars) return false;
    lines.push(row);
    totalLen += row.length + 1;
    return true;
  };

  push(`总计改动：${diff.files.length} 个文件（+${diff.totalAdditions} / -${diff.totalDeletions}）`);
  for (const file of diff.files) {
    const tag =
      file.changeKind === "create"
        ? "新建"
        : file.changeKind === "delete"
          ? "删除"
          : file.changeKind === "rename"
            ? "重命名"
            : "修改";
    if (!push(`[${tag}] ${file.filePath} (+${file.additions} / -${file.deletions})`)) break;
    for (const hunk of file.hunks) {
      const rangeLabel = `@@ 旧 L${hunk.oldStart}(+${hunk.oldLines}) -> 新 L${hunk.newStart}(+${hunk.newLines}) @@${hunk.header ? ` ${hunk.header}` : ""}`;
      if (!push(rangeLabel)) return lines.join("\n") + "\n... (后续改动已截断)";
      for (const line of hunk.lines) {
        const mark = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        const ln =
          line.kind === "del"
            ? `旧L${line.oldLine ?? "?"}`
            : `新L${line.newLine ?? "?"}`;
        const clippedText = line.text.length > 220 ? `${line.text.slice(0, 220)}…` : line.text;
        if (!push(`  ${mark} [${ln}] ${clippedText}`)) {
          return lines.join("\n") + "\n... (后续改动已截断)";
        }
      }
    }
  }
  return lines.join("\n");
}

function locateBlockStartLine(haystackLines: string[], needleLines: string[]): number | undefined {
  if (needleLines.length === 0 || haystackLines.length === 0) return undefined;
  const maxStart = haystackLines.length - needleLines.length;
  for (let i = 0; i <= maxStart; i++) {
    let matched = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (haystackLines[i + j] !== needleLines[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i + 1;
  }
  // Trimmed whitespace fallback
  const trimmedNeedle = needleLines.map((l) => l.trim());
  for (let i = 0; i <= maxStart; i++) {
    let matched = true;
    for (let j = 0; j < trimmedNeedle.length; j++) {
      if (haystackLines[i + j].trim() !== trimmedNeedle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i + 1;
  }
  return undefined;
}

/**
 * Re-anchor synthetic (1-based) hunks—such as Codex bare `@@` apply_patch hunks—to real line
 * numbers when the current post-edit file content is available.
 */
function reanchorHunksWithFileContent(fileDiff: StepFileEditDiff, fileContent: string): void {
  if (fileDiff.changeKind === "delete") return;
  const fileLines = splitLines(fileContent);
  if (fileLines.length === 0) return;

  for (const hunk of fileDiff.hunks) {
    // Only re-anchor when the hunk appears unanchored (synthetic start at 1 with header-only @@ or no reliable anchor)
    const postLines = hunk.lines.filter((l) => l.kind !== "del").map((l) => l.text);
    if (postLines.length === 0) continue;
    const foundStart = locateBlockStartLine(fileLines, postLines);
    if (!foundStart || foundStart === hunk.newStart) continue;

    const newDelta = foundStart - hunk.newStart;
    const oldDelta = foundStart - Math.max(1, hunk.oldStart);
    hunk.newStart = foundStart;
    if (hunk.oldLines > 0) hunk.oldStart = Math.max(1, hunk.oldStart + oldDelta);
    for (const line of hunk.lines) {
      if (line.newLine !== undefined) line.newLine += newDelta;
      if (line.oldLine !== undefined) line.oldLine = Math.max(1, line.oldLine + oldDelta);
    }
  }
}

/**
 * Parse unified diffs (`git diff`), Claude `structuredPatch`, and Codex `apply_patch` payloads
 * into a structured StepEditDiff.
 */
export function parseUnifiedDiff(
  rawDiff: string,
  options: {
    defaultFilePath?: string;
    normalizePath?: (raw: string) => string | undefined;
    fileContentResolver?: (relPath: string) => string | undefined;
    maxLinesPerFile?: number;
    maxUnifiedChars?: number;
  } = {}
): StepEditDiff | null {
  if (!rawDiff || !rawDiff.trim()) return null;
  const lines = rawDiff.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const norm = (raw: string): string => {
    const cleaned = cleanDiffPath(raw);
    if (!cleaned) return "";
    return options.normalizePath?.(cleaned) ?? cleaned;
  };
  const maxLinesPerFile = Math.max(20, options.maxLinesPerFile ?? DEFAULT_MAX_LINES);

  const files: StepFileEditDiff[] = [];
  let currentFile: StepFileEditDiff | null = null;
  let currentHunk: StepDiffHunk | null = null;
  let oldCursor = 1;
  let newCursor = 1;
  let fileEmittedLines = 0;
  let hasExplicitLineNumbers = true;

  const ensureFile = (filePath: string, changeKind: FileChangeKind = "modify", oldFilePath?: string) => {
    const normalized = norm(filePath);
    if (!normalized) return;
    currentHunk = null;
    fileEmittedLines = 0;
    const existing = files.find((f) => f.filePath === normalized);
    if (existing) {
      currentFile = existing;
      return;
    }
    currentFile = {
      filePath: normalized,
      changeKind,
      ...(oldFilePath ? { oldFilePath: norm(oldFilePath) || oldFilePath } : {}),
      additions: 0,
      deletions: 0,
      hunks: []
    };
    files.push(currentFile);
  };

  const ensureDefaultFile = () => {
    if (currentFile) return;
    const fallback = options.defaultFilePath ? norm(options.defaultFilePath) : "";
    if (fallback) ensureFile(fallback, "modify");
  };

  const flushHunkCounts = (hunk: StepDiffHunk | null) => {
    if (!hunk) return;
    if (hunk.oldLines === 0 && hunk.lines.some((l) => l.kind !== "add")) {
      hunk.oldLines = hunk.lines.filter((l) => l.kind !== "add").length;
    }
    if (hunk.newLines === 0 && hunk.lines.some((l) => l.kind !== "del")) {
      hunk.newLines = hunk.lines.filter((l) => l.kind !== "del").length;
    }
  };

  let pendingOldPath: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line === "*** Begin Patch" || line === "*** End Patch" || line === "*** End of File") {
      continue;
    }

    // Codex / Claude patch file headers
    const updateMatch = /^\*\*\* Update File:\s*(.+)$/.exec(line);
    if (updateMatch) {
      flushHunkCounts(currentHunk);
      ensureFile(updateMatch[1], "modify");
      continue;
    }
    const addMatch = /^\*\*\* Add File:\s*(.+)$/.exec(line);
    if (addMatch) {
      flushHunkCounts(currentHunk);
      ensureFile(addMatch[1], "create");
      continue;
    }
    const delMatch = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
    if (delMatch) {
      flushHunkCounts(currentHunk);
      ensureFile(delMatch[1], "delete");
      continue;
    }
    const moveMatch = /^\*\*\* Move to:\s*(.+)$/.exec(line);
    if (moveMatch && currentFile) {
      const target = currentFile as StepFileEditDiff;
      target.oldFilePath = target.filePath;
      target.filePath = norm(moveMatch[1]) || cleanDiffPath(moveMatch[1]);
      target.changeKind = "rename";
      continue;
    }

    // Standard git diff header
    if (line.startsWith("diff --git ")) {
      flushHunkCounts(currentHunk);
      const quoted = / b\/"([^"]+)"$/.exec(line);
      const plain = / b\/([^\s]+)$/.exec(line);
      const oldQuoted = / a\/"([^"]+)" /.exec(line);
      const oldPlain = / a\/([^\s]+) /.exec(line);
      const newPath = quoted?.[1] ?? plain?.[1] ?? "";
      const oldPath = oldQuoted?.[1] ?? oldPlain?.[1];
      pendingOldPath = oldPath;
      if (newPath) {
        const isRename = Boolean(oldPath && newPath && cleanDiffPath(oldPath) !== cleanDiffPath(newPath));
        ensureFile(newPath, isRename ? "rename" : "modify", isRename ? oldPath : undefined);
      }
      continue;
    }

    if (line.startsWith("new file mode ")) {
      if (currentFile) (currentFile as StepFileEditDiff).changeKind = "create";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      if (currentFile) (currentFile as StepFileEditDiff).changeKind = "delete";
      continue;
    }
    if (line.startsWith("index ") || line.startsWith("similarity index ") || line.startsWith("rename from ") || line.startsWith("rename to ")) {
      continue;
    }

    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      pendingOldPath = p === "/dev/null" ? undefined : p;
      if (p === "/dev/null" && currentFile) {
        (currentFile as StepFileEditDiff).changeKind = "create";
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p === "/dev/null") {
        if (currentFile) (currentFile as StepFileEditDiff).changeKind = "delete";
        else if (pendingOldPath) ensureFile(pendingOldPath, "delete");
      } else if (!currentFile) {
        ensureFile(p, pendingOldPath ? "modify" : "create");
      }
      continue;
    }

    // Standard unified hunk header: @@ -oldStart,oldLines +newStart,newLines @@ optional header
    const hunkMatch = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(?:\s*(.*))?$/.exec(line);
    if (hunkMatch) {
      flushHunkCounts(currentHunk);
      ensureDefaultFile();
      if (!currentFile) continue;
      const oldStart = Number(hunkMatch[1]);
      const oldLinesCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newLinesCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const header = hunkMatch[5]?.trim() || undefined;
      oldCursor = Math.max(1, oldStart);
      newCursor = Math.max(1, newStart);
      currentHunk = {
        oldStart,
        oldLines: oldLinesCount,
        newStart,
        newLines: newLinesCount,
        ...(header ? { header } : {}),
        lines: []
      };
      (currentFile as StepFileEditDiff).hunks.push(currentHunk);
      continue;
    }

    // Codex bare hunk header: @@ or @@ def foo():
    if (line === "@@" || line.startsWith("@@ ")) {
      flushHunkCounts(currentHunk);
      ensureDefaultFile();
      if (!currentFile) continue;
      hasExplicitLineNumbers = false;
      const header = line.slice(2).trim() || undefined;
      oldCursor = 1;
      newCursor = 1;
      currentHunk = {
        oldStart: 1,
        oldLines: 0,
        newStart: 1,
        newLines: 0,
        ...(header ? { header } : {}),
        lines: []
      };
      (currentFile as StepFileEditDiff).hunks.push(currentHunk);
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    // For *** Add File without an explicit @@ header, synthesize a create hunk on first '+' line
    if (currentFile && !currentHunk && (currentFile as StepFileEditDiff).changeKind === "create" && line.startsWith("+")) {
      oldCursor = 0;
      newCursor = 1;
      currentHunk = { oldStart: 0, oldLines: 0, newStart: 1, newLines: 0, lines: [] };
      (currentFile as StepFileEditDiff).hunks.push(currentHunk);
    }

    if (!currentFile || !currentHunk) continue;

    const targetFile = currentFile as StepFileEditDiff;
    const targetHunk = currentHunk as StepDiffHunk;
    if (line.startsWith("+")) {
      targetFile.additions++;
      if (fileEmittedLines < maxLinesPerFile) {
        targetHunk.lines.push({ kind: "add", text: line.slice(1), newLine: newCursor });
        fileEmittedLines++;
      } else {
        targetFile.truncated = true;
      }
      newCursor++;
    } else if (line.startsWith("-")) {
      targetFile.deletions++;
      if (fileEmittedLines < maxLinesPerFile) {
        targetHunk.lines.push({ kind: "del", text: line.slice(1), oldLine: oldCursor });
        fileEmittedLines++;
      } else {
        targetFile.truncated = true;
      }
      oldCursor++;
    } else if (line.startsWith(" ")) {
      if (fileEmittedLines < maxLinesPerFile) {
        targetHunk.lines.push({
          kind: "context",
          text: line.slice(1),
          oldLine: oldCursor,
          newLine: newCursor
        });
        fileEmittedLines++;
      } else {
        targetFile.truncated = true;
      }
      oldCursor++;
      newCursor++;
    }
  }

  flushHunkCounts(currentHunk);

  const validFiles = files.filter((f) => f.hunks.some((h) => h.lines.length > 0) || f.changeKind === "delete" || f.changeKind === "rename");
  if (validFiles.length === 0) return null;

  if (!hasExplicitLineNumbers && options.fileContentResolver) {
    for (const file of validFiles) {
      const content = options.fileContentResolver(file.filePath);
      if (content) reanchorHunksWithFileContent(file, content);
    }
  }

  const totalAdditions = validFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = validFiles.reduce((acc, f) => acc + f.deletions, 0);
  const diff: StepEditDiff = {
    files: validFiles,
    totalAdditions,
    totalDeletions
  };
  diff.unifiedDiff = renderStepEditDiffUnified(diff, options.maxUnifiedChars ?? DEFAULT_MAX_UNIFIED_CHARS);
  return diff;
}

/**
 * Build a StepEditDiff from one or more structured file text edits (e.g. ACP diff blocks or old/new pairs).
 */
export function buildStepEditDiffFromFileEdits(
  edits: readonly RawFileTextEdit[],
  options: ExtractEditDiffOptions = {}
): StepEditDiff | null {
  const files: StepFileEditDiff[] = [];
  const norm = (raw: string): string => {
    const cleaned = cleanDiffPath(raw);
    if (!cleaned) return "";
    return options.normalizePath?.(cleaned) ?? cleaned;
  };
  const maxLinesPerFile = Math.max(20, options.maxLinesPerFile ?? DEFAULT_MAX_LINES);

  for (const edit of edits) {
    const filePath = norm(edit.filePath);
    if (!filePath) continue;
    const oldText = edit.oldText ?? "";
    const newText = edit.newText ?? "";
    if (!oldText && !newText && edit.changeKind !== "delete") continue;

    let startLine = edit.startLine ?? 1;
    let effectiveOld = oldText;
    let effectiveNew = newText;

    // If editing a snippet (not whole file) and we can resolve current file content, anchor to real lines + context.
    if (
      edit.changeKind !== "create" &&
      edit.changeKind !== "delete" &&
      startLine === 1 &&
      options.fileContentResolver &&
      (newText || oldText)
    ) {
      const fullContent = options.fileContentResolver(filePath);
      if (fullContent && fullContent !== newText) {
        const fileLines = splitLines(fullContent);
        const targetNeedle = splitLines(newText || oldText);
        const found = locateBlockStartLine(fileLines, targetNeedle);
        if (found) {
          const ctxBefore = Math.max(0, found - 1 - DEFAULT_CONTEXT_LINES);
          const ctxAfterEnd = Math.min(fileLines.length, found - 1 + targetNeedle.length + DEFAULT_CONTEXT_LINES);
          const beforeSlice = fileLines.slice(ctxBefore, found - 1);
          const afterSlice = fileLines.slice(found - 1 + targetNeedle.length, ctxAfterEnd);
          startLine = ctxBefore + 1;
          effectiveOld = [...beforeSlice, ...splitLines(oldText), ...afterSlice].join("\n");
          effectiveNew = [...beforeSlice, ...splitLines(newText), ...afterSlice].join("\n");
        }
      }
    }

    const computed = computeLineDiffHunks(effectiveOld, effectiveNew, {
      oldStartLine: startLine,
      newStartLine: startLine,
      maxLines: maxLinesPerFile
    });
    if (computed.hunks.length === 0) continue;

    const changeKind: FileChangeKind =
      edit.changeKind ??
      (!oldText && newText ? "create" : oldText && !newText ? "delete" : "modify");

    const existing = files.find((f) => f.filePath === filePath);
    if (existing) {
      existing.hunks.push(...computed.hunks);
      existing.additions += computed.additions;
      existing.deletions += computed.deletions;
      if (computed.truncated) existing.truncated = true;
    } else {
      files.push({
        filePath,
        changeKind,
        ...(edit.oldFilePath ? { oldFilePath: norm(edit.oldFilePath) || edit.oldFilePath } : {}),
        additions: computed.additions,
        deletions: computed.deletions,
        hunks: computed.hunks,
        ...(computed.truncated ? { truncated: true } : {})
      });
    }
  }

  if (files.length === 0) return null;
  const totalAdditions = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.deletions, 0);
  const diff: StepEditDiff = {
    files,
    totalAdditions,
    totalDeletions
  };
  diff.unifiedDiff = renderStepEditDiffUnified(diff, options.maxUnifiedChars ?? DEFAULT_MAX_UNIFIED_CHARS);
  return diff;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function looksLikeUnifiedPatch(text: string | undefined): boolean {
  if (!text) return false;
  return (
    text.includes("diff --git ") ||
    text.includes("*** Update File:") ||
    text.includes("*** Add File:") ||
    text.includes("*** Delete File:") ||
    /^@@(?:\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@|\s|$)/m.test(text)
  );
}

/**
 * Canonical single-source extractor for edit/write/git_diff steps.
 * Returns persisted `step.editDiff` if present, or reconstructs it cleanly from
 * `toolArgs` (Claude Edit/Write, Codex apply_patch, edit_file, replace_file_content, etc.)
 * and `toolOutputPreview` (structuredPatch / unified diff).
 */
export function extractStepEditDiff(
  step: Pick<
    TourStep,
    "actionKind" | "toolName" | "toolArgs" | "toolOutputPreview" | "primaryFile" | "targetFiles" | "focusRange" | "editDiff"
  >,
  options: ExtractEditDiffOptions = {}
): StepEditDiff | null {
  if (step.editDiff?.files?.length) {
    return step.editDiff;
  }

  const isEditOrWrite = step.actionKind === "edit" || step.actionKind === "write";
  const args = asRecord(step.toolArgs);
  const rawBashCmd = firstString(args.command, args.cmd, args.CommandLine) ?? "";
  const isGitDiff =
    step.actionKind === "bash" &&
    (step.toolName === "git_diff" ||
      /\bgit\s+(?:diff|show)\b/i.test(rawBashCmd) ||
      (step.toolOutputPreview ?? "").includes("diff --git "));
  if (!isEditOrWrite && !isGitDiff) return null;

  const defaultFile =
    step.primaryFile ??
    step.targetFiles[0] ??
    firstString(
      args.filePath,
      args.file_path,
      args.path,
      args.Path,
      args.TargetFile,
      args.target_file,
      args.filename,
      args.file
    );

  // 1. Prefer explicit unified/patch text in toolOutputPreview (e.g. Claude structuredPatch or git_diff) or toolArgs.patch/diff/input
  const preview = step.toolOutputPreview ?? "";
  if (looksLikeUnifiedPatch(preview)) {
    const parsed = parseUnifiedDiff(preview, {
      defaultFilePath: defaultFile,
      normalizePath: options.normalizePath,
      fileContentResolver: options.fileContentResolver,
      maxLinesPerFile: options.maxLinesPerFile,
      maxUnifiedChars: options.maxUnifiedChars
    });
    if (parsed) return parsed;
  }

  const rawPatchArg = firstString(args.patch, args.diff, args.patchText, args.input);
  if (looksLikeUnifiedPatch(rawPatchArg)) {
    const parsed = parseUnifiedDiff(rawPatchArg!, {
      defaultFilePath: defaultFile,
      normalizePath: options.normalizePath,
      fileContentResolver: options.fileContentResolver,
      maxLinesPerFile: options.maxLinesPerFile,
      maxUnifiedChars: options.maxUnifiedChars
    });
    if (parsed) return parsed;
  }

  if (!isEditOrWrite) return null;

  // 2. Multi-edit arrays: edits / Edits / ReplacementChunks
  const rawEdits = Array.isArray(args.edits)
    ? args.edits
    : Array.isArray(args.Edits)
      ? args.Edits
      : Array.isArray(args.ReplacementChunks)
        ? args.ReplacementChunks
        : null;
  if (rawEdits && rawEdits.length > 0 && defaultFile) {
    const collected: RawFileTextEdit[] = [];
    for (const item of rawEdits) {
      const rec = asRecord(item);
      const oldText = firstString(
        rec.old_string,
        rec.oldText,
        rec.old_text,
        rec.Target,
        rec.target,
        rec.TargetContent,
        rec.search,
        rec.before
      );
      const newText =
        typeof rec.new_string === "string"
          ? rec.new_string
          : typeof rec.newText === "string"
            ? rec.newText
            : typeof rec.new_text === "string"
              ? rec.new_text
              : typeof rec.Replacement === "string"
                ? rec.Replacement
                : typeof rec.replacement === "string"
                  ? rec.replacement
                  : typeof rec.ReplacementContent === "string"
                    ? rec.ReplacementContent
                    : typeof rec.replace === "string"
                      ? rec.replace
                      : typeof rec.after === "string"
                        ? rec.after
                        : undefined;
      if (oldText !== undefined || newText !== undefined) {
        collected.push({
          filePath: firstString(rec.filePath, rec.file_path, rec.path) ?? defaultFile,
          oldText: oldText ?? "",
          newText: newText ?? "",
          startLine: positiveInt(rec.StartLine ?? rec.startLine ?? rec.start_line)
        });
      }
    }
    if (collected.length > 0) {
      return buildStepEditDiffFromFileEdits(collected, options);
    }
  }

  // 3. Single replace pair (old_string/new_string, Target/Replacement, oldText/newText, etc.)
  const oldVal = firstString(
    args.old_string,
    args.oldText,
    args.old_text,
    args.Target,
    args.target,
    args.TargetContent,
    args.search,
    args.before
  );
  const newVal =
    typeof args.new_string === "string"
      ? args.new_string
      : typeof args.newText === "string"
        ? args.newText
        : typeof args.new_text === "string"
          ? args.new_text
          : typeof args.Replacement === "string"
            ? args.Replacement
            : typeof args.replacement === "string"
              ? args.replacement
              : typeof args.ReplacementContent === "string"
                ? args.ReplacementContent
                : typeof args.replace === "string"
                  ? args.replace
                  : typeof args.after === "string"
                    ? args.after
                    : undefined;

  if ((oldVal !== undefined || newVal !== undefined) && defaultFile) {
    return buildStepEditDiffFromFileEdits(
      [
        {
          filePath: defaultFile,
          oldText: oldVal ?? "",
          newText: newVal ?? "",
          startLine:
            positiveInt(args.StartLine ?? args.startLine ?? args.start_line ?? args.line) ??
            step.focusRange?.startLine
        }
      ],
      options
    );
  }

  // 4. Whole-file write/create (content / Content / CodeContent / text)
  const contentVal = firstString(args.content, args.Content, args.CodeContent, args.text);
  if (contentVal !== undefined && defaultFile) {
    const isOverwrite = Boolean(args.Overwrite ?? args.overwrite);
    return buildStepEditDiffFromFileEdits(
      [
        {
          filePath: defaultFile,
          oldText: "",
          newText: contentVal,
          changeKind: isOverwrite ? "modify" : "create",
          startLine: 1
        }
      ],
      options
    );
  }

  return null;
}

/**
 * Aggregate all edit/write steps across a session into a PR-review-style file summary.
 */
export function aggregateSessionChanges(steps: readonly TourStep[]): SessionChangeSummary {
  const byFile = new Map<string, SessionFileChangeSummary>();
  let totalEditSteps = 0;

  for (const step of steps) {
    if (step.actionKind !== "edit" && step.actionKind !== "write") continue;
    totalEditSteps++;
    const diff = extractStepEditDiff(step);
    const title = step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() || step.toolSummary;
    const summary = step.narrator.whatFound?.trim() || step.narrator.why?.trim() || title;

    if (diff?.files.length) {
      for (const file of diff.files) {
        let entry = byFile.get(file.filePath);
        if (!entry) {
          entry = {
            filePath: file.filePath,
            changeKind: file.changeKind,
            editCount: 0,
            totalAdditions: 0,
            totalDeletions: 0,
            stepIndices: [],
            reasons: []
          };
          byFile.set(file.filePath, entry);
        }
        entry.editCount += 1;
        entry.totalAdditions += file.additions;
        entry.totalDeletions += file.deletions;
        if (file.changeKind === "delete") entry.changeKind = "delete";
        else if (entry.changeKind !== "create" && file.changeKind === "create") {
          entry.changeKind = "create";
        }
        if (!entry.stepIndices.includes(step.index)) {
          entry.stepIndices.push(step.index);
        }
        entry.reasons.push({
          stepIndex: step.index,
          title,
          summary,
          additions: file.additions,
          deletions: file.deletions
        });
      }
    } else {
      const files = step.targetFiles.length ? step.targetFiles : step.primaryFile ? [step.primaryFile] : [];
      for (const filePath of files) {
        let entry = byFile.get(filePath);
        if (!entry) {
          entry = {
            filePath,
            changeKind: step.actionKind === "write" ? "create" : "modify",
            editCount: 0,
            totalAdditions: 0,
            totalDeletions: 0,
            stepIndices: [],
            reasons: []
          };
          byFile.set(filePath, entry);
        }
        entry.editCount += 1;
        if (!entry.stepIndices.includes(step.index)) {
          entry.stepIndices.push(step.index);
        }
        entry.reasons.push({
          stepIndex: step.index,
          title,
          summary,
          additions: 0,
          deletions: 0
        });
      }
    }
  }

  const files = [...byFile.values()].sort(
    (a, b) =>
      b.totalAdditions + b.totalDeletions - (a.totalAdditions + a.totalDeletions) ||
      b.editCount - a.editCount ||
      a.filePath.localeCompare(b.filePath)
  );
  const totalAdditions = files.reduce((acc, f) => acc + f.totalAdditions, 0);
  const totalDeletions = files.reduce((acc, f) => acc + f.totalDeletions, 0);

  return {
    totalFiles: files.length,
    totalEditSteps,
    totalAdditions,
    totalDeletions,
    files
  };
}
