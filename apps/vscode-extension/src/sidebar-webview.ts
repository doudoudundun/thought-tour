import * as path from "node:path";
import * as vscode from "vscode";
import type { TourSession, TourStep } from "@thought-tour/shared";
import { extractStepTermLinks } from "./highlight";
import { buildSidebarShellHtml } from "./sidebar-template";

export interface SidebarCommandMessage {
  type: string;
  line?: number;
  term?: string;
  file?: string;
  index?: number;
  tab?: "outline" | "detail";
}

export interface SidebarRenderState {
  connected: boolean;
  workbenchOpen: boolean;
  activeTab: "outline" | "detail";
  sessionId: string | null;
  summaryText: string;
  liveFollow: boolean;
  activeIndex: number;
  intentParts: string[];
  gapCount: number;
  subGoals: Array<{
    id: string;
    title: string;
    status: string;
    summary?: string;
    firstStep?: number;
    firstFile?: string;
  }>;
  gaps: Array<{
    area: string;
    reason: string;
    file?: string;
    fileBase?: string;
  }>;
  phases: Array<{
    title: string;
    summary: string;
    startStep: number;
    endStep: number;
    editCount?: number;
    pivotCount: number;
  }>;
  steps: Array<{
    index: number;
    title: string;
    meta: string;
    metaTitle: string;
    isPivot: boolean;
    isEdit: boolean;
  }>;
  detail: {
    phaseTitle?: string;
    toolSummary: string;
    title: string;
    why: string;
    fileRangeText: string;
    discardedHypothesis?: string;
    focusHint?: string;
    whatFound: string;
    nextStepUsage?: string;
    termLinks: Array<{ label: string; line?: number }>;
    pitfalls: string[];
    rawReasoning: string;
  } | null;
}

export function cleanStepTitle(step: TourStep): string {
  const title = step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim();
  return title || step.toolSummary;
}

export function sidebarStepMeta(step: TourStep): string {
  const parts: string[] = [];
  const normPrimary = step.primaryFile ? step.primaryFile.replace(/\\/g, "/") : "";
  const base = normPrimary ? path.posix.basename(normPrimary) : "";
  let summary = step.toolSummary.trim();
  if (summary && normPrimary && base && summary.includes(normPrimary)) {
    summary = summary.replace(normPrimary, base);
  }
  if (summary) parts.push(summary);

  const range = step.focusRange
    ? step.focusRange.endLine && step.focusRange.endLine !== step.focusRange.startLine
      ? `L${step.focusRange.startLine}-${step.focusRange.endLine}`
      : `L${step.focusRange.startLine}`
    : "";

  if (base) {
    const alreadyMentionsBase = summary.includes(base);
    if (alreadyMentionsBase) {
      if (range) parts.push(range);
    } else {
      parts.push(range ? `${base}:${range}` : base);
    }
  } else if (range) {
    parts.push(range);
  }
  return parts.join(" · ");
}

/**
 * Provides the Activity Bar ThoughtTour sidebar view and dispatches incremental state
 * updates into the preloaded webview shell.
 */
