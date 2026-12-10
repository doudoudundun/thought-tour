import { realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TourSession, TourStep } from "@thought-tour/shared";
import {
  collectSameFileStepRanges,
  extractStepBridgeBookmarks,
  findTermMatchesInLines,
  safeRelativePath
} from "./highlight";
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
  getSession(): TourSession | null;
  getSessionRoot(): string | undefined;
  getCurrentRoot(): string | undefined;
}

/**
 * Synchronizes active ThoughtTour steps, bridge bookmarks, same-file step ranges,
 * Overview Ruler markers, and interactive symbol hover previews to native VS Code editors.
 */
export class EditorSyncController implements vscode.Disposable {
  private decoratedEditor: vscode.TextEditor | undefined;
  private hoverEditor: vscode.TextEditor | undefined;
  private readonly sessionMarkedEditors = new Set<vscode.TextEditor>();
  private revealVersion = 0;
  private hoverVersion = 0;
  private visibleRefreshVersion = 0;

  private readonly focusBoxDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    overviewRulerLane: vscode.OverviewRulerLane.Center,
    dark: {
      backgroundColor: "rgba(138, 218, 195, 0.11)",
      borderColor: "#8adac3",
      overviewRulerColor: "rgba(52, 211, 153, 0.90)"
    },
    light: {
      backgroundColor: "rgba(20, 123, 102, 0.10)",
      borderColor: "#147b66",
      overviewRulerColor: "rgba(5, 150, 105, 0.85)"
    }
  });

  private readonly wideFocusDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "solid",
    overviewRulerLane: vscode.OverviewRulerLane.Center,
    dark: {
      backgroundColor: "rgba(138, 218, 195, 0.04)",
      borderColor: "rgba(138, 218, 195, 0.55)",
      overviewRulerColor: "rgba(52, 211, 153, 0.50)"
    },
    light: {
      backgroundColor: "rgba(20, 123, 102, 0.045)",
      borderColor: "rgba(20, 123, 102, 0.52)",
      overviewRulerColor: "rgba(5, 150, 105, 0.48)"
    }
  });

  private readonly otherStepDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "dotted",
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    dark: {
      borderColor: "rgba(148, 163, 184, 0.36)",
      overviewRulerColor: "rgba(148, 163, 184, 0.42)"
    },
    light: {
      borderColor: "rgba(100, 116, 139, 0.34)",
      overviewRulerColor: "rgba(100, 116, 139, 0.40)"
    }
  });

  private readonly bridgeBookmarkDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    dark: {
      backgroundColor: "rgba(251, 191, 36, 0.08)",
      borderColor: "rgba(251, 191, 36, 0.78)",
      overviewRulerColor: "rgba(251, 191, 36, 0.90)"
    },
    light: {
      backgroundColor: "rgba(217, 119, 6, 0.08)",
      borderColor: "rgba(217, 119, 6, 0.72)",
      overviewRulerColor: "rgba(217, 119, 6, 0.85)"
    }
  });

  private readonly hoverLineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: "0 0 0 2px",
    borderStyle: "solid",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    dark: {
      backgroundColor: "rgba(45, 212, 191, 0.10)",
      borderColor: "rgba(45, 212, 191, 0.72)",
      overviewRulerColor: "rgba(45, 212, 191, 0.72)"
    },
    light: {
      backgroundColor: "rgba(13, 148, 136, 0.09)",
      borderColor: "rgba(13, 148, 136, 0.68)",
      overviewRulerColor: "rgba(13, 148, 136, 0.68)"
    }
  });

  private readonly termHighlightDecoration = vscode.window.createTextEditorDecorationType({
    borderRadius: "3px",
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    dark: {
      backgroundColor: "rgba(45, 212, 191, 0.24)",
      border: "1px solid rgba(45, 212, 191, 0.72)",
      overviewRulerColor: "rgba(45, 212, 191, 0.92)"
    },
    light: {
      backgroundColor: "rgba(13, 148, 136, 0.18)",
      border: "1px solid rgba(13, 148, 136, 0.64)",
      overviewRulerColor: "rgba(13, 148, 136, 0.88)"
    }
  });

  private readonly inlineHintDecoration = vscode.window.createTextEditorDecorationType({});

  constructor(private readonly host: EditorSyncHost) {}

  private applySessionFileMarkers(
    editor: vscode.TextEditor,
    relPath: string,
    session: TourSession | null
  ): void {
    if (!session || session.steps.length === 0) {
      editor.setDecorations(this.otherStepDecoration, []);
      editor.setDecorations(this.bridgeBookmarkDecoration, []);
      this.sessionMarkedEditors.delete(editor);
      return;
    }

    const doc = editor.document;
    const activeIndex = Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1));
    const activeStep = session.steps[activeIndex] ?? null;

    const otherRanges = collectSameFileStepRanges(session, relPath, activeIndex);
    const otherDecorations: vscode.DecorationOptions[] = [];
    for (const item of otherRanges) {
      if (item.startLine > doc.lineCount) continue;
      const start0 = Math.max(0, item.startLine - 1);
      const end0 = Math.max(start0, Math.min(doc.lineCount - 1, item.endLine - 1));
      const hover = new vscode.MarkdownString(
        `**ThoughtTour #${item.stepIndex + 1}** ${item.title}${
          item.symbolName ? ` (\`${item.symbolName}\`)` : ""
        }\n\n同文件其它步骤 · L${item.startLine}-${item.endLine}`
      );
      hover.isTrusted = false;
      otherDecorations.push({
        range: new vscode.Range(start0, 0, end0, doc.lineAt(end0).text.length),
        hoverMessage: hover
      });
    }

    const bridgeDecorations: vscode.DecorationOptions[] = [];
    if (activeStep && activeStep.actionKind === "read" && activeStep.primaryFile === relPath) {
      const bookmarks = extractStepBridgeBookmarks(
        session,
        activeStep,
        relPath,
        documentLines(doc)
      );
      for (const bm of bookmarks) {
        if (bm.line < 1 || bm.line > doc.lineCount) continue;
        const line0 = bm.line - 1;
        const lineLen = doc.lineAt(line0).text.length;
        const hover = new vscode.MarkdownString(
          `**接线书签 → #${bm.nextStepIndex + 1}** ${bm.nextLabel}\n\n点击该行上方的 CodeLens \`→ #${bm.nextStepIndex + 1}\` 可直接跳转到下一步。`
        );
        hover.isTrusted = false;
        bridgeDecorations.push({
          range: new vscode.Range(line0, 0, line0, lineLen),
          hoverMessage: hover,
          renderOptions: {
            after: {
              contentText: `  → #${bm.nextStepIndex + 1} ${bm.nextLabel}`,
              color: new vscode.ThemeColor("charts.yellow"),
              fontStyle: "italic",
              margin: "0 0 0 12px"
            }
          }
        });
      }
    }

    editor.setDecorations(this.otherStepDecoration, otherDecorations);
    editor.setDecorations(this.bridgeBookmarkDecoration, bridgeDecorations);
    if (otherDecorations.length > 0 || bridgeDecorations.length > 0) {
      this.sessionMarkedEditors.add(editor);
    } else {
      this.sessionMarkedEditors.delete(editor);
    }
  }

  /** Refreshes same-file step ranges and bridge bookmark markers across all visible workspace editors. */
  async refreshVisibleEditors(): Promise<void> {
    const version = ++this.visibleRefreshVersion;
    const session = this.host.getSession();
    const root = session?.repoRoot ?? this.host.getCurrentRoot();

    if (!session || !root || !path.isAbsolute(root) || session.steps.length === 0) {
      for (const editor of this.sessionMarkedEditors) {
        try {
          editor.setDecorations(this.otherStepDecoration, []);
          editor.setDecorations(this.bridgeBookmarkDecoration, []);
        } catch {
          // Editor may already be disposed.
        }
      }
      this.sessionMarkedEditors.clear();
      return;
    }

    const canonicalRoot = await realpath(root).catch(() => undefined);
    if (!canonicalRoot || version !== this.visibleRefreshVersion || this.host.isDisposed()) return;

    const visibleSet = new Set(vscode.window.visibleTextEditors);
    for (const editor of [...this.sessionMarkedEditors]) {
      if (!visibleSet.has(editor)) this.sessionMarkedEditors.delete(editor);
    }

    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.scheme !== "file") continue;
      const canonicalFile = await realpath(editor.document.uri.fsPath).catch(() => undefined);
      if (version !== this.visibleRefreshVersion || this.host.isDisposed()) return;
      const relPath = canonicalFile ? repositoryRelative(canonicalRoot, canonicalFile) : undefined;
      if (!relPath) {
        editor.setDecorations(this.otherStepDecoration, []);
        editor.setDecorations(this.bridgeBookmarkDecoration, []);
        this.sessionMarkedEditors.delete(editor);
        continue;
      }
      this.applySessionFileMarkers(editor, relPath, session);
    }
  }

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
        this.decoratedEditor.setDecorations(this.bridgeBookmarkDecoration, []);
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
      if (typeof relPath === "string") {
        this.applySessionFileMarkers(editor, relPath, this.host.getSession());
      }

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
    this.otherStepDecoration.dispose();
    this.bridgeBookmarkDecoration.dispose();
    this.hoverLineDecoration.dispose();
    this.termHighlightDecoration.dispose();
    this.inlineHintDecoration.dispose();
    this.sessionMarkedEditors.clear();
  }
}
