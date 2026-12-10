import type { StepDiffHunk, StepFileEditDiff, TourStep } from "@thought-tour/shared";

export interface StepDiffPair {
  filePath: string;
  changeKind: StepFileEditDiff["changeKind"];
  before: string;
  after: string;
  mode: "full-file" | "hunks";
  additions: number;
  deletions: number;
  firstChangedLine?: number;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return normalizeNewlines(text).split("\n");
}

function stringArg(args: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string") return val;
  }
  return undefined;
}

function synthesizeLegacyFileDiff(step: TourStep, relPath?: string): StepFileEditDiff | undefined {
  if (step.actionKind !== "edit" && step.actionKind !== "write") return undefined;
  const targetPath = relPath ?? step.primaryFile ?? step.targetFiles[0];
  if (!targetPath) return undefined;

  const oldStr = stringArg(step.toolArgs, ["old_string", "oldText", "old_text", "search"]);
  const newStr = stringArg(step.toolArgs, ["new_string", "newText", "new_text", "replace", "content"]);
  if (oldStr === undefined && newStr === undefined) return undefined;

  const beforeLines = oldStr !== undefined ? splitLines(oldStr) : [];
  const afterLines = newStr !== undefined ? splitLines(newStr) : [];
  const isCreate = step.actionKind === "write" && oldStr === undefined;
  const startLine = Math.max(1, step.focusRange?.startLine ?? 1);

  const lines = [
    ...beforeLines.map((text, idx) => ({ kind: "del" as const, text, oldLine: startLine + idx })),
    ...afterLines.map((text, idx) => ({ kind: "add" as const, text, newLine: startLine + idx }))
  ];

  return {
    filePath: targetPath,
    changeKind: isCreate ? "create" : "modify",
    additions: afterLines.length,
    deletions: beforeLines.length,
    hunks: [
      {
        oldStart: isCreate ? 0 : startLine,
        oldLines: beforeLines.length,
        newStart: startLine,
        newLines: afterLines.length,
        lines
      }
    ]
  };
}

/** Picks the matching file diff entry from a step (with legacy toolArgs fallback). */
export function pickStepFileDiff(step: TourStep | null | undefined, relPath?: string): StepFileEditDiff | undefined {
  if (!step) return undefined;
  const files = step.editDiff?.files ?? [];
  if (files.length > 0) {
    if (relPath) {
      const exact = files.find((f) => f.filePath === relPath || f.oldFilePath === relPath);
      if (exact) return exact;
    }
    if (step.primaryFile) {
      const primary = files.find((f) => f.filePath === step.primaryFile || f.oldFilePath === step.primaryFile);
      if (primary) return primary;
    }
    return files[0];
  }
  return synthesizeLegacyFileDiff(step, relPath);
}

/** Returns true when the step contains structured diff data (or reconstructible legacy edit args). */
export function stepHasNativeDiff(step: TourStep | null | undefined, relPath?: string): boolean {
  return Boolean(pickStepFileDiff(step, relPath));
}

