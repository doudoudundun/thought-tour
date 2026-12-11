import { realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TourSession } from "@thought-tour/shared";
import { repositoryRelative } from "./editor-sync";
import { buildCodeLensSpecs } from "./highlight";

export interface CodeLensHost {
  getSession(): TourSession | null;
  getRoot(): string | undefined;
}

/**
 * Surfaces clickable ThoughtTour step anchors, `→ #N` bridge bookmarks,
 * and one-click native Diff shortcuts directly inside VS Code editors.
 */
export class TourCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private cachedRootRaw: string | undefined;
  private cachedRootCanonical: string | undefined;

  constructor(private readonly host: CodeLensHost) {}

  refresh(): void {
    this.emitter.fire();
  }

  private async resolveCanonicalRoot(root: string): Promise<string | undefined> {
    if (this.cachedRootRaw === root && this.cachedRootCanonical) {
      return this.cachedRootCanonical;
    }
    const canonical = await realpath(root).catch(() => undefined);
    this.cachedRootRaw = root;
    this.cachedRootCanonical = canonical;
    return canonical;
  }

  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    if (document.uri.scheme !== "file") return [];
    const session = this.host.getSession();
    const root = session?.repoRoot ?? this.host.getRoot();
    if (!session || !root || !path.isAbsolute(root) || session.steps.length === 0) return [];

    const [canonicalRoot, canonicalFile] = await Promise.all([
      this.resolveCanonicalRoot(root),
      realpath(document.uri.fsPath).catch(() => undefined)
    ]);
    if (token.isCancellationRequested || !canonicalRoot || !canonicalFile) return [];

    const relPath = repositoryRelative(canonicalRoot, canonicalFile);
    if (!relPath) return [];

    const hasMatchingStep = session.steps.some(
      (step) => step.actionKind !== "glob" && step.primaryFile === relPath
    );
    const hasMatchingReview = (session.reviewAnnotations ?? []).some(
      (rev) => !rev.resolved && rev.file === relPath
    );
    if (!hasMatchingStep && !hasMatchingReview) return [];

    const activeIndex = Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1));
    const activeStep = session.steps[activeIndex];
    const needsDocLines =
      activeStep?.actionKind === "read" && activeStep.primaryFile === relPath;
    const docLines = needsDocLines
      ? Array.from({ length: document.lineCount }, (_, idx) => document.lineAt(idx).text)
      : undefined;

    const specs = buildCodeLensSpecs(session, relPath, docLines);
    const lenses: vscode.CodeLens[] = [];
    for (const spec of specs) {
      if (spec.line1 < 1 || spec.line1 > document.lineCount) continue;
      const line0 = spec.line1 - 1;
      const range = new vscode.Range(line0, 0, line0, 0);
      lenses.push(
        new vscode.CodeLens(range, {
          title: spec.title,
          tooltip: spec.tooltip,
          command: spec.command,
          arguments: spec.arguments
        })
      );
    }
    return lenses;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
