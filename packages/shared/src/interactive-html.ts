import { aggregateSessionChanges, extractStepEditDiff, renderStepEditDiffUnified } from "./diff-utils.js";
import { resolveStepCommandVerification } from "./command-verification.js";
import { DOSSIER_RULE_VERSION, hasSecretPathSegment, NARRATOR_RULE_VERSION } from "./hygiene-rules.js";
import type {
  CodeGraph,
  CommandVerificationKind,
  CommandVerificationStatus,
  FileChangeKind,
  FileContentResponse,
  FocusRange,
  ReviewAnnotation,
  ReviewAnnotationKind,
  SessionDossier,
  SessionStageKind,
  SessionSubGoal,
  StepActionKind,
  StepCommandVerification,
  StepDiffHunk,
  StepDiffLine,
  StepEditDiff,
  StepFileEditDiff,
  StepPhase,
  StepPinnedNote,
  TourSession,
  TourSourceKind,
  TourStep
} from "./types.js";

export const INTERACTIVE_HTML_VERSION = "0.2.0";

const MAX_IMPORT_HTML_BYTES = 16 * 1024 * 1024;
const MAX_IMPORT_STEPS = 250;
const MAX_IMPORT_REVIEWS = 500;
const VALID_PHASES = new Set<StepPhase>(["think", "search", "read", "edit", "command", "plan", "delegate"]);
const VALID_ACTION_KINDS = new Set<StepActionKind>([
  "thought",
  "grep",
  "glob",
  "read",
  "edit",
  "write",
  "bash",
  "deps",
  "summary",
  "delegate"
]);
const VALID_STAGE_KINDS = new Set<SessionStageKind>(["discover", "implement", "verify", "plan"]);
const VALID_VERIFICATION_KINDS = new Set<CommandVerificationKind>([
  "test",
  "build",
  "typecheck",
  "lint",
  "git",
  "command"
]);
const VALID_REVIEW_KINDS = new Set<ReviewAnnotationKind>(["bug", "risk", "question", "suggestion"]);
const VALID_CHANGE_KINDS = new Set<FileChangeKind>(["modify", "create", "delete", "rename"]);

export interface ExportedCodeWindow {
  startLine: number;
  focusStart?: number;
  focusEnd?: number;
  lines: string[];
}

export interface ExportedDiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface ExportedDiffHunk {
  header?: string;
  oldStart?: number;
  oldLines?: number;
  newStart?: number;
  newLines?: number;
  lines: ExportedDiffLine[];
}

export interface ExportedStepPayload {
  id?: string;
  index: number;
  timestamp?: string;
  title: string;
  phase: string;
  actionKind: string;
  toolName?: string;
  toolSummary: string;
  transitionLabel?: string;
  turnIndex?: number;
  turnPrompt?: string;
  primaryFile?: string;
  targetFiles?: string[];
  focusRange?: FocusRange;
  why?: string;
  whatFound?: string;
  codeExplanation?: string[];
  nextStepUsage?: string;
  pitfalls?: string[];
  focusHint?: string;
  architectureNote?: string;
  discardedHypothesis?: string;
  socraticQuestion?: string;
  socraticHint?: string;
  narratorSource?: "heuristic" | "llm";
  codeWindow?: ExportedCodeWindow;
  diff?: {
    additions: number;
    deletions: number;
    files: Array<{
      filePath: string;
      changeKind: string;
      additions: number;
      deletions: number;
      hunks: ExportedDiffHunk[];
    }>;
  };
  verification?: {
    status: string;
    kind?: CommandVerificationKind;
    summary: string;
    command: string;
    exitCode?: number;
    passedCount?: number;
    failedCount?: number;
    failures: Array<{ file: string; line?: number; message?: string }>;
  };
  pinnedNotes?: Array<{ id?: string; createdAt?: string; question?: string; content: string }>;
  executionIndex?: number;
  readingOrderRole?: "clustered-continuation" | "deferred-parallel";
}

export interface ExportedGraphPayload {
  width: number;
  height: number;
  domains: Array<{
    id: string;
    name: string;
    color: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }>;
  nodes: Array<{
    file: string;
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
    kind: string;
    color: string;
    firstStep: number;
    steps: number[];
  }>;
  edges: Array<{
    source: string;
    target: string;
    kind: string;
    stepIndex?: number;
  }>;
}

export interface ExportedTourPayload {
  version: string;
  exportedAt: string;
  defaultTheme: "dark" | "light";
  title: string;
  task: string;
  repoName: string;
  sourceKind?: TourSourceKind;
  actorModel?: string;
  narratorModel?: string;
  createdAt?: string;
  updatedAt?: string;
  dossier?: {
    summary: string;
    goal: string;
    skillId?: string;
    phases: Array<{
      title: string;
      startStep: number;
      endStep: number;
      summary: string;
      stageKind?: SessionStageKind;
    }>;
    keyFiles: Array<{ file: string; role: string }>;
    subGoals?: SessionSubGoal[];
    pivots?: string[];
  };
  changesSummary?: {
    totalFiles: number;
    totalAdditions: number;
    totalDeletions: number;
  };
  reviewAnnotations?: Array<{
    id?: string;
    file: string;
    startLine: number;
    endLine: number;
    kind: string;
    comment: string;
    codeSnippet?: string;
    stepIndex?: number;
    resolved?: boolean;
    createdAt?: string;
  }>;
  graph?: ExportedGraphPayload;
  steps: ExportedStepPayload[];
}

export interface InteractiveHtmlExportOptions {
  graph?: CodeGraph | null;
  /** Optional pre-computed graph layout (e.g., from Web's full buildExplorationGraph). */
  graphLayout?: ExportedGraphPayload | null;
  fileSnippets?: ReadonlyMap<string, FileContentResponse | string>;
  theme?: "dark" | "light";
  /** Optional suggested filename shown in the HTML's dynamic re-import instructions. */
  suggestedFilename?: string;
}

export interface ParsedInteractiveHtmlTour {
  version: string;
  exportedAt?: string;
  repoName: string;
  originalSourceKind?: TourSourceKind;
  title: string;
  task: string;
  actorModel?: string;
  narratorModel?: string;
  steps: TourStep[];
  dossier?: SessionDossier;
  reviewAnnotations: ReviewAnnotation[];
  referencedFiles: string[];
  skippedSecretFiles: string[];
}

export function safeInteractiveHtmlSlug(input: string, fallback = "thought-tour"): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

export function sanitizeImportedRelPath(raw: unknown): { path?: string; isSecret?: boolean } {
  if (typeof raw !== "string") return {};
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0") || trimmed.length > 512) return {};
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return {};
  const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/");
  if (!stripped) return {};
  const segments = stripped.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return {};
  if (hasSecretPathSegment(stripped)) return { isSecret: true };
  return { path: stripped };
}

function escapeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildCodeWindow(
  step: TourStep,
  fileSnippets?: ReadonlyMap<string, FileContentResponse | string>
): ExportedCodeWindow | undefined {
  const file = step.primaryFile;
  if (file && hasSecretPathSegment(file)) return undefined;
  const entry = file ? fileSnippets?.get(file) : undefined;
  const rawContent = typeof entry === "string" ? entry : entry?.content;
  if (rawContent) {
    const allLines = rawContent.split(/\r?\n/);
    const focusStart = step.focusRange?.startLine ?? 1;
    const focusEnd = Math.max(focusStart, step.focusRange?.endLine ?? Math.min(allLines.length, focusStart + 35));
    const padBefore = 12;
    const padAfter = 14;
    const winStart = Math.max(1, focusStart - padBefore);
    const maxSpan = 160;
    const winEnd = Math.min(allLines.length, Math.min(focusEnd + padAfter, winStart + maxSpan - 1));
    return {
      startLine: winStart,
      focusStart: step.focusRange?.startLine,
      focusEnd: step.focusRange?.endLine,
      lines: allLines.slice(winStart - 1, winEnd)
    };
  }
  if (step.toolOutputPreview) {
    const lines = step.toolOutputPreview.split(/\r?\n/).slice(0, 80);
    if (lines.length) {
      return {
        startLine: step.focusRange?.startLine ?? 1,
        focusStart: step.focusRange?.startLine,
        focusEnd: step.focusRange?.endLine,
        lines
      };
    }
  }
  return undefined;
}

