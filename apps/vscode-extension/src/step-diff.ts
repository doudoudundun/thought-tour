import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TourSession } from "@thought-tour/shared";
import type { EditorSyncController } from "./editor-sync";
import { safeRelativePath } from "./highlight";
import { buildStepDiffPair, pickStepFileDiff } from "./step-diff-logic";

export const DIFF_URI_SCHEME = "thought-tour-diff";
const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DOCUMENTS = 48;

export interface StepDiffHost {
  isDisposed(): boolean;
  isWorkbenchOpen(): boolean;
  getSession(): TourSession | null;
  getSessionRoot(): string | undefined;
  getCurrentRoot(): string | undefined;
  resolveWorkspacePath: EditorSyncController["resolveWorkspacePath"];
}

/**
 * Provides virtual read-only `before` / `after` snapshots for `vscode.diff`
 * so ThoughtTour edit/diff steps open directly in VS Code's native side-by-side diff editor.
 */
export class StepDiffController implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly documents = new Map<string, string>();

  constructor(private readonly host: StepDiffHost) {}

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.documents.get(uri.toString()) ?? "";
  }

  private putDocument(uri: vscode.Uri, content: string): void {
    const key = uri.toString();
    if (this.documents.has(key)) {
      this.documents.delete(key);
    }
    this.documents.set(key, content);
    while (this.documents.size > MAX_CACHED_DOCUMENTS) {
      const oldest = this.documents.keys().next().value;
      if (oldest === undefined) break;
      this.documents.delete(oldest);
    }
    this.emitter.fire(uri);
  }

  async openStepDiff(stepIndex?: number, relPath?: string): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    const session = this.host.getSession();
    if (!session || session.steps.length === 0) {
      void vscode.window.showInformationMessage("ThoughtTour 当前没有加载的会话。");
      return false;
    }

    const idx =
      typeof stepIndex === "number" && Number.isSafeInteger(stepIndex)
        ? Math.max(0, Math.min(session.steps.length - 1, stepIndex))
        : Math.max(0, Math.min(session.steps.length - 1, session.activeStepIndex));
    const step = session.steps[idx];
    if (!step) return false;

    const requestedPath = typeof relPath === "string" && safeRelativePath(relPath) ? relPath : undefined;
    let fileDiff = pickStepFileDiff(step, requestedPath);

    // If the step edits multiple files and no specific file was requested, let the user pick when >1.
    const diffFiles = step.editDiff?.files ?? [];
    if (!requestedPath && diffFiles.length > 1) {
      const picked = await vscode.window.showQuickPick(
        diffFiles.map((item) => ({
          label: path.posix.basename(item.filePath),
          description: `${item.filePath} (+${item.additions}/-${item.deletions})`,
          item
        })),
        { placeHolder: `选择步骤 #${step.index + 1} 要对比的文件（共 ${diffFiles.length} 个）` }
      );
      if (!picked) return false;
      fileDiff = picked.item;
    }

    if (!fileDiff || !safeRelativePath(fileDiff.filePath)) {
      void vscode.window.showInformationMessage(`步骤 #${step.index + 1} 没有可展示的代码 Diff。`);
      return false;
    }

    const root = this.host.getSessionRoot() ?? this.host.getCurrentRoot();
    let currentText: string | undefined;
    if (root && fileDiff.changeKind !== "delete") {
      const resolved = await this.host.resolveWorkspacePath(root, fileDiff.filePath).catch(() => undefined);
      if (resolved) {
        const info = await stat(resolved.canonicalFile).catch(() => undefined);
        if (info?.isFile() && info.size <= MAX_DIFF_FILE_BYTES) {
          currentText = await readFile(resolved.canonicalFile, "utf8").catch(() => undefined);
        }
      }
    }

    if (this.host.isDisposed()) return false;
    const pair = buildStepDiffPair(fileDiff, currentText);
    const safeSessionId = encodeURIComponent(session.id);
    const safeStepId = encodeURIComponent(step.id);
    const uriSuffix = pair.filePath
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");

    const beforeUri = vscode.Uri.from({
      scheme: DIFF_URI_SCHEME,
      path: `/before/${safeSessionId}/${safeStepId}/${uriSuffix}`,
      query: `step=${step.index}&side=before`
    });
    const afterUri = vscode.Uri.from({
      scheme: DIFF_URI_SCHEME,
      path: `/after/${safeSessionId}/${safeStepId}/${uriSuffix}`,
      query: `step=${step.index}&side=after`
    });

    this.putDocument(beforeUri, pair.before);
    this.putDocument(afterUri, pair.after);

    const base = path.posix.basename(pair.filePath);
    const modeTag = pair.mode === "hunks" ? " · 片段" : "";
    const diffTitle = `ThoughtTour #${step.index + 1}: ${base} (+${pair.additions}/-${pair.deletions}${modeTag})`;

    const options: vscode.TextDocumentShowOptions = {
      viewColumn: this.host.isWorkbenchOpen() ? vscode.ViewColumn.One : undefined,
      preview: true,
      preserveFocus: false
    };
    if (pair.firstChangedLine && pair.firstChangedLine > 1) {
      const line0 = pair.firstChangedLine - 1;
      options.selection = new vscode.Range(line0, 0, line0, 0);
    }

    await vscode.commands.executeCommand("vscode.diff", beforeUri, afterUri, diffTitle, options);
    return true;
  }

  dispose(): void {
    this.documents.clear();
    this.emitter.dispose();
  }
}
