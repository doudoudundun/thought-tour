import { aggregateSessionChanges, extractStepEditDiff, renderStepEditDiffUnified } from "./diff-utils.js";
import { resolveStepCommandVerification } from "./command-verification.js";
import { DOSSIER_RULE_VERSION, hasSecretPathSegment, NARRATOR_RULE_VERSION } from "./hygiene-rules.js";
import { renderInteractiveTourHtmlDocument } from "./interactive-html-template.js";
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
  blastRadiusFiles?: string[];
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
    additions?: number;
    deletions?: number;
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
  sessionId?: string;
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
    author?: string;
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
  sourceSessionId?: string;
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
    { file: string; moduleId: string; firstStep: number; steps: number[]; kind: string; additions: number; deletions: number }
  >();
  const trailEdges: Array<{ source: string; target: string; kind: string; stepIndex: number }> = [];
  let prevFile: string | undefined;

  for (const step of session.steps) {
    const file = step.primaryFile;
    if (!file || hasSecretPathSegment(file)) continue;
    let rec = fileMap.get(file);
    const kind = step.actionKind === "edit" || step.actionKind === "write" ? "edited" : "visited";
    const diff = step.actionKind === "edit" || step.actionKind === "write" ? extractStepEditDiff(step) : null;
    const stepAdds = diff?.totalAdditions ?? 0;
    const stepDels = diff?.totalDeletions ?? 0;
    if (!rec) {
      rec = {
        file,
        moduleId: inferSimpleModuleId(file, graph),
        firstStep: step.index,
        steps: [step.index],
        kind,
        additions: stepAdds,
        deletions: stepDels
      };
      fileMap.set(file, rec);
    } else {
      if (!rec.steps.includes(step.index)) rec.steps.push(step.index);
      if (kind === "edited") rec.kind = "edited";
      rec.additions += stepAdds;
      rec.deletions += stepDels;
    }
    if (prevFile && prevFile !== file) {
      if (!trailEdges.some((e) => e.source === prevFile && e.target === file)) {
        trailEdges.push({ source: prevFile, target: file, kind: "trail", stepIndex: step.index });
      }
    }
    prevFile = file;
  }

  if (!fileMap.size) return undefined;

  const byModule = new Map<string, Array<{ file: string; moduleId: string; firstStep: number; steps: number[]; kind: string; additions: number; deletions: number }>>();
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
        steps: item.steps,
        ...(item.additions > 0 ? { additions: item.additions } : {}),
        ...(item.deletions > 0 ? { deletions: item.deletions } : {})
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
    const safeBlast = (step.blastRadiusFiles ?? []).filter((f) => Boolean(f) && !hasSecretPathSegment(f)).slice(0, 16);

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
      ...(safeBlast.length ? { blastRadiusFiles: safeBlast } : {}),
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
    ...(session.id ? { sessionId: session.id } : {}),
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
            ...(a.author ? { author: a.author } : {}),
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

  return renderInteractiveTourHtmlDocument({
    docTitle,
    defaultTheme: payload.defaultTheme,
    safeJson,
    safeImportCmd
  });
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
  const sourceSessionId = asTrimmedString(data.sessionId, 120);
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

    const blastRadiusFiles: string[] = [];
    if (Array.isArray(s.blastRadiusFiles)) {
      for (const bf of s.blastRadiusFiles.slice(0, 20)) {
        const res = sanitizeImportedRelPath(bf);
        if (res.isSecret && typeof bf === "string") {
          skippedSecrets.add(bf.trim());
          continue;
        }
        if (res.path && !blastRadiusFiles.includes(res.path)) {
          blastRadiusFiles.push(res.path);
        }
      }
    }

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
      blastRadiusFiles,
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
      const author = asTrimmedString(r.author, 80);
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
        ...(author ? { author } : {}),
        ...(r.resolved === true ? { resolved: true } : {}),
        createdAt: asTrimmedString(r.createdAt, 64) || exportedAt || now
      });
    }
  }

  return {
    version,
    ...(exportedAt ? { exportedAt } : {}),
    ...(sourceSessionId ? { sourceSessionId } : {}),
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