const MODULE_PALETTE = ["#34d399", "#60a5fa", "#a78bfa", "#fbbf24", "#2dd4bf", "#f472b6"];

function inferSimpleModuleId(file: string, graph?: CodeGraph | null): string {
  const fromGraph = graph?.nodes.find((n) => n.id === file)?.moduleId;
  if (fromGraph) return fromGraph;
  const parts = file.split("/").filter(Boolean);
  if (parts.length >= 3 && (parts[0] === "apps" || parts[0] === "packages")) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts.length >= 2 ? parts[0] : "root";
}

function moduleColor(moduleId: string, graph?: CodeGraph | null): string {
  const mod = graph?.modules.find((m) => m.id === moduleId);
  if (mod?.color) return mod.color;
  let hash = 0;
  for (let i = 0; i < moduleId.length; i++) hash = (hash * 31 + moduleId.charCodeAt(i)) >>> 0;
  return MODULE_PALETTE[hash % MODULE_PALETTE.length];
}

/**
 * Lightweight deterministic graph layout used by headless CLI exports when
 * the Web frontend's full ExplorationGraph layout is not supplied.
 */
export function buildSimpleExportedGraph(
  session: TourSession,
  graph?: CodeGraph | null
): ExportedGraphPayload | undefined {
  const fileMap = new Map<
    string,
    { file: string; moduleId: string; firstStep: number; steps: number[]; kind: string }
  >();
  const trailEdges: Array<{ source: string; target: string; kind: string; stepIndex: number }> = [];
  let prevFile: string | undefined;

  for (const step of session.steps) {
    const file = step.primaryFile;
    if (!file || hasSecretPathSegment(file)) continue;
    let rec = fileMap.get(file);
    const kind = step.actionKind === "edit" || step.actionKind === "write" ? "edited" : "visited";
    if (!rec) {
      rec = {
        file,
        moduleId: inferSimpleModuleId(file, graph),
        firstStep: step.index,
        steps: [step.index],
        kind
      };
      fileMap.set(file, rec);
    } else {
      if (!rec.steps.includes(step.index)) rec.steps.push(step.index);
      if (kind === "edited") rec.kind = "edited";
    }
    if (prevFile && prevFile !== file) {
      if (!trailEdges.some((e) => e.source === prevFile && e.target === file)) {
        trailEdges.push({ source: prevFile, target: file, kind: "trail", stepIndex: step.index });
      }
    }
    prevFile = file;
  }

  if (!fileMap.size) return undefined;

  const byModule = new Map<string, Array<{ file: string; moduleId: string; firstStep: number; steps: number[]; kind: string }>>();
  for (const rec of fileMap.values()) {
    const list = byModule.get(rec.moduleId) ?? [];
    list.push(rec);
    byModule.set(rec.moduleId, list);
  }

  const pad = 28;
  const nodeW = 190;
  const nodeH = 40;
  const colGap = 24;
  const rowGap = 22;
  const domPadX = 18;
  const domPadTop = 32;
  const domPadBottom = 16;
  const domGapY = 20;

  const domains: ExportedGraphPayload["domains"] = [];
  const nodes: ExportedGraphPayload["nodes"] = [];
  let cursorY = pad;
  let maxX = 420;

  for (const [modId, items] of byModule.entries()) {
    const color = moduleColor(modId, graph);
    const cols = Math.min(3, Math.max(1, items.length));
    const rows = Math.ceil(items.length / cols);
    const domW = domPadX * 2 + cols * nodeW + (cols - 1) * colGap;
    const domH = domPadTop + rows * nodeH + Math.max(0, rows - 1) * rowGap + domPadBottom;
    domains.push({
      id: modId,
      name: graph?.modules.find((m) => m.id === modId)?.name || (modId === "root" ? "根目录" : modId),
      color,
      x: pad,
      y: cursorY,
      width: domW,
      height: domH
    });

    items.forEach((item, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const cx = pad + domPadX + col * (nodeW + colGap) + nodeW / 2;
      const cy = cursorY + domPadTop + row * (nodeH + rowGap) + nodeH / 2;
      nodes.push({
        file: item.file,
        label: item.file.split("/").pop() || item.file,
        x: Math.round(cx),
        y: Math.round(cy),
        width: nodeW,
        height: nodeH,
        kind: item.kind,
        color,
        firstStep: item.firstStep,
        steps: item.steps
      });
    });

    maxX = Math.max(maxX, pad + domW + pad);
    cursorY += domH + domGapY;
  }

  const edges: ExportedGraphPayload["edges"] = [...trailEdges];
  if (graph) {
    for (const edge of graph.edges) {
      if (fileMap.has(edge.source) && fileMap.has(edge.target)) {
        if (!edges.some((e) => e.source === edge.source && e.target === edge.target)) {
          edges.push({ source: edge.source, target: edge.target, kind: "dependency" });
        }
      }
      if (edges.length >= 200) break;
    }
  }

  return {
    width: Math.max(420, Math.round(maxX)),
    height: Math.max(260, Math.round(cursorY + pad - domGapY)),
    domains,
    nodes,
    edges: edges.slice(0, 200)
  };
}

/**
 * Generates a self-contained, zero-dependency, XSS-safe offline interactive HTML walkthrough
 * featuring a step-by-step code/diff viewer, Fog-of-War SVG exploration graph, narrator cards,
 * pinned notes, review annotations, and lossless embedded JSON for dynamic re-import back into ThoughtTour.
 */
