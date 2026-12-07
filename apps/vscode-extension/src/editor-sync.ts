import { realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TourStep } from "@thought-tour/shared";
import { findTermMatchesInLines, safeRelativePath } from "./highlight";
import { cleanStepTitle } from "./sidebar-webview";
import type { HoverTarget, OpenFile } from "./workbench";

export function repositoryRelative(root: string, file: string): string | undefined {
  const relativePath = path.relative(root, file).split(path.sep).join("/");
  return safeRelativePath(relativePath) ? relativePath : undefined;
}

export function optionalLine(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function documentLines(doc: vscode.TextDocument): string[] {
  return Array.from({ length: doc.lineCount }, (_, index) => doc.lineAt(index).text);
}

export interface EditorSyncHost {
  isDisposed(): boolean;
  isWorkbenchOpen(): boolean;
  getSessionRoot(): string | undefined;
  getCurrentRoot(): string | undefined;
}

/**
 * Synchronizes active ThoughtTour steps and interactive symbol hover previews
 * to native VS Code editor selections, decorations, and inline CodeLens-like hints.
 */
export class EditorSyncController implements vscode.Disposable {
  private decoratedEditor: vscode.TextEditor | undefined;
  private hoverEditor: vscode.TextEditor | undefined;
  private revealVersion = 0;
  private hoverVersion = 0;

  private readonly focusBoxDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    dark: { backgroundColor: "rgba(138, 218, 195, 0.11)", borderColor: "#8adac3" },
    light: { backgroundColor: "rgba(20, 123, 102, 0.10)", borderColor: "#147b66" }
  });

  private readonly wideFocusDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "solid",
    dark: { backgroundColor: "rgba(138, 218, 195, 0.04)", borderColor: "rgba(138, 218, 195, 0.55)" },
    light: { backgroundColor: "rgba(20, 123, 102, 0.045)", borderColor: "rgba(20, 123, 102, 0.52)" }
  });

  private readonly hoverLineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "solid",
    dark: { backgroundColor: "rgba(45, 212, 191, 0.10)", borderColor: "rgba(45, 212, 191, 0.72)" },
    light: { backgroundColor: "rgba(13, 148, 136, 0.09)", borderColor: "rgba(13, 148, 136, 0.68)" }
  });

  private readonly termHighlightDecoration = vscode.window.createTextEditorDecorationType({
    borderRadius: "3px",
    dark: { backgroundColor: "rgba(45, 212, 191, 0.24)", border: "1px solid rgba(45, 212, 191, 0.72)" },
    light: { backgroundColor: "rgba(13, 148, 136, 0.18)", border: "1px solid rgba(13, 148, 136, 0.64)" }
  });

  private readonly inlineHintDecoration = vscode.window.createTextEditorDecorationType({});

  constructor(private readonly host: EditorSyncHost) {}

  private applyTermHighlight(
    editor: vscode.TextEditor,
    startLine1: number,
    endLine1: number,
    term?: string
  ): void {
    const clean = term?.trim();
    if (!clean) {
      editor.setDecorations(this.termHighlightDecoration, []);
      return;
    }
    const matches = findTermMatchesInLines(documentLines(editor.document), startLine1, endLine1, clean);
    editor.setDecorations(
      this.termHighlightDecoration,
      matches.map((match) => new vscode.Range(match.line0, match.startCol, match.line0, match.endCol))
    );
  }

  async resolveWorkspacePath(
    root: string | undefined,
    relPath: unknown
  ): Promise<{ absPath: string; canonicalFile: string } | undefined> {
    if (!root || !path.isAbsolute(root) || !safeRelativePath(relPath)) return undefined;
    const absPath = path.resolve(root, relPath);
    const [canonicalRoot, canonicalFile] = await Promise.all([
      realpath(root).catch(() => undefined),
      realpath(absPath).catch(() => undefined)
    ]);
    if (!canonicalRoot || !canonicalFile || !repositoryRelative(canonicalRoot, canonicalFile)) {
      return undefined;
    }
    return { absPath, canonicalFile };
  }

  async revealFile(
    relPath: unknown,
    start?: number,
    end?: number,
    step?: TourStep,
    term?: string
  ): Promise<void> {
    const root = step ? this.host.getSessionRoot() : this.host.getCurrentRoot();
    if (!optionalLine(start) || !optionalLine(end)) return;
    if (start !== undefined && end !== undefined && end < start) return;
    const version = ++this.revealVersion;
    try {
      const resolved = await this.resolveWorkspacePath(root, relPath);
      if (!resolved || version !== this.revealVersion || this.host.isDisposed()) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absPath));
      if (version !== this.revealVersion || this.host.isDisposed()) return;
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: this.host.isWorkbenchOpen() ? vscode.ViewColumn.One : undefined,
        preserveFocus: true,
        preview: true
      });
      if (version !== this.revealVersion || this.host.isDisposed()) return;

      const first1 = Math.max(1, Math.min(doc.lineCount, start ?? end ?? 1));
      const last1 = Math.max(first1, Math.min(doc.lineCount, end ?? first1));
      const startLine0 = first1 - 1;
      const endLine0 = last1 - 1;
      const focusRange = new vscode.Range(startLine0, 0, endLine0, doc.lineAt(endLine0).text.length);

      if (this.hoverEditor) {
        this.hoverEditor.setDecorations(this.hoverLineDecoration, []);
        if (this.hoverEditor !== editor) this.hoverEditor.setDecorations(this.termHighlightDecoration, []);
        this.hoverEditor = undefined;
      }
      if (this.decoratedEditor && this.decoratedEditor !== editor) {
        this.decoratedEditor.setDecorations(this.focusBoxDecoration, []);
        this.decoratedEditor.setDecorations(this.wideFocusDecoration, []);
        this.decoratedEditor.setDecorations(this.inlineHintDecoration, []);
        this.decoratedEditor.setDecorations(this.termHighlightDecoration, []);
      }

      this.decoratedEditor = editor;
      editor.revealRange(
        focusRange,
        step ? vscode.TextEditorRevealType.InCenterIfOutsideViewport : vscode.TextEditorRevealType.InCenter
      );
      if (last1 - first1 + 1 > 35) {
        editor.setDecorations(this.focusBoxDecoration, []);
        editor.setDecorations(this.wideFocusDecoration, [focusRange]);
      } else {
        editor.setDecorations(this.wideFocusDecoration, []);
        editor.setDecorations(this.focusBoxDecoration, [focusRange]);
      }
      editor.setDecorations(this.hoverLineDecoration, []);
      this.applyTermHighlight(editor, first1, last1, term);

      if (!step) {
        editor.setDecorations(this.inlineHintDecoration, []);
        return;
      }

      const rawTitle = cleanStepTitle(step);
      const rangeTag = step.focusRange
        ? step.focusRange.endLine && step.focusRange.endLine !== step.focusRange.startLine
          ? ` · L${step.focusRange.startLine}-${step.focusRange.endLine}`
          : ` · L${step.focusRange.startLine}`
        : "";
      const hover = new vscode.MarkdownString(
        `**ThoughtTour #${step.index + 1}** ${rawTitle}${
          step.narrator.why ? `\n\n${step.narrator.why}` : ""
        }`
      );
      hover.isTrusted = false;
      const anchorLineLen = doc.lineAt(startLine0).text.length;
      const hintPos = new vscode.Range(startLine0, anchorLineLen, startLine0, anchorLineLen);
      editor.setDecorations(this.inlineHintDecoration, [
        {
          range: hintPos,
          hoverMessage: hover,
          renderOptions: {
            after: {
              contentText: `// #${step.index + 1}${rangeTag}`,
              color: new vscode.ThemeColor("editorCodeLens.foreground"),
              fontStyle: "italic",
              margin: "0 0 0 14px"
            }
          }
        }
      ]);
    } catch {
      // The editor file may have been moved or closed.
    }
  }

  private async restoreFallbackHighlight(fallback: OpenFile | undefined): Promise<void> {
    if (!fallback?.relPath || !fallback.term?.trim()) return;
    if (!optionalLine(fallback.line) || !optionalLine(fallback.endLine)) return;
    const resolved = await this.resolveWorkspacePath(this.host.getCurrentRoot(), fallback.relPath).catch(
      () => undefined
    );
    if (!resolved || this.host.isDisposed()) return;
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.scheme !== "file") continue;
      const canonicalDoc = await realpath(editor.document.uri.fsPath).catch(() => undefined);
      if (canonicalDoc !== resolved.canonicalFile) continue;
      const start1 = fallback.line ?? 1;
      const end1 = Math.max(start1, fallback.endLine ?? start1);
      this.applyTermHighlight(editor, start1, end1, fallback.term);
      this.hoverEditor = editor;
      return;
    }
  }

  async handleHoverTarget(target: HoverTarget): Promise<void> {
    const version = ++this.hoverVersion;
    if (target.clear || !target.relPath) {
      if (this.hoverEditor) {
        this.hoverEditor.setDecorations(this.hoverLineDecoration, []);
        this.hoverEditor.setDecorations(this.termHighlightDecoration, []);
        this.hoverEditor = undefined;
      }
      if (this.decoratedEditor) {
        this.decoratedEditor.setDecorations(this.hoverLineDecoration, []);
        this.decoratedEditor.setDecorations(this.termHighlightDecoration, []);
      }
      await this.restoreFallbackHighlight(target.fallback);
      return;
    }

    if (!optionalLine(target.line) || !optionalLine(target.endLine)) return;
    if (target.line !== undefined && target.endLine !== undefined && target.endLine < target.line) return;
    try {
      const resolved = await this.resolveWorkspacePath(this.host.getCurrentRoot(), target.relPath);
      if (!resolved || version !== this.hoverVersion || this.host.isDisposed()) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.absPath));
      if (version !== this.hoverVersion || this.host.isDisposed()) return;
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: this.host.isWorkbenchOpen() ? vscode.ViewColumn.One : undefined,
        preserveFocus: true,
        preview: true
      });
      if (version !== this.hoverVersion || this.host.isDisposed()) return;

      const first1 = Math.max(1, Math.min(doc.lineCount, target.line ?? target.endLine ?? 1));
      const last1 = Math.max(first1, Math.min(doc.lineCount, target.endLine ?? first1));
      const hoverRange = new vscode.Range(first1 - 1, 0, last1 - 1, doc.lineAt(last1 - 1).text.length);

      if (this.hoverEditor && this.hoverEditor !== editor) {
        this.hoverEditor.setDecorations(this.hoverLineDecoration, []);
        this.hoverEditor.setDecorations(this.termHighlightDecoration, []);
      }
      if (this.decoratedEditor && this.decoratedEditor !== editor) {
        this.decoratedEditor.setDecorations(this.hoverLineDecoration, []);
        this.decoratedEditor.setDecorations(this.termHighlightDecoration, []);
      }

      this.hoverEditor = editor;
      editor.revealRange(hoverRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      editor.setDecorations(this.hoverLineDecoration, [hoverRange]);
      this.applyTermHighlight(editor, first1, last1, target.term);
    } catch {
      // Ignore transient hover target resolution failures.
    }
  }

  revealStep(step: TourStep | null): void {
    if (step?.primaryFile) {
      void this.revealFile(step.primaryFile, step.focusRange?.startLine, step.focusRange?.endLine, step);
    }
  }

  dispose(): void {
    this.focusBoxDecoration.dispose();
    this.wideFocusDecoration.dispose();
    this.hoverLineDecoration.dispose();
    this.termHighlightDecoration.dispose();
    this.inlineHintDecoration.dispose();
  }
}
