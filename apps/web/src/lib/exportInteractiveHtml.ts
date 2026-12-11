import {
  aggregateSessionChanges,
  extractStepEditDiff,
  resolveStepCommandVerification,
  type CodeGraph,
  type FileContentResponse,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { buildExplorationGraph } from "./explorationGraph.js";
import { safeFilenameSlug } from "./exportTour.js";

export interface InteractiveHtmlExportOptions {
  graph?: CodeGraph | null;
  fileSnippets?: ReadonlyMap<string, FileContentResponse | string>;
  theme?: "dark" | "light";
}

interface ExportedCodeWindow {
  startLine: number;
  focusStart?: number;
  focusEnd?: number;
  lines: string[];
}

interface ExportedDiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

interface ExportedStepPayload {
  index: number;
  title: string;
  phase: string;
  actionKind: string;
  toolName?: string;
  toolSummary: string;
  transitionLabel?: string;
  turnIndex?: number;
  turnPrompt?: string;
  primaryFile?: string;
  focusRange?: { startLine: number; endLine: number; symbolName?: string };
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
  codeWindow?: ExportedCodeWindow;
  diff?: {
    additions: number;
    deletions: number;
    files: Array<{
      filePath: string;
      changeKind: string;
      additions: number;
      deletions: number;
      hunks: Array<{ header?: string; lines: ExportedDiffLine[] }>;
    }>;
  };
  verification?: {
    status: string;
    summary: string;
    command: string;
    failures: Array<{ file: string; line?: number; message?: string }>;
  };
  pinnedNotes?: Array<{ question?: string; content: string }>;
}

interface ExportedTourPayload {
  version: string;
  exportedAt: string;
  defaultTheme: "dark" | "light";
  title: string;
  task: string;
  repoName: string;
  actorModel?: string;
  narratorModel?: string;
  dossier?: {
    summary: string;
    goal: string;
    phases: Array<{ title: string; startStep: number; endStep: number; summary: string; stageKind?: string }>;
    keyFiles: Array<{ file: string; role: string }>;
  };
  changesSummary?: {
    totalFiles: number;
    totalAdditions: number;
    totalDeletions: number;
  };
  reviewAnnotations?: Array<{
    file: string;
    startLine: number;
    endLine: number;
    kind: string;
    comment: string;
    resolved?: boolean;
  }>;
  graph?: {
    width: number;
    height: number;
    domains: Array<{ id: string; name: string; color: string; x: number; y: number; width: number; height: number }>;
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
  };
  steps: ExportedStepPayload[];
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

function buildExportedGraph(graph: CodeGraph | null | undefined, session: TourSession): ExportedTourPayload["graph"] {
  const built = buildExplorationGraph(graph ?? null, {
    repoRoot: session.repoRoot,
    activeStepIndex: Math.max(0, session.steps.length - 1),
    steps: session.steps,
    dossier: session.dossier
  }, {
    showBlast: false,
    showCandidates: false,
    showExcluded: false,
    revealScope: "built"
  });

  if (!built.nodes.length) return undefined;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const d of built.domains) {
    minX = Math.min(minX, d.x);
    minY = Math.min(minY, d.y);
    maxX = Math.max(maxX, d.x + d.width);
    maxY = Math.max(maxY, d.y + d.height);
  }
  for (const n of built.nodes) {
    minX = Math.min(minX, n.x - n.width / 2);
    minY = Math.min(minY, n.y - n.height / 2);
    maxX = Math.max(maxX, n.x + n.width / 2);
    maxY = Math.max(maxY, n.y + n.height / 2);
  }
  if (!Number.isFinite(minX)) return undefined;

  const pad = 28;
  const shiftX = pad - minX;
  const shiftY = pad - minY;
  const width = Math.max(420, Math.round(maxX - minX + pad * 2));
  const height = Math.max(260, Math.round(maxY - minY + pad * 2));

  return {
    width,
    height,
    domains: built.domains.map((d) => ({
      id: d.id,
      name: d.name,
      color: d.color,
      x: Math.round(d.x + shiftX),
      y: Math.round(d.y + shiftY),
      width: Math.round(d.width),
      height: Math.round(d.height)
    })),
    nodes: built.nodes.map((n) => ({
      file: n.file,
      label: n.file.split("/").pop() || n.file,
      x: Math.round(n.x + shiftX),
      y: Math.round(n.y + shiftY),
      width: Math.round(n.width),
      height: Math.round(n.height),
      kind: n.kind,
      color: n.moduleColor,
      firstStep: n.firstStep,
      steps: n.steps
    })),
    edges: built.edges.slice(0, 200).map((e) => ({
      source: e.from,
      target: e.to,
      kind: e.kind,
      ...(e.stepIndex !== undefined ? { stepIndex: e.stepIndex } : {})
    }))
  };
}

/**
 * Generates a self-contained, zero-dependency, XSS-safe offline interactive HTML walkthrough
 * featuring a step-by-step code/diff viewer, Fog-of-War SVG exploration graph, narrator cards,
 * pinned notes, and review annotations.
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

  const steps: ExportedStepPayload[] = session.steps.map((step) => {
    const isEdit = step.actionKind === "edit" || step.actionKind === "write";
    const editDiff = isEdit ? extractStepEditDiff(step) : null;
    const verification = step.actionKind === "bash" ? resolveStepCommandVerification(step) : null;

    return {
      index: step.index,
      title: step.narrator.title || step.toolSummary,
      phase: step.phase,
      actionKind: step.actionKind,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      toolSummary: step.toolSummary,
      ...(step.transitionLabel ? { transitionLabel: step.transitionLabel } : {}),
      ...(step.turnIndex ? { turnIndex: step.turnIndex } : {}),
      ...(step.turnPrompt ? { turnPrompt: step.turnPrompt } : {}),
      ...(step.primaryFile ? { primaryFile: step.primaryFile } : {}),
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
      codeWindow: buildCodeWindow(step, options.fileSnippets),
      ...(editDiff
        ? {
            diff: {
              additions: editDiff.totalAdditions,
              deletions: editDiff.totalDeletions,
              files: editDiff.files.map((f) => ({
                filePath: f.filePath,
                changeKind: f.changeKind,
                additions: f.additions,
                deletions: f.deletions,
                hunks: f.hunks.map((h) => ({
                  ...(h.header ? { header: h.header } : {}),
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
              summary: verification.summary,
              command: verification.command,
              failures: (verification.failureLocations ?? []).map((loc) => ({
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
              ...(n.question ? { question: n.question } : {}),
              content: n.content
            }))
          }
        : {})
    };
  });

  const payload: ExportedTourPayload = {
    version: "0.1.0",
    exportedAt: new Date().toISOString(),
    defaultTheme: options.theme ?? "dark",
    title: session.title || "ThoughtTour 架构导览",
    task: session.task || "",
    repoName,
    ...(session.actorModel ? { actorModel: session.actorModel } : {}),
    ...(session.narratorModel ? { narratorModel: session.narratorModel } : {}),
    ...(session.dossier
      ? {
          dossier: {
            summary: session.dossier.summary,
            goal: session.dossier.goal,
            phases: session.dossier.phases.map((p) => ({
              title: p.title,
              startStep: p.startStep,
              endStep: p.endStep,
              summary: p.summary,
              ...(p.stageKind ? { stageKind: p.stageKind } : {})
            })),
            keyFiles: session.dossier.keyFiles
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
    ...(session.reviewAnnotations?.length
      ? {
          reviewAnnotations: session.reviewAnnotations.map((a) => ({
            file: a.file,
            startLine: a.startLine,
            endLine: a.endLine,
            kind: a.kind,
            comment: a.comment,
            resolved: a.resolved
          }))
        }
      : {}),
    graph: buildExportedGraph(options.graph, session),
    steps
  };

  const docTitle = escapeHtmlAttr(`${payload.title} · ThoughtTour Interactive Walkthrough`);
  const safeJson = escapeJsonForScriptTag(payload);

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
.brand-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 44vw; }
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
  <span>快捷键：<code>←</code> / <code>→</code> 切步 · <code>Space</code> 播放 · 离线单文件无需联网</span>
  <span>Built with <a href="https://github.com/doudoudundun/thought-tour" target="_blank" rel="noopener noreferrer">ThoughtTour</a></span>
</footer>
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

export function downloadInteractiveTourHtml(
  session: TourSession,
  options: InteractiveHtmlExportOptions = {}
): string {
  const html = buildInteractiveTourHtml(session, options);
  const slug = safeFilenameSlug(session.title || session.task || "thought-tour");
  const filename = `${slug}-interactive-tour.html`;
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 100);
  return filename;
}
