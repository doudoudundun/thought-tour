import type { ReviewAnnotation, StepFileEditDiff, WorkspaceGitDiffScope } from "./types.js";

export type ReviewReconcileStatus =
  | "code_updated"
  | "file_touched_elsewhere"
  | "untouched"
  | "file_deleted"
  | "resolved";

export interface ReviewReconcileEntry {
  annotationId: string;
  file: string;
  startLine: number;
  endLine: number;
  status: ReviewReconcileStatus;
  addedLines: number;
  deletedLines: number;
  summary: string;
}

export interface ReviewReconcileReport {
  checkedAt: string;
  scope: WorkspaceGitDiffScope;
  ref?: string;
  entries: ReviewReconcileEntry[];
  counts: {
    codeUpdated: number;
    fileTouchedElsewhere: number;
    untouched: number;
    fileDeleted: number;
    resolved: number;
  };
}

function normalizePath(file: string): string {
  return file.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

/**
 * Deterministically reconciles existing inline review annotations against a fresh Git diff
 * so reviewers on a second push immediately see which anchored lines were modified, deleted,
 * or left untouched.
 */
export function reconcileReviewAnnotationsWithDiff(
  annotations: readonly ReviewAnnotation[],
  diffFiles: readonly StepFileEditDiff[],
  meta: { scope: WorkspaceGitDiffScope; ref?: string; checkedAt?: string }
): ReviewReconcileReport {
  const fileMap = new Map<string, StepFileEditDiff>();
  for (const file of diffFiles) {
    fileMap.set(normalizePath(file.filePath), file);
  }

  const entries: ReviewReconcileEntry[] = [];
  const counts = {
    codeUpdated: 0,
    fileTouchedElsewhere: 0,
    untouched: 0,
    fileDeleted: 0,
    resolved: 0
  };

  for (const ann of annotations) {
    const startLine = Math.max(1, ann.startLine);
    const endLine = Math.max(startLine, ann.endLine);

    if (ann.resolved) {
      counts.resolved++;
      entries.push({
        annotationId: ann.id,
        file: ann.file,
        startLine,
        endLine,
        status: "resolved",
        addedLines: 0,
        deletedLines: 0,
        summary: "已标记为已解决"
      });
      continue;
    }

    const diff = fileMap.get(normalizePath(ann.file));
    if (!diff) {
      counts.untouched++;
      entries.push({
        annotationId: ann.id,
        file: ann.file,
        startLine,
        endLine,
        status: "untouched",
        addedLines: 0,
        deletedLines: 0,
        summary: "当前差异范围内未触及此文件"
      });
      continue;
    }

    if (diff.changeKind === "delete") {
      counts.fileDeleted++;
      entries.push({
        annotationId: ann.id,
        file: ann.file,
        startLine,
        endLine,
        status: "file_deleted",
        addedLines: 0,
        deletedLines: diff.deletions,
        summary: "目标文件已在最新改动中删除，建议确认是否已解决"
      });
      continue;
    }

    // Check overlap with a +/- 1 line tolerance around the anchored range
    const tolStart = Math.max(1, startLine - 1);
    const tolEnd = endLine + 1;
    let addedNear = 0;
    let deletedNear = 0;

    for (const hunk of diff.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "context") continue;
        const hitNew = line.newLine !== undefined && line.newLine >= tolStart && line.newLine <= tolEnd;
        const hitOld = line.oldLine !== undefined && line.oldLine >= tolStart && line.oldLine <= tolEnd;
        if (hitNew || hitOld) {
          if (line.kind === "add") addedNear++;
          else if (line.kind === "del") deletedNear++;
        }
      }
    }

    if (addedNear > 0 || deletedNear > 0) {
      counts.codeUpdated++;
      entries.push({
        annotationId: ann.id,
        file: ann.file,
        startLine,
        endLine,
        status: "code_updated",
        addedLines: addedNear,
        deletedLines: deletedNear,
        summary: `锚定行附近已更新（+${addedNear}/-${deletedNear} 行），建议复核后标为已解决`
      });
    } else {
      counts.fileTouchedElsewhere++;
      entries.push({
        annotationId: ann.id,
        file: ann.file,
        startLine,
        endLine,
        status: "file_touched_elsewhere",
        addedLines: diff.additions,
        deletedLines: diff.deletions,
        summary: `同文件其它位置有改动（+${diff.additions}/-${diff.deletions} 行），锚定行未直接变化`
      });
    }
  }

  return {
    checkedAt: meta.checkedAt ?? new Date().toISOString(),
    scope: meta.scope,
    ...(meta.ref ? { ref: meta.ref } : {}),
    entries,
    counts
  };
}
