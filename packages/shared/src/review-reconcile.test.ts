import { describe, expect, it } from "vitest";
import { reconcileReviewAnnotationsWithDiff } from "./review-reconcile.js";
import type { ReviewAnnotation, StepFileEditDiff } from "./types.js";

describe("reconcileReviewAnnotationsWithDiff", () => {
  it("classifies code_updated, file_touched_elsewhere, untouched, file_deleted, and resolved annotations accurately", () => {
    const annotations: ReviewAnnotation[] = [
      {
        id: "a-hit",
        file: "src/auth.ts",
        startLine: 12,
        endLine: 14,
        kind: "bug",
        comment: "未处理空白 token",
        resolved: false,
        createdAt: "2026-12-11T00:00:00Z"
      },
      {
        id: "a-elsewhere",
        file: "src/auth.ts",
        startLine: 90,
        endLine: 95,
        kind: "risk",
        comment: "日志未脱敏",
        resolved: false,
        createdAt: "2026-12-11T00:01:00Z"
      },
      {
        id: "a-untouched",
        file: "src/router.ts",
        startLine: 5,
        endLine: 5,
        kind: "suggestion",
        comment: "可抽常量",
        resolved: false,
        createdAt: "2026-12-11T00:02:00Z"
      },
      {
        id: "a-deleted",
        file: "src/legacy.ts",
        startLine: 3,
        endLine: 8,
        kind: "question",
        comment: "还要保留吗？",
        resolved: false,
        createdAt: "2026-12-11T00:03:00Z"
      },
      {
        id: "a-done",
        file: "src/auth.ts",
        startLine: 12,
        endLine: 12,
        kind: "bug",
        comment: "已解决",
        resolved: true,
        createdAt: "2026-12-11T00:04:00Z"
      }
    ];

    const diffs: StepFileEditDiff[] = [
      {
        filePath: "src/auth.ts",
        changeKind: "modify",
        additions: 2,
        deletions: 1,
        hunks: [
          {
            oldStart: 11,
            oldLines: 3,
            newStart: 11,
            newLines: 4,
            lines: [
              { kind: "context", oldLine: 11, newLine: 11, text: "export function verify(t: string) {" },
              { kind: "del", oldLine: 12, text: "  return t.length > 0;" },
              { kind: "add", newLine: 12, text: "  if (!t.trim()) return false;" },
              { kind: "add", newLine: 13, text: "  return t.trim().length >= 8;" }
            ]
          }
        ]
      },
      {
        filePath: "src/legacy.ts",
        changeKind: "delete",
        additions: 0,
        deletions: 20,
        hunks: []
      }
    ];

    const report = reconcileReviewAnnotationsWithDiff(annotations, diffs, { scope: "worktree" });
    expect(report.counts).toEqual({
      codeUpdated: 1,
      fileTouchedElsewhere: 1,
      untouched: 1,
      fileDeleted: 1,
      resolved: 1
    });

    const byId = new Map(report.entries.map((e) => [e.annotationId, e]));
    expect(byId.get("a-hit")?.status).toBe("code_updated");
    expect(byId.get("a-hit")?.addedLines).toBe(2);
    expect(byId.get("a-elsewhere")?.status).toBe("file_touched_elsewhere");
    expect(byId.get("a-untouched")?.status).toBe("untouched");
    expect(byId.get("a-deleted")?.status).toBe("file_deleted");
    expect(byId.get("a-done")?.status).toBe("resolved");
  });
});