export class GuideWebviewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private readonly onCommand: (cmd: SidebarCommandMessage) => void;
  private lastState: SidebarRenderState | null = null;
  private tabOverride: "outline" | "detail" | null = null;
  private lastWorkbenchOpen = false;
  private shellInitialized = false;

  constructor(onCommand: (cmd: SidebarCommandMessage) => void) {
    this.onCommand = onCommand;
  }

  setTabOverride(tab?: "outline" | "detail"): void {
    this.tabOverride = tab ?? null;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.shellInitialized = true;
    webviewView.webview.options = { enableScripts: true };
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.shellInitialized = false;
      }
    });
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "ready") {
        if (this.lastState) {
          void webviewView.webview.postMessage({ type: "render", state: this.lastState });
        }
        return;
      }
      this.onCommand(msg as SidebarCommandMessage);
    });
    webviewView.webview.html = buildSidebarShellHtml(this.lastState);
    if (this.lastState) {
      void webviewView.webview.postMessage({ type: "render", state: this.lastState });
    }
  }

  render(connected: boolean, session: TourSession | null, workbenchOpen = false): void {
    if (this.lastWorkbenchOpen !== workbenchOpen) {
      this.tabOverride = null;
      this.lastWorkbenchOpen = workbenchOpen;
    }
    const steps = session?.steps ?? [];
    const idx =
      session && steps.length > 0
        ? Math.max(0, Math.min(session.activeStepIndex, steps.length - 1))
        : 0;
    const step: TourStep | null = steps[idx] ?? null;
    const dossier = session?.dossier;
    const summaryText =
      dossier?.goal?.trim() || session?.task?.trim() || session?.title?.trim() || "";
    const activeTab: "outline" | "detail" =
      this.tabOverride ?? (workbenchOpen ? "outline" : "detail");
    const termLinks = step && step.primaryFile ? extractStepTermLinks(step) : [];
    const pitfalls = (step?.narrator.pitfalls ?? []).map((item) => item.trim()).filter(Boolean);
    const pivotSteps = new Set<number>(
      (dossier?.structuredPivots ?? []).map((p) => p.stepIndex)
    );
    steps.forEach((item, i) => {
      if (item.narrator.discardedHypothesis?.trim()) pivotSteps.add(i);
    });
    const rawPhases = dossier?.phases ?? [];
    const activePhase = rawPhases.find((p) => idx >= p.startStep && idx <= p.endStep);
    const validGroupedPhases =
      rawPhases.length > 0 && rawPhases[rawPhases.length - 1]?.endStep === steps.length - 1;
    const subGoals = dossier?.subGoals ?? [];
    const gaps = dossier?.coverageGaps ?? [];
    const cov = dossier?.coverageStats;

    const intentParts: string[] = [];
    if (cov && cov.totalModules > 0) {
      intentParts.push(`覆盖 ${cov.visitedModules.length}/${cov.totalModules} 模块`);
    } else if (subGoals.length > 0) {
      const done = subGoals.filter((g) => g.status === "verified").length;
      intentParts.push(`子目标 ${done}/${subGoals.length}`);
    }
    if (pivotSteps.size > 0) intentParts.push(`${pivotSteps.size} 转折`);

    const fileRangeText = step?.primaryFile
      ? `${step.primaryFile}${
          step.focusRange ? `:${step.focusRange.startLine}-${step.focusRange.endLine}` : ""
        }`
      : "";

    const nextState: SidebarRenderState = {
      connected,
      workbenchOpen,
      activeTab,
      sessionId: session?.id ?? null,
      summaryText,
      liveFollow: Boolean(session?.liveFollow),
      activeIndex: idx,
      intentParts,
      gapCount: gaps.length,
      subGoals: subGoals.map((g) => ({
        id: g.id,
        title: g.title,
        status: g.status,
        summary: g.summary,
        firstStep: g.stepIndices[0],
        firstFile: g.files[0]
      })),
      gaps: gaps.map((gap) => {
        const file = gap.suggestedFiles?.[0];
        return {
          area: gap.area,
          reason: gap.reason,
          ...(file ? { file, fileBase: path.posix.basename(file) } : {})
        };
      }),
      phases: validGroupedPhases
        ? rawPhases.map((phase) => ({
            title: phase.title,
            summary: phase.summary,
            startStep: phase.startStep,
            endStep: phase.endStep,
            editCount: phase.editCount,
            pivotCount: phase.pivotStepIndices?.length ?? 0
          }))
        : [],
      steps: steps.map((item, i) => {
        const meta = sidebarStepMeta(item);
        const metaTitle = item.primaryFile
          ? `${item.toolSummary ? `${item.toolSummary} · ` : ""}${item.primaryFile}${
              item.focusRange ? `:L${item.focusRange.startLine}-${item.focusRange.endLine}` : ""
            }`
          : meta;
        return {
          index: i,
          title: cleanStepTitle(item),
          meta,
          metaTitle,
          isPivot: pivotSteps.has(i),
          isEdit: item.phase === "edit" || item.actionKind === "edit" || item.actionKind === "write"
        };
      }),
      detail: step
        ? {
            phaseTitle: activePhase?.title,
            toolSummary: step.toolSummary,
            title: cleanStepTitle(step),
            why: step.narrator.why,
            fileRangeText,
            discardedHypothesis: step.narrator.discardedHypothesis,
            focusHint: step.narrator.focusHint,
            whatFound: step.narrator.whatFound,
            nextStepUsage: step.narrator.nextStepUsage,
            termLinks,
            pitfalls,
            rawReasoning: step.rawReasoning
          }
        : null
    };

    this.lastState = nextState;
    if (this.view && this.shellInitialized) {
      void this.view.webview.postMessage({ type: "render", state: nextState });
    }
  }
}
