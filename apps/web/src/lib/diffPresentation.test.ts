import { describe, expect, it } from "vitest";
import type { StepFileEditDiff } from "@thought-tour/shared";
import {
  buildExpandedGapLines,
  buildWorkspaceGitDiffUrl,
  computeDiffContextGaps,
  detectDiffSourceSide,
  findMatchesInDiff,
  formatDiffAttachmentText,
  overlayDiffTokens,
  prepareDiffHunks
} from "./diffPresentation.js";

const file: StepFileEditDiff = {
  filePath: "src/Cache.TS",
  changeKind: "modify",
  additions: 2,
  deletions: 2,
  hunks: [
    {
      oldStart: 10, newStart: 12, oldLines: 4, newLines: 3,
      lines: [
        { kind: "context", oldLine: 10, newLine: 12, text: "// Cache" },
        { kind: "del", oldLine: 11, text: "const cache = readCache(1);" },
        { kind: "del", oldLine: 12, text: "/* only the old side starts a comment" },
        { kind: "add", newLine: 13, text: 'const value: Cache = readCache("warm");' },
        { kind: "context", oldLine: 13, newLine: 14, text: "return value;" }
      ]
    },
    {
      oldStart: 21, newStart: 21, oldLines: 0, newLines: 1,
      lines: [{ kind: "add", newLine: 21, text: "cache.clear();" }]
    }
  ]
};

