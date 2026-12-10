import * as path from "node:path";
import type { TourSession, TourStep } from "@thought-tour/shared";
import {
  extractExplanationLineRef,
  extractStepBridgeBookmarks,
  extractStepTermLinks
} from "./highlight";
import { stepHasNativeDiff } from "./step-diff-logic";

export interface SidebarCommandMessage {
  type: string;
  line?: number;
  endLine?: number;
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
    hasDiff: boolean;
    turnIndex?: number;
    turnPrompt?: string;
    readingOrderRole?: TourStep["readingOrderRole"];
  }>;
  detail: {
    stepIndex: number;
    narrationStatus: TourStep["narrator"]["status"];
    phaseTitle?: string;
    toolSummary: string;
    title: string;
    why: string;
    fileRangeText: string;
    turnIndex?: number;
    turnPrompt?: string;
    readingOrderRole?: TourStep["readingOrderRole"];
    discardedHypothesis?: string;
    focusHint?: string;
    whatFound: string;
    codeExplanation: Array<{
      text: string;
      line?: number;
      endLine?: number;
      term?: string;
    }>;
    hasNativeDiff: boolean;
    diffFiles: Array<{
      filePath: string;
      fileBase: string;
      changeKind: string;
      additions: number;
      deletions: number;
    }>;
    verification?: {
      status: "passed" | "failed";
      summary: string;
      locations: Array<{
        file: string;
        fileBase: string;
        line?: number;
        message?: string;
      }>;
    };
    subagents: Array<{
      id: string;
      label: string;
      agentType?: string;
      status: string;
      stepCount: number;
      summary?: string;
    }>;
    nextStepUsage?: string;
    bridgeBookmarks: Array<{
      line: number;
      nextStepIndex: number;
      nextLabel: string;
      snippet: string;
    }>;
    termLinks: Array<{ label: string; line?: number }>;
    pinnedNotes: Array<{
      id: string;
      question?: string;
      content: string;
    }>;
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

function collectStepSubagents(
  step: TourStep,
  session: TourSession | null
): Array<{
  id: string;
  label: string;
  agentType?: string;
  status: string;
  stepCount: number;
  summary?: string;
}> {
  const runs = session?.subagentRuns ?? [];
  const matched = runs.filter(
    (run) =>
      run.parentStepId === step.id ||
      run.parentStepIndex === step.index ||
      (step.delegation?.runId && run.id === step.delegation.runId)
  );
  if (matched.length > 0) {
    return matched.map((run) => ({
      id: run.id,
      label: run.label,
      agentType: run.agentType,
      status: run.status,
      stepCount: run.stepCount,
      summary: run.summary
    }));
  }
  if (step.delegation) {
    return [
      {
        id: step.delegation.runId,
        label: step.delegation.label || step.delegation.agentType || "子任务",
        agentType: step.delegation.agentType,
        status: step.delegation.status ?? "unknown",
        stepCount: step.delegation.childStepCount ?? 0
      }
    ];
  }
  return [];
}

/** Pure state builder for the Activity Bar sidebar view (shared by host & unit tests). */
export function buildSidebarRenderState(
  connected: boolean,
  session: TourSession | null,
  workbenchOpen: boolean,
  activeTab: "outline" | "detail"
): SidebarRenderState {
  const steps = session?.steps ?? [];
  const idx =
    session && steps.length > 0
      ? Math.max(0, Math.min(session.activeStepIndex, steps.length - 1))
      : 0;
  const step: TourStep | null = steps[idx] ?? null;
  const dossier = session?.dossier;
  const summaryText =
    dossier?.goal?.trim() || session?.task?.trim() || session?.title?.trim() || "";
  const termLinks = step && step.primaryFile ? extractStepTermLinks(step) : [];
  const bridgeBookmarks =
    step && step.primaryFile
      ? extractStepBridgeBookmarks(session, step, step.primaryFile)
      : [];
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

  const codeExplanation = (step?.narrator.codeExplanation ?? [])
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((text) => {
      const ref = extractExplanationLineRef(text);
      return {
        text,
        ...(ref ? { line: ref.line, endLine: ref.endLine, term: ref.term } : {})
      };
    });

  const diffFiles = (step?.editDiff?.files ?? []).map((file) => ({
    filePath: file.filePath,
    fileBase: path.posix.basename(file.filePath.replace(/\\/g, "/")),
    changeKind: file.changeKind,
    additions: file.additions,
    deletions: file.deletions
  }));

  const rawVerify = step?.commandVerification;
  const verification =
    rawVerify && rawVerify.status !== "neutral"
      ? {
          status: rawVerify.status,
          summary: rawVerify.summary,
          locations: (rawVerify.failureLocations ?? []).slice(0, 6).map((loc) => ({
            file: loc.file,
            fileBase: path.posix.basename(loc.file.replace(/\\/g, "/")),
            line: loc.line,
            message: loc.message
          }))
        }
      : undefined;

  const pinnedNotes = (step?.pinnedNotes ?? [])
    .map((note) => ({
      id: note.id,
      question: note.question?.trim() || undefined,
      content: note.content.trim()
    }))
    .filter((note) => note.content.length > 0);

  return {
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
      const hasDiff = stepHasNativeDiff(item);
      return {
        index: i,
        title: cleanStepTitle(item),
        meta,
        metaTitle,
        isPivot: pivotSteps.has(i),
        isEdit:
          item.phase === "edit" ||
          item.actionKind === "edit" ||
          item.actionKind === "write" ||
          hasDiff,
        hasDiff,
        ...(item.turnIndex !== undefined ? { turnIndex: item.turnIndex } : {}),
        ...(item.turnPrompt ? { turnPrompt: item.turnPrompt } : {}),
        ...(item.readingOrderRole ? { readingOrderRole: item.readingOrderRole } : {})
      };
    }),
    detail: step
      ? {
          stepIndex: step.index,
          narrationStatus: step.narrator.status,
          phaseTitle: activePhase?.title,
          toolSummary: step.toolSummary,
          title: cleanStepTitle(step),
          why: step.narrator.why,
          fileRangeText,
          ...(step.turnIndex !== undefined ? { turnIndex: step.turnIndex } : {}),
          ...(step.turnPrompt ? { turnPrompt: step.turnPrompt } : {}),
          ...(step.readingOrderRole ? { readingOrderRole: step.readingOrderRole } : {}),
          discardedHypothesis: step.narrator.discardedHypothesis,
          focusHint: step.narrator.focusHint,
          whatFound: step.narrator.whatFound,
          codeExplanation,
          hasNativeDiff: stepHasNativeDiff(step),
          diffFiles,
          ...(verification ? { verification } : {}),
          subagents: collectStepSubagents(step, session),
          nextStepUsage: step.narrator.nextStepUsage,
          bridgeBookmarks,
          termLinks,
          pinnedNotes,
          pitfalls,
          rawReasoning: step.rawReasoning
        }
      : null
  };
}