export function buildInteractiveTourHtml(
  session: TourSession,
  options: InteractiveHtmlExportOptions = {}
): string {
  const repoName =
    options.graph?.repoName ||
    session.repoRoot.replace(/\\/g, "/").split("/").filter(Boolean).pop() ||
    "Repository";
  const changes = aggregateSessionChanges(session.steps);
  const slug = safeInteractiveHtmlSlug(session.title || session.task || "thought-tour");
  const suggestedFilename = options.suggestedFilename || `${slug}-interactive-tour.html`;

  const steps: ExportedStepPayload[] = session.steps.map((step) => {
    const isEdit = step.actionKind === "edit" || step.actionKind === "write";
    const editDiff = isEdit ? extractStepEditDiff(step) : null;
    const verification = step.actionKind === "bash" ? resolveStepCommandVerification(step) : null;
    const safePrimary = step.primaryFile && !hasSecretPathSegment(step.primaryFile) ? step.primaryFile : undefined;
    const safeTargets = (step.targetFiles ?? []).filter((f) => Boolean(f) && !hasSecretPathSegment(f));

    return {
      id: step.id,
      index: step.index,
      timestamp: step.timestamp,
      title: step.narrator.title || step.toolSummary,
      phase: step.phase,
      actionKind: step.actionKind,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      toolSummary: step.toolSummary,
      ...(step.transitionLabel ? { transitionLabel: step.transitionLabel } : {}),
      ...(step.turnIndex ? { turnIndex: step.turnIndex } : {}),
      ...(step.turnPrompt ? { turnPrompt: step.turnPrompt } : {}),
      ...(safePrimary ? { primaryFile: safePrimary } : {}),
      ...(safeTargets.length ? { targetFiles: safeTargets } : {}),
      ...(step.focusRange ? { focusRange: step.focusRange } : {}),
      ...(step.narrator.why ? { why: step.narrator.why } : {}),
      ...(step.narrator.whatFound ? { whatFound: step.narrator.whatFound } : {}),
      ...(step.narrator.codeExplanation?.length ? { codeExplanation: step.narrator.codeExplanation } : {}),
      ...(step.narrator.nextStepUsage ? { nextStepUsage: step.narrator.nextStepUsage } : {}),
      ...(step.narrator.pitfalls?.length ? { pitfalls: step.narrator.pitfalls } : {}),
      ...(step.narrator.focusHint ? { focusHint: step.narrator.focusHint } : {}),
      ...(step.narrator.architectureNote ? { architectureNote: step.narrator.architectureNote } : {}),
      ...(step.narrator.discardedHypothesis ? { discardedHypothesis: step.narrator.discardedHypothesis } : {}),
      ...(step.narrator.socraticQuestion ? { socraticQuestion: step.narrator.socraticQuestion } : {}),
      ...(step.narrator.socraticHint ? { socraticHint: step.narrator.socraticHint } : {}),
      ...(step.narrator.source ? { narratorSource: step.narrator.source } : {}),
      codeWindow: buildCodeWindow(step, options.fileSnippets),
      ...(editDiff
        ? {
            diff: {
              additions: editDiff.totalAdditions,
              deletions: editDiff.totalDeletions,
              files: editDiff.files
                .filter((f) => !hasSecretPathSegment(f.filePath))
                .map((f) => ({
                  filePath: f.filePath,
                  changeKind: f.changeKind,
                  additions: f.additions,
                  deletions: f.deletions,
                  hunks: f.hunks.map((h) => ({
                    ...(h.header ? { header: h.header } : {}),
                    oldStart: h.oldStart,
                    oldLines: h.oldLines,
                    newStart: h.newStart,
                    newLines: h.newLines,
                    lines: h.lines.slice(0, 200).map((l) => ({
                      kind: l.kind,
                      ...(l.oldLine !== undefined ? { oldLine: l.oldLine } : {}),
                      ...(l.newLine !== undefined ? { newLine: l.newLine } : {}),
                      text: l.text
                    }))
                  }))
                }))
            }
          }
        : {}),
      ...(verification
        ? {
            verification: {
              status: verification.status,
              kind: verification.kind,
              summary: verification.summary,
              command: verification.command,
              ...(verification.exitCode !== undefined ? { exitCode: verification.exitCode } : {}),
              ...(verification.passedCount !== undefined ? { passedCount: verification.passedCount } : {}),
              ...(verification.failedCount !== undefined ? { failedCount: verification.failedCount } : {}),
              failures: (verification.failureLocations ?? [])
                .filter((loc) => !hasSecretPathSegment(loc.file))
                .map((loc) => ({
                  file: loc.file,
                  ...(loc.line !== undefined ? { line: loc.line } : {}),
                  ...(loc.message ? { message: loc.message } : {})
                }))
            }
          }
        : {}),
      ...(step.pinnedNotes?.length
        ? {
            pinnedNotes: step.pinnedNotes.map((n) => ({
              id: n.id,
              createdAt: n.createdAt,
              ...(n.question ? { question: n.question } : {}),
              content: n.content
            }))
          }
        : {}),
      ...(step.executionIndex !== undefined ? { executionIndex: step.executionIndex } : {}),
      ...(step.readingOrderRole ? { readingOrderRole: step.readingOrderRole } : {})
    };
  });

  const safeReviews = (session.reviewAnnotations ?? []).filter((a) => !hasSecretPathSegment(a.file));
  const resolvedGraph =
    options.graphLayout === null
      ? undefined
      : options.graphLayout ?? buildSimpleExportedGraph(session, options.graph);

  const payload: ExportedTourPayload = {
    version: INTERACTIVE_HTML_VERSION,
    exportedAt: new Date().toISOString(),
    defaultTheme: options.theme ?? "dark",
    title: session.title || "ThoughtTour 架构导览",
    task: session.task || "",
    repoName,
    sourceKind: session.sourceKind,
    ...(session.actorModel ? { actorModel: session.actorModel } : {}),
    ...(session.narratorModel ? { narratorModel: session.narratorModel } : {}),
    ...(session.createdAt ? { createdAt: session.createdAt } : {}),
    ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
    ...(session.dossier
      ? {
          dossier: {
            summary: session.dossier.summary,
            goal: session.dossier.goal,
            ...(session.dossier.skillId ? { skillId: session.dossier.skillId } : {}),
            phases: session.dossier.phases.map((p) => ({
              title: p.title,
              startStep: p.startStep,
              endStep: p.endStep,
              summary: p.summary,
              ...(p.stageKind ? { stageKind: p.stageKind } : {})
            })),
            keyFiles: session.dossier.keyFiles.filter((kf) => !hasSecretPathSegment(kf.file)),
            ...(session.dossier.subGoals?.length
              ? {
                  subGoals: session.dossier.subGoals.map((sg) => ({
                    ...sg,
                    files: sg.files.filter((f) => !hasSecretPathSegment(f))
                  }))
                }
              : {}),
            ...(session.dossier.pivots?.length ? { pivots: session.dossier.pivots } : {})
          }
        }
      : {}),
    ...(changes.totalEditSteps > 0
      ? {
          changesSummary: {
            totalFiles: changes.totalFiles,
            totalAdditions: changes.totalAdditions,
            totalDeletions: changes.totalDeletions
          }
        }
      : {}),
    ...(safeReviews.length
      ? {
          reviewAnnotations: safeReviews.map((a) => ({
            id: a.id,
            file: a.file,
            startLine: a.startLine,
            endLine: a.endLine,
            kind: a.kind,
            comment: a.comment,
            ...(a.codeSnippet ? { codeSnippet: a.codeSnippet } : {}),
            ...(a.stepIndex !== undefined ? { stepIndex: a.stepIndex } : {}),
            resolved: a.resolved,
            createdAt: a.createdAt
          }))
        }
      : {}),
    ...(resolvedGraph ? { graph: resolvedGraph } : {}),
    steps
  };

  const docTitle = escapeHtmlAttr(`${payload.title} · ThoughtTour Interactive Walkthrough`);
  const safeJson = escapeJsonForScriptTag(payload);
  const safeImportCmd = escapeHtmlAttr(`thought-tour import "${suggestedFilename}"`);

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${payload.defaultTheme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${docTitle}</title>
<style>
:root {
  --bg: #0b1111; --bg-elev: #111a1a; --bg-card: #142020; --border: #233535;
  --text: #e6f2ef; --muted: #8ea9a4; --accent: #34d399; --accent-soft: rgba(52,211,153,0.14);
  --warn: #fbbf24; --danger: #fb7185; --info: #38bdf8;
  --diff-add: rgba(52,211,153,0.14); --diff-del: rgba(251,113,133,0.14);
  --focus-bg: rgba(52,211,153,0.13);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
html[data-theme="light"] {
  --bg: #f6f8f7; --bg-elev: #ffffff; --bg-card: #ffffff; --border: #d9e3e0;
  --text: #10201d; --muted: #526a65; --accent: #059669; --accent-soft: rgba(5,150,105,0.11);
  --warn: #b45309; --danger: #dc2626; --info: #0284c7;
  --diff-add: rgba(16,185,129,0.13); --diff-del: rgba(239,68,68,0.12);
  --focus-bg: rgba(16,185,129,0.13);
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; }
body { display: flex; flex-direction: column; overflow: hidden; }
.topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--bg-elev); flex-shrink: 0; }
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-badge { font-weight: 700; color: var(--accent); letter-spacing: 0.02em; white-space: nowrap; }
.brand-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 38vw; }
.brand-repo { font-family: var(--mono); font-size: 12px; color: var(--muted); padding: 2px 8px; border: 1px solid var(--border); border-radius: 999px; }
.controls { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
button { font: inherit; color: var(--text); background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
button:hover { border-color: var(--accent); }
button.primary { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
button:disabled { opacity: 0.45; cursor: not-allowed; }
.workspace { flex: 1; min-height: 0; display: grid; grid-template-columns: 270px minmax(0, 1.15fr) minmax(320px, 0.85fr); }
@media (max-width: 1080px) { .workspace { grid-template-columns: 220px minmax(0, 1fr); } .right-col { display: none; } }
@media (max-width: 720px) { .workspace { grid-template-columns: 1fr; } .sidebar { display: none; } }
.sidebar { border-right: 1px solid var(--border); background: var(--bg-elev); display: flex; flex-direction: column; min-height: 0; }
.sidebar-head { padding: 10px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.search { width: 100%; padding: 6px 9px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; font-size: 13px; }
.step-list { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
.step-btn { width: 100%; text-align: left; justify-content: flex-start; flex-direction: column; align-items: flex-start; gap: 3px; padding: 8px 10px; border-radius: 8px; border: 1px solid transparent; background: transparent; }
.step-btn:hover { background: var(--bg-card); }
.step-btn.active { background: var(--accent-soft); border-color: var(--accent); }
.step-btn-top { display: flex; align-items: center; gap: 6px; width: 100%; font-size: 12px; color: var(--muted); }
.step-num { font-family: var(--mono); font-weight: 700; color: var(--accent); }
.step-title { font-size: 13px; font-weight: 500; color: var(--text); line-height: 1.35; }
.step-file { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.center-col { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); }
.pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 14px; border-bottom: 1px solid var(--border); background: var(--bg-elev); font-size: 12px; color: var(--muted); }
.file-pill { font-family: var(--mono); color: var(--text); font-weight: 600; }
.code-scroll { flex: 1; overflow: auto; padding: 10px 0; font-family: var(--mono); font-size: 12.5px; line-height: 1.6; }
.code-line { display: flex; padding: 0 14px; white-space: pre; }
.code-line.is-focus { background: var(--focus-bg); border-left: 2px solid var(--accent); }
.code-line.is-add { background: var(--diff-add); }
.code-line.is-del { background: var(--diff-del); }
.ln { width: 46px; flex-shrink: 0; color: var(--muted); text-align: right; padding-right: 12px; user-select: none; opacity: 0.7; }
.code-text { white-space: pre-wrap; word-break: break-word; }
.right-col { display: flex; flex-direction: column; min-height: 0; background: var(--bg); }
.guide-scroll { flex: 1; overflow: auto; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
.card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
.card h3 { margin: 0 0 8px; font-size: 13px; color: var(--accent); letter-spacing: 0.02em; }
.card p { margin: 0; line-height: 1.6; }
.card ul { margin: 0; padding-left: 18px; line-height: 1.65; }
.card.warn { border-color: rgba(251,191,36,0.45); }
.card.warn h3 { color: var(--warn); }
.graph-box { height: 240px; border-top: 1px solid var(--border); background: var(--bg-elev); display: flex; flex-direction: column; flex-shrink: 0; }
.graph-svg-wrap { flex: 1; overflow: auto; padding: 8px; }
.badge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); font-family: var(--mono); }
.badge.ok { color: var(--accent); border-color: var(--accent); }
.badge.fail { color: var(--danger); border-color: var(--danger); }
.footer { display: flex; align-items: center; justify-content: space-between; padding: 6px 16px; border-top: 1px solid var(--border); background: var(--bg-elev); font-size: 12px; color: var(--muted); flex-shrink: 0; }
.footer a { color: var(--accent); text-decoration: none; }
.reimport-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.58); display: none; align-items: center; justify-content: center; padding: 16px; z-index: 40; }
.reimport-backdrop.open { display: flex; }
.reimport-dialog { width: min(520px, 95vw); background: var(--bg-elev); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
.reimport-cmd { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); font-family: var(--mono); font-size: 12px; overflow-x: auto; }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-badge">ThoughtTour</span>
    <span class="brand-repo" id="tt-repo"></span>
    <span class="brand-title" id="tt-title"></span>
  </div>
  <div class="controls">
    <button id="tt-prev" title="上一步 (←)">← 上一步</button>
    <span class="badge" id="tt-counter">0 / 0</span>
    <button id="tt-next" class="primary" title="下一步 (→)">下一步 →</button>
    <button id="tt-play" title="自动播放 (Space)">▶ 播放</button>
    <button id="tt-overview">概览</button>
    <button id="tt-reimport" title="将此离线静态 HTML 回导到 ThoughtTour 动态工作台">⇄ 回导动态版</button>
    <button id="tt-theme" title="切换浅色/深色主题">◐ 主题</button>
  </div>
</header>
<main class="workspace">
  <aside class="sidebar">
    <div class="sidebar-head">
      <input class="search" id="tt-search" type="search" placeholder="筛选步骤 / 文件 / 笔记…" />
      <div id="tt-meta" style="display:flex;flex-wrap:wrap;gap:6px;"></div>
    </div>
    <div class="step-list" id="tt-step-list"></div>
  </aside>
  <section class="center-col">
    <div class="pane-head">
      <span class="file-pill" id="tt-file-label">源码视图</span>
      <span id="tt-file-range"></span>
    </div>
    <div class="code-scroll" id="tt-code"></div>
  </section>
  <section class="right-col">
    <div class="pane-head">
      <span id="tt-step-heading">步骤精讲</span>
      <span id="tt-step-badge"></span>
    </div>
    <div class="guide-scroll" id="tt-guide"></div>
    <div class="graph-box" id="tt-graph-box" style="display:none;">
      <div class="pane-head">
        <span>迷雾探索图（点击节点跳步）</span>
        <span id="tt-graph-stat"></span>
      </div>
      <div class="graph-svg-wrap" id="tt-graph"></div>
    </div>
  </section>
</main>
<footer class="footer">
  <span>快捷键：<code>←</code> / <code>→</code> 切步 · <code>Space</code> 播放 · 离线单文件可随时回导为动态会话</span>
  <span>Built with <a href="https://github.com/doudoudundun/thought-tour" target="_blank" rel="noopener noreferrer">ThoughtTour</a></span>
</footer>
<div class="reimport-backdrop" id="tt-reimport-modal" role="dialog" aria-modal="true" aria-label="回导到 ThoughtTour 动态工作台">
  <div class="reimport-dialog">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <strong style="font-size:15px;">回导为动态 ThoughtTour 会话</strong>
      <button id="tt-reimport-close" type="button">关闭</button>
    </div>
    <p style="margin:0;color:var(--muted);line-height:1.6;">
      本 HTML 已内嵌完整结构化导览数据。将其导回 ThoughtTour 后，可自动关联本地代码库并恢复<strong>完整源码查看、调用链追溯、迷雾图爆炸半径、解说追问、行内 Review 批注与 Agent 续跑</strong>。
    </p>
    <div class="card">
      <h3>方式一：工作台直接拖入 / 上传</h3>
      <p>将此 <code>.html</code> 文件直接拖进 ThoughtTour 桌面端或浏览器窗口，或在「历史导览」抽屉点击<strong>「导入静态 HTML」</strong>。</p>
    </div>
    <div class="card">
      <h3>方式二：命令行一步动态打开</h3>
      <div class="reimport-cmd">
        <code id="tt-reimport-cmd">${safeImportCmd}</code>
        <button id="tt-reimport-copy" type="button" class="primary">复制</button>
      </div>
    </div>
  </div>
</div>
<script type="application/json" id="tt-data">${safeJson}</script>
<script>
(function () {
  const data = JSON.parse(document.getElementById("tt-data").textContent || "{}");
  const steps = Array.isArray(data.steps) ? data.steps : [];
  let active = 0;
  let filter = "";
  let showOverview = false;
  let timer = null;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");

  $("tt-repo").textContent = data.repoName || "Repo";
  $("tt-title").textContent = data.title || "ThoughtTour";

  const metaEl = $("tt-meta");
  metaEl.innerHTML = [
    '<span class="badge">' + steps.length + ' 步</span>',
    data.changesSummary ? '<span class="badge ok">+' + data.changesSummary.totalAdditions + ' / -' + data.changesSummary.totalDeletions + '</span>' : '',
    data.reviewAnnotations && data.reviewAnnotations.length ? '<span class="badge">' + data.reviewAnnotations.length + ' 条批注</span>' : ''
  ].join("");

  function renderSidebar() {
    const q = filter.trim().toLowerCase();
    const list = $("tt-step-list");
    list.innerHTML = "";
    steps.forEach((step, idx) => {
      const hay = [step.title, step.primaryFile, step.why, step.whatFound].filter(Boolean).join(" ").toLowerCase();
      if (q && !hay.includes(q)) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "step-btn" + (idx === active && !showOverview ? " active" : "");
      btn.innerHTML =
        '<div class="step-btn-top"><span class="step-num">#' + (idx + 1) + '</span><span>' + esc(step.actionKind) + '</span>' +
        (step.turnIndex ? '<span>T' + step.turnIndex + '</span>' : '') + '</div>' +
        '<div class="step-title">' + esc(step.title) + '</div>' +
        (step.primaryFile ? '<div class="step-file">' + esc(step.primaryFile) + '</div>' : '');
      btn.onclick = () => { showOverview = false; select(idx); };
      list.appendChild(btn);
    });
  }

  function renderCode(step) {
    const codeEl = $("tt-code");
    $("tt-file-label").textContent = step.primaryFile || step.toolSummary || "步骤输出";
    const range = step.focusRange ? ("L" + step.focusRange.startLine + (step.focusRange.endLine > step.focusRange.startLine ? "–" + step.focusRange.endLine : "") + (step.focusRange.symbolName ? " · " + step.focusRange.symbolName : "")) : "";
    $("tt-file-range").textContent = range;

    if (step.diff && step.diff.files && step.diff.files.length) {
      const parts = [];
      for (const f of step.diff.files) {
        parts.push('<div style="padding:6px 14px;font-weight:600;border-bottom:1px solid var(--border);">' + esc(f.filePath) + ' <span class="badge ok">+' + f.additions + '</span> <span class="badge fail">-' + f.deletions + '</span></div>');
        for (const h of f.hunks) {
          if (h.header) parts.push('<div class="code-line" style="color:var(--info);opacity:0.85;"><span class="ln">@@</span><span class="code-text">' + esc(h.header) + '</span></div>');
          for (const l of h.lines) {
            const cls = l.kind === "add" ? " is-add" : l.kind === "del" ? " is-del" : "";
            const prefix = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
            const ln = l.newLine ?? l.oldLine ?? "";
            parts.push('<div class="code-line' + cls + '"><span class="ln">' + ln + '</span><span class="code-text">' + esc(prefix + l.text) + '</span></div>');
          }
        }
      }
      codeEl.innerHTML = parts.join("");
      return;
    }

    if (step.codeWindow && step.codeWindow.lines && step.codeWindow.lines.length) {
      const { startLine, focusStart, focusEnd, lines } = step.codeWindow;
      codeEl.innerHTML = lines.map((line, i) => {
        const ln = startLine + i;
        const isFocus = focusStart && ln >= focusStart && ln <= (focusEnd || focusStart);
        return '<div class="code-line' + (isFocus ? ' is-focus' : '') + '"><span class="ln">' + ln + '</span><span class="code-text">' + esc(line) + '</span></div>';
      }).join("");
      return;
    }

    codeEl.innerHTML = '<div style="padding:18px;color:var(--muted);">本步无源码或差异片段。</div>';
  }

  function renderGuide(step) {
    $("tt-step-heading").textContent = showOverview ? "任务总览" : ("第 " + (active + 1) + " 步 · " + (step.transitionLabel || step.actionKind));
    $("tt-step-badge").innerHTML = step.verification
      ? '<span class="badge ' + (step.verification.status === "passed" ? "ok" : step.verification.status === "failed" ? "fail" : "") + '">' + esc(step.verification.summary) + '</span>'
      : '';

    const guide = $("tt-guide");
    if (showOverview) {
      const blocks = [];
      if (data.task) blocks.push('<div class="card"><h3>原始任务</h3><p>' + esc(data.task) + '</p></div>');
      if (data.dossier) {
        blocks.push('<div class="card"><h3>全局摘要</h3><p>' + esc(data.dossier.summary) + '</p></div>');
        if (data.dossier.phases && data.dossier.phases.length) {
          blocks.push('<div class="card"><h3>阶段拆解</h3><ul>' + data.dossier.phases.map((p) =>
            '<li><strong>' + esc(p.title) + '</strong>（#' + (p.startStep + 1) + '–#' + (p.endStep + 1) + '）：' + esc(p.summary) + '</li>'
          ).join("") + '</ul></div>');
        }
      }
      if (data.reviewAnnotations && data.reviewAnnotations.length) {
        blocks.push('<div class="card warn"><h3>Review 批注清单 (' + data.reviewAnnotations.length + ')</h3><ul>' + data.reviewAnnotations.map((a) =>
          '<li><code>' + esc(a.file) + ':L' + a.startLine + '</code> [' + esc(a.kind) + '] ' + esc(a.comment) + '</li>'
        ).join("") + '</ul></div>');
      }
      guide.innerHTML = blocks.join("") || '<div class="card"><p>暂无概览信息。</p></div>';
      return;
    }

    const cards = [];
    cards.push('<div class="card"><h3>' + esc(step.title) + '</h3>' + (step.why ? '<p>' + esc(step.why) + '</p>' : '') + '</div>');
    if (step.whatFound) cards.push('<div class="card"><h3>关键发现</h3><p>' + esc(step.whatFound) + '</p></div>');
    if (step.codeExplanation && step.codeExplanation.length) {
      cards.push('<div class="card"><h3>代码释义</h3><ul>' + step.codeExplanation.map((x) => '<li>' + esc(x) + '</li>').join("") + '</ul></div>');
    }
    if (step.nextStepUsage) cards.push('<div class="card"><h3>承接下一步</h3><p>' + esc(step.nextStepUsage) + '</p></div>');
    if (step.pitfalls && step.pitfalls.length) {
      cards.push('<div class="card warn"><h3>易踩坑 / 审查注意点</h3><ul>' + step.pitfalls.map((x) => '<li>' + esc(x) + '</li>').join("") + '</ul></div>');
    }
    if (step.architectureNote) cards.push('<div class="card"><h3>架构定位</h3><p>' + esc(step.architectureNote) + '</p></div>');
    if (step.pinnedNotes && step.pinnedNotes.length) {
      cards.push('<div class="card"><h3>钉选笔记</h3><ul>' + step.pinnedNotes.map((n) => '<li>' + (n.question ? '<strong>' + esc(n.question) + '</strong>：' : '') + esc(n.content) + '</li>').join("") + '</ul></div>');
    }
    guide.innerHTML = cards.join("");
  }

  function renderGraph() {
    const g = data.graph;
    if (!g || !g.nodes || !g.nodes.length) return;
    $("tt-graph-box").style.display = "flex";
    const visibleNodes = g.nodes.filter((n) => n.firstStep <= active);
    const byFile = new Map(visibleNodes.map((n) => [n.file, n]));
    const activeFile = steps[active]?.primaryFile;
    $("tt-graph-stat").textContent = visibleNodes.length + " / " + g.nodes.length + " 节点已点亮";

    const edgeSvg = g.edges.filter((e) => byFile.has(e.source) && byFile.has(e.target) && (e.stepIndex === undefined || e.stepIndex <= active)).map((e) => {
      const a = byFile.get(e.source);
      const b = byFile.get(e.target);
      const isTrail = e.kind === "trail";
      return '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="' + (isTrail ? 'var(--accent)' : 'var(--border)') + '" stroke-width="' + (isTrail ? 2 : 1.2) + '" stroke-opacity="' + (isTrail ? 0.7 : 0.55) + '" />';
    }).join("");

    const nodeSvg = visibleNodes.map((n) => {
      const isCur = n.file === activeFile;
      const rx = n.x - 95;
      const ry = n.y - 20;
      const stepTarget = n.steps[0] ?? n.firstStep;
      return '<g data-step="' + stepTarget + '" style="cursor:pointer;">' +
        '<rect x="' + rx + '" y="' + ry + '" width="190" height="40" rx="8" fill="var(--bg-card)" stroke="' + (isCur ? 'var(--accent)' : n.color || 'var(--border)') + '" stroke-width="' + (isCur ? 2.2 : 1.1) + '" />' +
        '<text x="' + n.x + '" y="' + (n.y + 4) + '" text-anchor="middle" fill="var(--text)" font-size="11.5" font-family="var(--mono)">' + esc(n.label.slice(0, 24)) + '</text>' +
        '</g>';
    }).join("");

    $("tt-graph").innerHTML = '<svg width="' + g.width + '" height="' + g.height + '" viewBox="0 0 ' + g.width + ' ' + g.height + '">' + edgeSvg + nodeSvg + '</svg>';
    $("tt-graph").querySelectorAll("g[data-step]").forEach((el) => {
      el.addEventListener("click", () => {
        showOverview = false;
        select(Number(el.getAttribute("data-step") || 0));
      });
    });
  }

  function select(idx) {
    if (!steps.length) return;
    active = Math.max(0, Math.min(steps.length - 1, idx));
    $("tt-counter").textContent = (active + 1) + " / " + steps.length;
    $("tt-prev").disabled = active <= 0;
    $("tt-next").disabled = active >= steps.length - 1;
    renderSidebar();
    renderCode(steps[active]);
    renderGuide(steps[active]);
    renderGraph();
  }

  function stopPlay() {
    if (timer) { clearInterval(timer); timer = null; }
    $("tt-play").textContent = "▶ 播放";
  }

  $("tt-prev").onclick = () => { stopPlay(); showOverview = false; select(active - 1); };
  $("tt-next").onclick = () => { stopPlay(); showOverview = false; select(active + 1); };
  $("tt-overview").onclick = () => { showOverview = !showOverview; if (steps[active]) renderGuide(steps[active]); renderSidebar(); };
  $("tt-theme").onclick = () => {
    const html = document.documentElement;
    html.setAttribute("data-theme", html.getAttribute("data-theme") === "dark" ? "light" : "dark");
  };
  const modal = $("tt-reimport-modal");
  $("tt-reimport").onclick = () => { modal.classList.add("open"); };
  $("tt-reimport-close").onclick = () => { modal.classList.remove("open"); };
  modal.onclick = (e) => { if (e.target === modal) modal.classList.remove("open"); };
  $("tt-reimport-copy").onclick = () => {
    const text = $("tt-reimport-cmd").textContent || "";
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => { $("tt-reimport-copy").textContent = "已复制"; setTimeout(() => { $("tt-reimport-copy").textContent = "复制"; }, 1600); }).catch(() => {});
    }
  };
  $("tt-play").onclick = () => {
    if (timer) { stopPlay(); return; }
    $("tt-play").textContent = "⏸ 暂停";
    timer = setInterval(() => {
      if (active >= steps.length - 1) { stopPlay(); return; }
      showOverview = false;
      select(active + 1);
    }, 2600);
  };
  $("tt-search").oninput = (e) => { filter = e.target.value || ""; renderSidebar(); };
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal.classList.contains("open")) { modal.classList.remove("open"); return; }
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); stopPlay(); showOverview = false; select(active - 1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); stopPlay(); showOverview = false; select(active + 1); }
    else if (e.code === "Space") { e.preventDefault(); $("tt-play").click(); }
  });

  if (steps.length) select(0);
  else {
    $("tt-code").innerHTML = '<div style="padding:18px;color:var(--muted);">暂无步骤。</div>';
    $("tt-guide").innerHTML = '<div class="card"><p>当前导览没有步骤内容。</p></div>';
  }
})();
</script>
</body>
</html>`;
}

function asTrimmedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function asStringArray(value: unknown, maxItems: number, maxItemLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const str = asTrimmedString(item, maxItemLen);
    if (str) out.push(str);
  }
  return out;
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 1 ? rounded : undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded >= 0 ? rounded : undefined;
}

function extractEmbeddedTourJson(html: string): string {
  const openTagRe = /<script\b[^>]*\bid=["']tt-data["'][^>]*>/i;
  const openMatch = openTagRe.exec(html);
  if (!openMatch) {
    throw new Error("未在 HTML 中找到 ThoughtTour 内嵌导览数据（缺少 #tt-data 脚本标签）。");
  }
  const contentStart = openMatch.index + openMatch[0].length;
  const closeIdx = html.toLowerCase().indexOf("</script>", contentStart);
  if (closeIdx < 0) {
    throw new Error("HTML 中的 ThoughtTour 内嵌导览数据标签不完整。");
  }
  const raw = html.slice(contentStart, closeIdx).trim();
  if (!raw) {
    throw new Error("HTML 中的 ThoughtTour 内嵌导览数据为空。");
  }
  return raw;
}

function reconstructEditDiff(
  rawDiff: unknown,
  skippedSecrets: Set<string>
): StepEditDiff | undefined {
  if (!rawDiff || typeof rawDiff !== "object") return undefined;
  const obj = rawDiff as Record<string, unknown>;
  if (!Array.isArray(obj.files) || !obj.files.length) return undefined;

  const files: StepFileEditDiff[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const rawFile of obj.files.slice(0, 60)) {
    if (!rawFile || typeof rawFile !== "object") continue;
    const f = rawFile as Record<string, unknown>;
    const sanitized = sanitizeImportedRelPath(f.filePath);
    if (sanitized.isSecret) {
      if (typeof f.filePath === "string") skippedSecrets.add(f.filePath.trim());
      continue;
    }
    if (!sanitized.path) continue;
    const rawKind = typeof f.changeKind === "string" ? f.changeKind : "modify";
    const changeKind: FileChangeKind = VALID_CHANGE_KINDS.has(rawKind as FileChangeKind)
      ? (rawKind as FileChangeKind)
      : "modify";

    const hunks: StepDiffHunk[] = [];
    let fileAdds = 0;
    let fileDels = 0;

    if (Array.isArray(f.hunks)) {
      for (const rawHunk of f.hunks.slice(0, 40)) {
        if (!rawHunk || typeof rawHunk !== "object") continue;
        const h = rawHunk as Record<string, unknown>;
        if (!Array.isArray(h.lines)) continue;
        const lines: StepDiffLine[] = [];
        for (const rawLine of h.lines.slice(0, 300)) {
          if (!rawLine || typeof rawLine !== "object") continue;
          const l = rawLine as Record<string, unknown>;
          const kind = l.kind === "add" || l.kind === "del" ? l.kind : "context";
          if (kind === "add") fileAdds++;
          else if (kind === "del") fileDels++;
          const oldLine = asPositiveInt(l.oldLine);
          const newLine = asPositiveInt(l.newLine);
          lines.push({
            kind,
            ...(oldLine !== undefined ? { oldLine } : {}),
            ...(newLine !== undefined ? { newLine } : {}),
            text: typeof l.text === "string" ? l.text.slice(0, 2000) : ""
          });
        }
        if (!lines.length) continue;
        const firstOld = lines.find((l) => l.oldLine !== undefined)?.oldLine ?? 1;
        const firstNew = lines.find((l) => l.newLine !== undefined)?.newLine ?? 1;
        const oldCount = lines.filter((l) => l.kind !== "add").length;
        const newCount = lines.filter((l) => l.kind !== "del").length;
        const header = asTrimmedString(h.header, 240);
        hunks.push({
          oldStart: asNonNegativeInt(h.oldStart) ?? firstOld,
          oldLines: asNonNegativeInt(h.oldLines) ?? oldCount,
          newStart: asNonNegativeInt(h.newStart) ?? firstNew,
          newLines: asNonNegativeInt(h.newLines) ?? newCount,
          ...(header ? { header } : {}),
          lines
        });
      }
    }

    const additions = asNonNegativeInt(f.additions) ?? fileAdds;
    const deletions = asNonNegativeInt(f.deletions) ?? fileDels;
    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({
      filePath: sanitized.path,
      changeKind,
      additions,
      deletions,
      hunks
    });
  }

  if (!files.length) return undefined;
  return {
    files,
    totalAdditions,
    totalDeletions,
    unifiedDiff: renderStepEditDiffUnified({ files })
  };
}

function reconstructVerification(
  rawVerification: unknown,
  skippedSecrets: Set<string>
): StepCommandVerification | undefined {
  if (!rawVerification || typeof rawVerification !== "object") return undefined;
  const v = rawVerification as Record<string, unknown>;
  const command = asTrimmedString(v.command, 2000);
  const summary = asTrimmedString(v.summary, 600);
  if (!command && !summary) return undefined;
  const rawStatus = v.status;
  const status: CommandVerificationStatus =
    rawStatus === "passed" || rawStatus === "failed" || rawStatus === "neutral"
      ? rawStatus
      : "neutral";
  const rawKind = v.kind;
  const kind: CommandVerificationKind =
    typeof rawKind === "string" && VALID_VERIFICATION_KINDS.has(rawKind as CommandVerificationKind)
      ? (rawKind as CommandVerificationKind)
      : "command";
  const failures: NonNullable<StepCommandVerification["failureLocations"]> = [];
  if (Array.isArray(v.failures)) {
    for (const rawLoc of v.failures.slice(0, 40)) {
      if (!rawLoc || typeof rawLoc !== "object") continue;
      const loc = rawLoc as Record<string, unknown>;
      const sanitized = sanitizeImportedRelPath(loc.file);
      if (sanitized.isSecret) {
        if (typeof loc.file === "string") skippedSecrets.add(loc.file.trim());
        continue;
      }
      if (!sanitized.path) continue;
      const line = asPositiveInt(loc.line);
      const message = asTrimmedString(loc.message, 400);
      failures.push({
        file: sanitized.path,
        ...(line !== undefined ? { line } : {}),
        ...(message ? { message } : {})
      });
    }
  }
  const exitCode = typeof v.exitCode === "number" && Number.isFinite(v.exitCode) ? Math.trunc(v.exitCode) : undefined;
  const passedCount = asNonNegativeInt(v.passedCount);
  const failedCount = asNonNegativeInt(v.failedCount);
  return {
    command: command || "",
    kind,
    status,
    summary: summary || command || "命令执行结果",
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(passedCount !== undefined ? { passedCount } : {}),
    ...(failedCount !== undefined ? { failedCount } : {}),
    ...(failures.length ? { failureLocations: failures } : {})
  };
}

/**
 * Parses an exported ThoughtTour offline interactive HTML document (`v0.1.0` or `v0.2.0+`)
 * back into structured, validated, secret-filtered TourSession components so it can be
 * hydrated into a live dynamic ThoughtTour session.
 */
export function parseInteractiveTourHtml(
  html: string,
  options: { fallbackTitle?: string } = {}
): ParsedInteractiveHtmlTour {
  if (typeof html !== "string" || !html.trim()) {
    throw new Error("导入的 HTML 内容为空。");
  }
  const byteSize =
    html.length > MAX_IMPORT_HTML_BYTES / 3
      ? new TextEncoder().encode(html).byteLength
      : html.length;
  if (byteSize > MAX_IMPORT_HTML_BYTES) {
    throw new Error("导入的 HTML 文件超过大小上限（16 MB）。");
  }

  const rawJson = extractEmbeddedTourJson(html);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("HTML 中的 ThoughtTour 内嵌 JSON 数据已损坏，无法解析。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("HTML 中的 ThoughtTour 导览数据结构无效。");
  }

  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.steps)) {
    throw new Error("HTML 中的 ThoughtTour 导览数据缺少 steps 数组。");
  }

  const now = new Date().toISOString();
  const version = asTrimmedString(data.version, 32) || "0.1.0";
  const exportedAt = asTrimmedString(data.exportedAt, 64);
  const repoName = asTrimmedString(data.repoName, 120) || "Repository";
  const title =
    asTrimmedString(data.title, 200) ||
    asTrimmedString(options.fallbackTitle?.replace(/\.html?$/i, ""), 200) ||
    "导入的 ThoughtTour 导览";
  const task = asTrimmedString(data.task, 4000) || title;
  const actorModel = asTrimmedString(data.actorModel, 160);
  const narratorModel = asTrimmedString(data.narratorModel, 160);
  const originalSourceKind = asTrimmedString(data.sourceKind, 40) as TourSourceKind | undefined;

  const skippedSecrets = new Set<string>();
  const referencedFileSet = new Set<string>();
  const steps: TourStep[] = [];

  for (const rawStep of data.steps.slice(0, MAX_IMPORT_STEPS)) {
    if (!rawStep || typeof rawStep !== "object") continue;
    const s = rawStep as Record<string, unknown>;
    const idx = steps.length;
    const rawPhase = typeof s.phase === "string" ? s.phase : "read";
    const phase: StepPhase = VALID_PHASES.has(rawPhase as StepPhase) ? (rawPhase as StepPhase) : "read";
    const rawAction = typeof s.actionKind === "string" ? s.actionKind : "read";
    const actionKind: StepActionKind = VALID_ACTION_KINDS.has(rawAction as StepActionKind)
      ? (rawAction as StepActionKind)
      : "read";

    const primarySanitized = sanitizeImportedRelPath(s.primaryFile);
    if (primarySanitized.isSecret && typeof s.primaryFile === "string") {
      skippedSecrets.add(s.primaryFile.trim());
    }
    const primaryFile = primarySanitized.path;

    const targetFiles: string[] = [];
    const pushTarget = (raw: unknown) => {
      const res = sanitizeImportedRelPath(raw);
      if (res.isSecret && typeof raw === "string") {
        skippedSecrets.add(raw.trim());
        return;
      }
      if (res.path && !targetFiles.includes(res.path)) {
        targetFiles.push(res.path);
        referencedFileSet.add(res.path);
      }
    };
    if (primaryFile) pushTarget(primaryFile);
    if (Array.isArray(s.targetFiles)) {
      for (const tf of s.targetFiles.slice(0, 32)) pushTarget(tf);
    }

    const editDiff = reconstructEditDiff(s.diff, skippedSecrets);
    if (editDiff) {
      for (const f of editDiff.files) {
        if (!targetFiles.includes(f.filePath)) targetFiles.push(f.filePath);
        referencedFileSet.add(f.filePath);
      }
    }
    const effectivePrimary = primaryFile ?? editDiff?.files[0]?.filePath;

    let focusRange: FocusRange | undefined;
    if (s.focusRange && typeof s.focusRange === "object") {
      const fr = s.focusRange as Record<string, unknown>;
      const startLine = asPositiveInt(fr.startLine);
      if (startLine !== undefined) {
        const endLine = Math.max(startLine, asPositiveInt(fr.endLine) ?? startLine);
        const symbolName = asTrimmedString(fr.symbolName, 160);
        focusRange = { startLine, endLine, ...(symbolName ? { symbolName } : {}) };
      }
    }

    let toolOutputPreview: string | undefined;
    if (s.codeWindow && typeof s.codeWindow === "object" && !primarySanitized.isSecret) {
      const cw = s.codeWindow as Record<string, unknown>;
      if (Array.isArray(cw.lines) && cw.lines.length) {
        const winStart = asPositiveInt(cw.startLine) ?? 1;
        const rawLines = cw.lines.slice(0, 200).map((line) => (typeof line === "string" ? line : ""));
        toolOutputPreview = rawLines
          .map((line, i) => `${winStart + i}| ${line}`)
          .join("\n")
          .slice(0, 24_000);
        if (!focusRange) {
          const fStart = asPositiveInt(cw.focusStart);
          if (fStart !== undefined) {
            focusRange = { startLine: fStart, endLine: Math.max(fStart, asPositiveInt(cw.focusEnd) ?? fStart) };
          }
        }
      }
    }

    const commandVerification = reconstructVerification(s.verification, skippedSecrets);

    const pinnedNotes: StepPinnedNote[] = [];
    if (Array.isArray(s.pinnedNotes)) {
      for (const rawNote of s.pinnedNotes.slice(0, 40)) {
        if (!rawNote || typeof rawNote !== "object") continue;
        const n = rawNote as Record<string, unknown>;
        const content = asTrimmedString(n.content, 8000);
        if (!content) continue;
        const question = asTrimmedString(n.question, 1000);
        pinnedNotes.push({
          id: asTrimmedString(n.id, 80) || `html-note-${idx}-${pinnedNotes.length + 1}`,
          ...(question ? { question } : {}),
          content,
          createdAt: asTrimmedString(n.createdAt, 64) || exportedAt || now
        });
      }
    }

    const stepTitle = asTrimmedString(s.title, 200) || asTrimmedString(s.toolSummary, 200) || `步骤 #${idx + 1}`;
    const toolSummary = asTrimmedString(s.toolSummary, 300) || stepTitle;
    const why = asTrimmedString(s.why, 2000) || "";
    const whatFound = asTrimmedString(s.whatFound, 3000) || "";
    const codeExplanation = asStringArray(s.codeExplanation, 24, 1200);
    const nextStepUsage = asTrimmedString(s.nextStepUsage, 1500) || "";
    const pitfalls = asStringArray(s.pitfalls, 12, 800);
    const focusHint = asTrimmedString(s.focusHint, 800);
    const architectureNote = asTrimmedString(s.architectureNote, 1200);
    const discardedHypothesis = asTrimmedString(s.discardedHypothesis, 1200);
    const socraticQuestion = asTrimmedString(s.socraticQuestion, 600);
    const socraticHint = asTrimmedString(s.socraticHint, 1000);
    const hasRichNarration = Boolean(why || whatFound || codeExplanation.length);
    const narratorSource: "heuristic" | "llm" =
      s.narratorSource === "llm" || (s.narratorSource !== "heuristic" && hasRichNarration)
        ? "llm"
        : "heuristic";

    const turnIndex = asPositiveInt(s.turnIndex);
    const turnPrompt = asTrimmedString(s.turnPrompt, 500);
    const transitionLabel = asTrimmedString(s.transitionLabel, 80);
    const toolName = asTrimmedString(s.toolName, 80);
    const executionIndex = asNonNegativeInt(s.executionIndex);
    const readingOrderRole =
      s.readingOrderRole === "clustered-continuation" || s.readingOrderRole === "deferred-parallel"
        ? s.readingOrderRole
        : undefined;

    steps.push({
      id: asTrimmedString(s.id, 120) || `html-step-${idx + 1}`,
      index: idx,
      timestamp: asTrimmedString(s.timestamp, 64) || exportedAt || now,
      phase,
      actionKind,
      ...(toolName ? { toolName } : {}),
      toolSummary,
      ...(toolOutputPreview ? { toolOutputPreview } : {}),
      rawReasoning: "",
      targetFiles,
      ...(effectivePrimary ? { primaryFile: effectivePrimary } : {}),
      ...(focusRange ? { focusRange } : {}),
      ...(transitionLabel ? { transitionLabel } : {}),
      blastRadiusFiles: [],
      ...(editDiff ? { editDiff } : {}),
      ...(commandVerification ? { commandVerification } : {}),
      ...(turnIndex !== undefined ? { turnIndex } : {}),
      ...(turnPrompt ? { turnPrompt } : {}),
      ...(executionIndex !== undefined ? { executionIndex } : {}),
      ...(readingOrderRole ? { readingOrderRole } : {}),
      ...(pinnedNotes.length ? { pinnedNotes } : {}),
      narrator: {
        source: narratorSource,
        status: "ready",
        ruleVersion: NARRATOR_RULE_VERSION,
        title: stepTitle,
        why,
        whatFound,
        ...(codeExplanation.length ? { codeExplanation } : {}),
        nextStepUsage,
        ...(pitfalls.length ? { pitfalls } : {}),
        ...(focusHint ? { focusHint } : {}),
        ...(architectureNote ? { architectureNote } : {}),
        ...(discardedHypothesis ? { discardedHypothesis } : {}),
        ...(socraticQuestion ? { socraticQuestion } : {}),
        ...(socraticHint ? { socraticHint } : {})
      }
    });
  }

  let dossier: SessionDossier | undefined;
  if (data.dossier && typeof data.dossier === "object") {
    const d = data.dossier as Record<string, unknown>;
    const summary = asTrimmedString(d.summary, 4000);
    const goal = asTrimmedString(d.goal, 2000);
    const phases: SessionDossier["phases"] = [];
    if (Array.isArray(d.phases)) {
      for (const rawPhase of d.phases.slice(0, 30)) {
        if (!rawPhase || typeof rawPhase !== "object") continue;
        const p = rawPhase as Record<string, unknown>;
        const pTitle = asTrimmedString(p.title, 200);
        const startStep = asNonNegativeInt(p.startStep);
        const endStep = asNonNegativeInt(p.endStep);
        if (!pTitle || startStep === undefined || endStep === undefined || !steps.length) continue;
        const clampedStart = Math.min(startStep, steps.length - 1);
        const clampedEnd = Math.min(Math.max(clampedStart, endStep), steps.length - 1);
        const stageKind: SessionStageKind | undefined =
          typeof p.stageKind === "string" && VALID_STAGE_KINDS.has(p.stageKind as SessionStageKind)
            ? (p.stageKind as SessionStageKind)
            : undefined;
        phases.push({
          title: pTitle,
          startStep: clampedStart,
          endStep: clampedEnd,
          summary: asTrimmedString(p.summary, 2000) || "",
          ...(stageKind ? { stageKind } : {})
        });
      }
    }
    const keyFiles: SessionDossier["keyFiles"] = [];
    if (Array.isArray(d.keyFiles)) {
      for (const rawKf of d.keyFiles.slice(0, 30)) {
        if (!rawKf || typeof rawKf !== "object") continue;
        const kf = rawKf as Record<string, unknown>;
        const sanitized = sanitizeImportedRelPath(kf.file);
        if (sanitized.isSecret) {
          if (typeof kf.file === "string") skippedSecrets.add(kf.file.trim());
          continue;
        }
        if (!sanitized.path) continue;
        referencedFileSet.add(sanitized.path);
        keyFiles.push({
          file: sanitized.path,
          role: asTrimmedString(kf.role, 300) || "核心文件"
        });
      }
    }
    const subGoals: SessionSubGoal[] = [];
    if (Array.isArray(d.subGoals)) {
      for (const rawSg of d.subGoals.slice(0, 16)) {
        if (!rawSg || typeof rawSg !== "object") continue;
        const sg = rawSg as Record<string, unknown>;
        const sgTitle = asTrimmedString(sg.title, 240);
        if (!sgTitle) continue;
        const rawSgStatus = sg.status;
        const sgStatus: SessionSubGoal["status"] =
          rawSgStatus === "verified" || rawSgStatus === "exploring" || rawSgStatus === "unvisited"
            ? rawSgStatus
            : "verified";
        const sgFiles: string[] = [];
        if (Array.isArray(sg.files)) {
          for (const f of sg.files.slice(0, 24)) {
            const sanitized = sanitizeImportedRelPath(f);
            if (sanitized.path && !sgFiles.includes(sanitized.path)) sgFiles.push(sanitized.path);
          }
        }
        const sgSteps = Array.isArray(sg.stepIndices)
          ? sg.stepIndices.map(asNonNegativeInt).filter((n): n is number => n !== undefined && n < steps.length)
          : [];
        const sgSummary = asTrimmedString(sg.summary, 600);
        subGoals.push({
          id: asTrimmedString(sg.id, 80) || `sg-${subGoals.length + 1}`,
          title: sgTitle,
          status: sgStatus,
          ...(sgSummary ? { summary: sgSummary } : {}),
          stepIndices: sgSteps,
          files: sgFiles
        });
      }
    }
    const pivots = asStringArray(d.pivots, 16, 400);
    if (summary || goal || phases.length || keyFiles.length) {
      dossier = {
        source: "heuristic",
        status: "ready",
        skillId: asTrimmedString(d.skillId, 80) || "intent-dissector",
        generatedAt: exportedAt || now,
        stepCount: steps.length,
        ruleVersion: DOSSIER_RULE_VERSION,
        goal: goal || task,
        summary: summary || `${title}（共 ${steps.length} 步）`,
        phases,
        pivots,
        keyFiles,
        ...(subGoals.length ? { subGoals } : {})
      };
    }
  }

  const reviewAnnotations: ReviewAnnotation[] = [];
  if (Array.isArray(data.reviewAnnotations)) {
    for (const rawRev of data.reviewAnnotations.slice(0, MAX_IMPORT_REVIEWS)) {
      if (!rawRev || typeof rawRev !== "object") continue;
      const r = rawRev as Record<string, unknown>;
      const sanitized = sanitizeImportedRelPath(r.file);
      if (sanitized.isSecret) {
        if (typeof r.file === "string") skippedSecrets.add(r.file.trim());
        continue;
      }
      if (!sanitized.path) continue;
      const startLine = asPositiveInt(r.startLine);
      const comment = asTrimmedString(r.comment, 8000);
      if (startLine === undefined || !comment) continue;
      const endLine = Math.max(startLine, asPositiveInt(r.endLine) ?? startLine);
      const rawKind = typeof r.kind === "string" ? r.kind : "risk";
      const kind: ReviewAnnotationKind = VALID_REVIEW_KINDS.has(rawKind as ReviewAnnotationKind)
        ? (rawKind as ReviewAnnotationKind)
        : "risk";
      const codeSnippet = asTrimmedString(r.codeSnippet, 8000);
      const stepIndex = asNonNegativeInt(r.stepIndex);
      referencedFileSet.add(sanitized.path);
      reviewAnnotations.push({
        id: asTrimmedString(r.id, 80) || `html-review-${reviewAnnotations.length + 1}`,
        file: sanitized.path,
        startLine,
        endLine,
        kind,
        comment,
        ...(codeSnippet ? { codeSnippet } : {}),
        ...(stepIndex !== undefined && stepIndex < steps.length ? { stepIndex } : {}),
        ...(r.resolved === true ? { resolved: true } : {}),
        createdAt: asTrimmedString(r.createdAt, 64) || exportedAt || now
      });
    }
  }

  return {
    version,
    ...(exportedAt ? { exportedAt } : {}),
    repoName,
    ...(originalSourceKind ? { originalSourceKind } : {}),
    title,
    task,
    ...(actorModel ? { actorModel } : {}),
    ...(narratorModel ? { narratorModel } : {}),
    steps,
    ...(dossier ? { dossier } : {}),
    reviewAnnotations,
    referencedFiles: [...referencedFileSet],
    skippedSecretFiles: [...skippedSecrets]
  };
}