function reconstructSideFromHunks(hunks: readonly StepDiffHunk[], side: "before" | "after"): string {
  const out: string[] = [];
  const includeHeaders = hunks.length > 1;
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    if (includeHeaders) {
      if (i > 0) out.push("");
      const headerSuffix = hunk.header ? ` ${hunk.header}` : "";
      out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${headerSuffix}`);
    }
    for (const line of hunk.lines) {
      if (side === "before" && line.kind !== "add") {
        out.push(line.text);
      } else if (side === "after" && line.kind !== "del") {
        out.push(line.text);
      }
    }
  }
  return out.join("\n");
}

function linesMatchAt(haystack: readonly string[], startIdx: number, needle: readonly string[]): boolean {
  if (startIdx < 0 || startIdx + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[startIdx + i] !== needle[i]) return false;
  }
  return true;
}

function findHunkPosition(
  currentLines: readonly string[],
  expectedLines: readonly string[],
  hintStart0: number,
  minCursor: number
): number {
  const clampedHint = Math.max(minCursor, Math.min(currentLines.length, hintStart0));
  if (expectedLines.length === 0) {
    return clampedHint;
  }
  if (linesMatchAt(currentLines, clampedHint, expectedLines)) {
    return clampedHint;
  }
  const maxDelta = 16;
  for (let delta = 1; delta <= maxDelta; delta++) {
    const down = clampedHint + delta;
    if (down >= minCursor && linesMatchAt(currentLines, down, expectedLines)) {
      return down;
    }
    const up = clampedHint - delta;
    if (up >= minCursor && linesMatchAt(currentLines, up, expectedLines)) {
      return up;
    }
  }
  return -1;
}

function tryReversePatchFullFile(
  currentLines: readonly string[],
  hunks: readonly StepDiffHunk[]
): { beforeLines: string[]; firstChangedLine: number } | undefined {
  if (hunks.length === 0) return undefined;
  const ordered = [...hunks].sort((a, b) => a.newStart - b.newStart);
  const result: string[] = [];
  let cursor = 0;
  let firstChangedLine: number | undefined;

  for (const hunk of ordered) {
    const afterHunkLines = hunk.lines.filter((l) => l.kind !== "del").map((l) => l.text);
    const beforeHunkLines = hunk.lines.filter((l) => l.kind !== "add").map((l) => l.text);
    const hint0 = Math.max(0, hunk.newStart - 1);
    const matchPos = findHunkPosition(currentLines, afterHunkLines, hint0, cursor);
    if (matchPos < 0) return undefined;

    for (let i = cursor; i < matchPos; i++) {
      result.push(currentLines[i]);
    }
    if (firstChangedLine === undefined) {
      const firstDiffOffset = hunk.lines.findIndex((l) => l.kind !== "context");
      firstChangedLine = matchPos + 1 + Math.max(0, firstDiffOffset);
    }
    result.push(...beforeHunkLines);
    cursor = matchPos + afterHunkLines.length;
  }

  for (let i = cursor; i < currentLines.length; i++) {
    result.push(currentLines[i]);
  }
  return {
    beforeLines: result,
    firstChangedLine: firstChangedLine ?? Math.max(1, ordered[0].newStart)
  };
}

/**
 * Reconstructs before/after document texts for VS Code's native `vscode.diff` viewer.
 * When `currentFileText` matches every hunk, produces a full-file diff with real line numbers;
 * otherwise cleanly falls back to hunk-scoped before/after snapshots.
 */
export function buildStepDiffPair(
  fileDiff: StepFileEditDiff,
  currentFileText?: string
): StepDiffPair {
  const normalizedCurrent = currentFileText !== undefined ? normalizeNewlines(currentFileText) : undefined;
  const firstHunkLine = fileDiff.hunks[0]?.newStart ?? fileDiff.hunks[0]?.oldStart;

  if (fileDiff.changeKind === "create") {
    const after = normalizedCurrent ?? reconstructSideFromHunks(fileDiff.hunks, "after");
    return {
      filePath: fileDiff.filePath,
      changeKind: fileDiff.changeKind,
      before: "",
      after,
      mode: normalizedCurrent !== undefined ? "full-file" : "hunks",
      additions: fileDiff.additions,
      deletions: fileDiff.deletions,
      firstChangedLine: 1
    };
  }

  if (fileDiff.changeKind === "delete") {
    return {
      filePath: fileDiff.filePath,
      changeKind: fileDiff.changeKind,
      before: reconstructSideFromHunks(fileDiff.hunks, "before"),
      after: "",
      mode: "hunks",
      additions: fileDiff.additions,
      deletions: fileDiff.deletions,
      firstChangedLine: 1
    };
  }

  if (normalizedCurrent !== undefined && fileDiff.hunks.length > 0) {
    const currentLines = splitLines(normalizedCurrent);
    const patched = tryReversePatchFullFile(currentLines, fileDiff.hunks);
    if (patched) {
      return {
        filePath: fileDiff.filePath,
        changeKind: fileDiff.changeKind,
        before: patched.beforeLines.join("\n"),
        after: normalizedCurrent,
        mode: "full-file",
        additions: fileDiff.additions,
        deletions: fileDiff.deletions,
        firstChangedLine: patched.firstChangedLine
      };
    }

    // Fallback for single-hunk legacy edit without accurate line numbers: unique verbatim match.
    if (fileDiff.hunks.length === 1) {
      const hunkAfter = reconstructSideFromHunks(fileDiff.hunks, "after");
      const hunkBefore = reconstructSideFromHunks(fileDiff.hunks, "before");
      if (hunkAfter.length > 0) {
        const firstIdx = normalizedCurrent.indexOf(hunkAfter);
        if (firstIdx >= 0 && normalizedCurrent.indexOf(hunkAfter, firstIdx + 1) < 0) {
          const fullBefore =
            normalizedCurrent.slice(0, firstIdx) +
            hunkBefore +
            normalizedCurrent.slice(firstIdx + hunkAfter.length);
          const lineNum = normalizedCurrent.slice(0, firstIdx).split("\n").length;
          return {
            filePath: fileDiff.filePath,
            changeKind: fileDiff.changeKind,
            before: fullBefore,
            after: normalizedCurrent,
            mode: "full-file",
            additions: fileDiff.additions,
            deletions: fileDiff.deletions,
            firstChangedLine: lineNum
          };
        }
      }
    }
  }

  return {
    filePath: fileDiff.filePath,
    changeKind: fileDiff.changeKind,
    before: reconstructSideFromHunks(fileDiff.hunks, "before"),
    after: reconstructSideFromHunks(fileDiff.hunks, "after"),
    mode: "hunks",
    additions: fileDiff.additions,
    deletions: fileDiff.deletions,
    firstChangedLine: fileDiff.hunks.length === 1 && firstHunkLine ? 1 : undefined
  };
}