describe("diff presentation", () => {
  it("searches every hunk including deletions, with stable row IDs and the Aa and Ab switches", () => {
    expect(findMatchesInDiff(file, "cache").matches.map(({ line }) => line)).toEqual([1, 2, 2, 4, 4, 6]);
    expect(findMatchesInDiff(file, "cache", { matchCase: true, wholeWord: true })).toEqual({
      matches: [{ line: 2, start: 6, end: 11 }, { line: 6, start: 0, end: 5 }],
      truncated: false
    });
    expect(findMatchesInDiff(file, "Cache", { matchCase: true, wholeWord: true }).matches
      .map(({ line }) => line)).toEqual([1, 4]);
  });

  it("aligns context rows and pairs replacement blocks with empty cells on either side", () => {
    const [first, second] = prepareDiffHunks(file);
    expect(first.pairs.map(([oldLine, newLine]) => [oldLine?.id, newLine?.id]))
      .toEqual([[1, 1], [2, 4], [3, undefined], [5, 5]]);
    expect(second.pairs.map(([oldLine, newLine]) => [oldLine?.id, newLine?.id]))
      .toEqual([[undefined, 6]]);
    expect(first.pairs[0][0]).toBe(first.pairs[0][1]);
    expect(first.lines[1].words?.some(({ changed }) => changed)).toBe(true);
    expect(first.lines[2].words).toBeUndefined();
  });

  it("tokenizes the old and new code independently across lines", () => {
    const [{ lines }] = prepareDiffHunks(file);
    expect(lines[0].newTokens).toEqual([{ kind: "com", text: "// Cache" }]);
    expect(lines[1].oldTokens).toEqual(expect.arrayContaining([
      { kind: "kw", text: "const" }, { kind: "fn", text: "readCache" }, { kind: "num", text: "1" }
    ]));
    expect(lines[3].newTokens).toEqual(expect.arrayContaining([
      { kind: "type", text: "Cache" }, { kind: "str", text: '"warm"' }
    ]));
    expect(lines[4].oldTokens).toEqual([{ kind: "com", text: "return value;" }]);
    expect(lines[4].newTokens?.[0]).toEqual({ kind: "kw", text: "return" });
  });

  it("splits at both word diff and search boundaries without losing syntax or source characters", () => {
    const match = { line: 1, start: 3, end: 8, active: true };
    const fragments = overlayDiffTokens(
      [{ kind: "fn", text: "readCache" }, { kind: "op", text: "()" }],
      [{ text: "read", changed: false }, { text: "Cache", changed: true }, { text: "()", changed: false }],
      [match]
    );
    expect(fragments).toEqual([
      { kind: "fn", text: "rea", changed: false },
      { kind: "fn", text: "d", changed: false, match },
      { kind: "fn", text: "Cach", changed: true, match },
      { kind: "fn", text: "e", changed: true },
      { kind: "op", text: "()", changed: false }
    ]);
    expect(fragments.map(({ text }) => text).join("")).toBe("readCache()");
  });

  it("builds workspace git diff URLs and formats bounded diff attachments", () => {
    expect(buildWorkspaceGitDiffUrl("worktree")).toBe("/api/workspace/git-diff?scope=worktree");
    expect(buildWorkspaceGitDiffUrl("staged")).toBe("/api/workspace/git-diff?scope=staged");
    expect(buildWorkspaceGitDiffUrl("ref", " main..HEAD ")).toBe(
      "/api/workspace/git-diff?scope=ref&ref=main..HEAD"
    );
    expect(buildWorkspaceGitDiffUrl("head", "ignored")).toBe("/api/workspace/git-diff?scope=head");

    const singleFileText = formatDiffAttachmentText("未提交 · src/Cache.TS", file, 800);
    expect(singleFileText).toContain("# 未提交 · src/Cache.TS (1 个文件, +2 / -2)");
    expect(singleFileText).toContain("*** Update File: src/Cache.TS");
    expect(singleFileText).toContain("+const value: Cache");

    const wholeText = formatDiffAttachmentText(
      "工作区未提交 Git Diff",
      {
        files: [file],
        totalAdditions: 2,
        totalDeletions: 2,
        unifiedDiff: "diff-body-".repeat(40)
      },
      120
    );
    expect(wholeText.startsWith("# 工作区未提交 Git Diff (1 个文件, +2 / -2)")).toBe(true);
    expect(wholeText.length).toBeLessThan(200);
  });

  it("computes leading, middle, and trailing context gaps and auto-detects old vs new source side", () => {
    const multiHunk: StepFileEditDiff = {
      filePath: "src/Demo.kt",
      changeKind: "modify",
      additions: 2,
      deletions: 1,
      hunks: [
        {
          oldStart: 5,
          oldLines: 3,
          newStart: 5,
          newLines: 4,
          lines: [
            { kind: "context", oldLine: 5, newLine: 5, text: "line 5" },
            { kind: "del", oldLine: 6, text: "old line 6" },
            { kind: "add", newLine: 6, text: "new line 6a" },
            { kind: "add", newLine: 7, text: "new line 6b" },
            { kind: "context", oldLine: 7, newLine: 8, text: "line 7" }
          ]
        },
        {
          oldStart: 12,
          oldLines: 2,
          newStart: 13,
          newLines: 2,
          lines: [
            { kind: "context", oldLine: 12, newLine: 13, text: "line 12" },
            { kind: "context", oldLine: 13, newLine: 14, text: "line 13" }
          ]
        }
      ]
    };

    const newFileLines = [
      "line 1", "line 2", "line 3", "line 4",
      "line 5", "new line 6a", "new line 6b", "line 7",
      "line 8", "line 9", "line 10", "line 11",
      "line 12", "line 13", "line 14", "line 15"
    ];
    expect(detectDiffSourceSide(multiHunk, newFileLines)).toBe("new");

    const gaps = computeDiffContextGaps(multiHunk, newFileLines);
    expect(gaps).toEqual([
      { gapIndex: 0, position: "leading", oldStart: 1, newStart: 1, totalLines: 4, sourceSide: "new" },
      { gapIndex: 1, position: "middle", oldStart: 8, newStart: 9, totalLines: 4, sourceSide: "new" },
      { gapIndex: 2, position: "trailing", oldStart: 14, newStart: 15, totalLines: 2, sourceSide: "new" }
    ]);

    const expandedMid = buildExpandedGapLines(gaps[1]!, 0, 2, newFileLines);
    expect(expandedMid.map((entry) => ({
      oldLine: entry.line.oldLine,
      newLine: entry.line.newLine,
      text: entry.line.text,
      expanded: entry.expanded,
      negativeId: entry.id < 0
    }))).toEqual([
      { oldLine: 8, newLine: 9, text: "line 8", expanded: true, negativeId: true },
      { oldLine: 9, newLine: 10, text: "line 9", expanded: true, negativeId: true }
    ]);

    // When local repo is still on base commit (old side), auto-detects "old" indexing
    const oldFileLines = [
      "line 1", "line 2", "line 3", "line 4",
      "line 5", "old line 6", "line 7",
      "line 8", "line 9", "line 10", "line 11",
      "line 12", "line 13", "line 14"
    ];
    expect(detectDiffSourceSide(multiHunk, oldFileLines)).toBe("old");
    const oldGaps = computeDiffContextGaps(multiHunk, oldFileLines);
    expect(oldGaps[1]).toMatchObject({ oldStart: 8, newStart: 9, totalLines: 4, sourceSide: "old" });
    expect(buildExpandedGapLines(oldGaps[1]!, 0, 1, oldFileLines)[0]?.line.text).toBe("line 8");
  });
});
