import { randomBytes } from "node:crypto";

/**
 * Generates the static HTML/CSS/JS shell for the VS Code Activity Bar webview.
 * State updates are pushed incrementally via `webview.postMessage({ type: "render", state })`
 * to avoid full DOM reloads on every step or narration event.
 */
export function buildSidebarShellHtml(initialState: unknown): string {
  const nonce = randomBytes(16).toString("base64");
  const initialJson = initialState
    ? JSON.stringify(initialState).replace(/</g, "\\u003c")
    : "null";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<style nonce="${nonce}">
  :root {
    --tt-accent: #8adac3;
    --tt-accent-muted: rgba(138, 218, 195, 0.14);
    --tt-accent-border: rgba(138, 218, 195, 0.44);
    --tt-ok: var(--vscode-charts-green, #34d399);
    --tt-warn: var(--vscode-charts-yellow, #fbbf24);
  }
  body.vscode-light,
  body.vscode-high-contrast-light {
    --tt-accent: #147b66;
    --tt-accent-muted: rgba(20, 123, 102, 0.11);
    --tt-accent-border: rgba(20, 123, 102, 0.42);
    --tt-ok: #059669;
    --tt-warn: #d97706;
  }
  * { box-sizing: border-box; }
  html, body {
    height: 100%;
    margin: 0;
    padding: 0;
  }
  body {
    display: flex;
    flex-direction: column;
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    padding: 8px 10px 10px;
    font-size: 12px;
    line-height: 1.5;
    overflow: hidden;
  }
  button {
    font-family: inherit;
    color: inherit;
    cursor: pointer;
    border-radius: 5px;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }
  button:focus-visible,
  input:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: -1px;
  }
  button:disabled { opacity: 0.42; cursor: not-allowed; }
  button.primary {
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    font-weight: 600;
    font-size: 12px;
    padding: 6px 10px;
  }
  .workbench-btn { width: 100%; margin-bottom: 6px; }
  .toolbar-compact,
  .utility-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--vscode-panel-border);
    flex-wrap: wrap;
    flex: none;
  }
  .status-inline {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .status-inline .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .status-inline.ok { color: var(--tt-ok); }
  .status-inline.warn { color: var(--tt-warn); }
  .utility-actions {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-wrap: wrap;
  }
  .quiet-btn {
    border: 1px solid transparent;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    padding: 2px 6px;
    font-size: 11px;
    line-height: 1.4;
  }
  .quiet-btn:hover:not(:disabled) {
    color: var(--vscode-foreground);
    background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.16));
  }
  .quiet-btn.live-on {
    color: var(--tt-ok);
    border-color: color-mix(in srgb, var(--tt-ok) 40%, transparent);
  }
  .section-goal {
    padding: 7px 0;
    border-bottom: 1px solid var(--vscode-panel-border);
    flex: none;
  }
  .goal-text {
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--vscode-descriptionForeground);
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
  }
  .tabs-stepper-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 7px 0 6px;
    border-bottom: 1px solid var(--vscode-panel-border);
    flex: none;
  }
  .seg-tabs {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: 6px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    min-width: 0;
  }
  .seg-tab {
    border: 0;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    padding: 3px 7px;
    font-size: 11px;
    font-weight: 500;
    border-radius: 4px;
    white-space: nowrap;
  }
  .seg-tab.active {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
    font-weight: 600;
  }
  .stepper-inline {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: none;
  }
  .step-nav-btn {
    border: 1px solid var(--vscode-panel-border);
    background: transparent;
    color: var(--vscode-foreground);
    width: 22px;
    height: 22px;
    padding: 0;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .step-nav-btn:hover:not(:disabled) {
    background: var(--vscode-list-hoverBackground);
    border-color: var(--vscode-focusBorder);
  }
  .pager {
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    min-width: 34px;
    text-align: center;
  }
  .outline-tools {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 6px 0;
    border-bottom: 1px solid var(--vscode-panel-border);
    flex: none;
  }
  .outline-filter-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .filter-seg {
    display: inline-flex;
    padding: 1px;
    border-radius: 5px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    flex: none;
  }
  .filter-btn {
    border: 0;
    background: transparent;
    color: var(--vscode-descriptionForeground);
    padding: 2px 6px;
    font-size: 10.5px;
    border-radius: 4px;
  }
  .filter-btn.active {
    background: var(--tt-accent-muted);
    color: var(--tt-accent);
    font-weight: 600;
  }
  .filter-search {
    flex: 1 1 auto;
    min-width: 0;
    height: 22px;
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-input-background, var(--vscode-editor-background));
    color: var(--vscode-input-foreground, var(--vscode-foreground));
    font-family: inherit;
    font-size: 11px;
  }
  .panel-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding-top: 6px;
  }
  .step-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .step-item {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    width: 100%;
    text-align: left;
    border: 0;
    border-left: 2px solid transparent;
    border-radius: 0 5px 5px 0;
    background: transparent;
    padding: 6px 8px 6px 7px;
  }
  .step-item:hover {
    background: var(--vscode-list-hoverBackground);
  }
  .step-item.active {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
    border-left-color: var(--tt-accent);
  }
  .step-num {
    flex: none;
    min-width: 24px;
    text-align: left;
    font-family: var(--vscode-editor-font-family);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    font-weight: 700;
    color: var(--vscode-descriptionForeground);
    line-height: 1.45;
  }
  .step-item.active .step-num { color: inherit; }
  .step-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .step-name {
    font-size: 12px;
    font-weight: 500;
    line-height: 1.38;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
  }
  .step-item.active .step-name { font-weight: 600; }
  .step-meta {
    font-family: var(--vscode-editor-font-family);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .step-item.active .step-meta {
    color: inherit;
    opacity: 0.86;
  }
  .detail-sections {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .section {
    padding: 6px 0 8px;
    border-bottom: 1px solid var(--vscode-panel-border);
  }
  .section:last-child { border-bottom: 0; }
  .section-label,
  .callout-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 4px;
  }
  .detail-title {
    font-size: 13px;
    font-weight: 700;
    line-height: 1.38;
    margin-bottom: 4px;
  }
  .body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 12px;
    line-height: 1.5;
  }
  .file-link-btn {
    margin-top: 6px;
    display: block;
    width: 100%;
    text-align: left;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    color: var(--vscode-textLink-foreground, #38bdf8);
    padding: 4px 8px;
    font-family: var(--vscode-editor-font-family);
    font-variant-numeric: tabular-nums;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .file-link-btn:hover { border-color: var(--vscode-focusBorder); }
  .callout {
    padding: 6px 8px 6px 9px;
    border-left: 2px solid var(--vscode-panel-border);
    border-radius: 0 5px 5px 0;
    background: color-mix(in srgb, var(--vscode-foreground) 5%, transparent);
  }
  .callout.contract { border-left-color: var(--tt-accent); }
  .callout.hint,
  .callout.pitfall { border-left-color: var(--tt-warn); }
  .callout ul { margin: 2px 0 0 16px; padding: 0; }
  .callout li { margin-bottom: 3px; }
  .term-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 6px;
  }
  .term-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid var(--tt-accent-border);
    background: var(--tt-accent-muted);
    color: var(--tt-accent);
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
  }
  .term-chip:hover { border-color: var(--tt-accent); }
  .term-line { opacity: 0.8; font-variant-numeric: tabular-nums; }
  .bridge-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 4px;
    border: 1px solid color-mix(in srgb, var(--tt-warn) 50%, transparent);
    background: color-mix(in srgb, var(--tt-warn) 12%, transparent);
    color: var(--tt-warn);
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
  }
  .bridge-chip:hover { border-color: var(--tt-warn); }
  .status-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 5px;
  }
  .status-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    border: 1px solid var(--vscode-panel-border);
    color: var(--vscode-descriptionForeground);
    background: color-mix(in srgb, var(--vscode-foreground) 6%, transparent);
  }
  .status-pill.is-pending {
    color: var(--tt-warn);
    border-color: color-mix(in srgb, var(--tt-warn) 46%, transparent);
  }
  .status-pill.is-turn {
    color: var(--tt-accent);
    border-color: var(--tt-accent-border);
  }
  .turn-divider {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 7px 0 3px;
    padding: 3px 6px;
    border-radius: 4px;
    border-left: 2px solid var(--tt-accent);
    background: var(--tt-accent-muted);
    font-size: 10.5px;
    color: var(--vscode-foreground);
  }
  .turn-divider-label {
    flex: none;
    font-weight: 700;
    color: var(--tt-accent);
  }
  .turn-divider-prompt {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
  }
  .file-action-row {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 6px;
  }
  .file-action-row .file-link-btn {
    margin-top: 0;
    flex: 1 1 auto;
    min-width: 0;
  }
  .diff-open-btn {
    flex: none;
    padding: 4px 8px;
    border: 1px solid var(--tt-accent-border);
    background: var(--tt-accent-muted);
    color: var(--tt-accent);
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .diff-open-btn:hover { border-color: var(--tt-accent); }
  .diff-file-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
  }
  .diff-file-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    padding: 3px 7px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
    text-align: left;
  }
  .diff-file-btn:hover { border-color: var(--tt-accent); }
  .diff-file-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .diff-stat-add { color: var(--tt-ok); font-variant-numeric: tabular-nums; }
  .diff-stat-del { color: var(--vscode-charts-red, #f87171); font-variant-numeric: tabular-nums; margin-left: 4px; }
  .explain-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
  }
  .explain-item,
  .explain-item-btn {
    display: block;
    width: 100%;
    text-align: left;
    padding: 4px 7px;
    border-radius: 4px;
    border: 1px solid transparent;
    background: color-mix(in srgb, var(--vscode-foreground) 4%, transparent);
    font-size: 11.5px;
    line-height: 1.46;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .explain-item-btn {
    border-color: color-mix(in srgb, var(--vscode-panel-border) 75%, transparent);
  }
  .explain-item-btn:hover {
    border-color: var(--tt-accent);
    background: var(--tt-accent-muted);
  }
  .callout.verify-pass { border-left-color: var(--tt-ok); }
  .callout.verify-fail { border-left-color: var(--vscode-charts-red, #f87171); }
  .callout.notes { border-left-color: var(--vscode-charts-blue, #60a5fa); }
  .note-item + .note-item {
    margin-top: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--vscode-panel-border);
  }
  .note-q {
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
    margin-bottom: 2px;
  }
  .subagent-item {
    padding: 4px 6px;
    border-radius: 4px;
    border: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    font-size: 11px;
  }
  .subagent-item + .subagent-item { margin-top: 4px; }
  .subagent-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-weight: 600;
  }
  .subagent-meta {
    color: var(--vscode-descriptionForeground);
    font-size: 10.5px;
  }
  .raw-details summary {
    cursor: pointer;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
  }
  pre {
    margin: 6px 0 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
    opacity: 0.88;
    max-height: 220px;
    overflow: auto;
  }
  .empty {
    color: var(--vscode-descriptionForeground);
    padding: 14px 2px;
    font-size: 12px;
  }
  .intent-disclosure {
    flex: none;
    border-bottom: 1px solid var(--vscode-panel-border);
    padding: 5px 0;
  }
  .intent-summary {
    cursor: pointer;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--vscode-descriptionForeground);
    list-style-position: inside;
  }
  .intent-summary:hover { color: var(--vscode-foreground); }
  .gap-count,
  .pivot-mark {
    color: var(--tt-warn);
    font-weight: 600;
  }
  .intent-details-body {
    padding: 6px 0 2px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .intent-goal-row,
  .intent-gap-row {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    line-height: 1.4;
  }
  .intent-glyph { flex: none; font-weight: 700; }
  .intent-goal-row.is-verified .intent-glyph { color: var(--tt-ok); }
  .intent-goal-row.is-exploring .intent-glyph { color: var(--tt-accent); }
  .intent-goal-row.is-unvisited .intent-glyph { color: var(--tt-warn); }
  .intent-goal-title,
  .intent-gap-area {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .intent-gap-area { color: var(--tt-warn); }
  .intent-jump {
    flex: none;
    font-family: var(--vscode-editor-font-family);
    font-variant-numeric: tabular-nums;
    border-color: var(--vscode-panel-border);
  }
  .phase-group + .phase-group {
    margin-top: 6px;
  }
  button.phase-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    padding: 4px 5px;
    margin-bottom: 2px;
    border: 0;
    border-bottom: 1px solid var(--vscode-panel-border);
    border-radius: 4px 4px 0 0;
    background: transparent;
    text-align: left;
    font-size: 11px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
  }
  button.phase-group-head:hover {
    background: var(--vscode-list-hoverBackground);
    color: var(--vscode-foreground);
  }
  button.phase-group-head.is-current {
    color: var(--tt-accent);
  }
  .phase-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .phase-range {
    flex: none;
    font-family: var(--vscode-editor-font-family);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
    opacity: 0.86;
  }
  @media (prefers-reduced-motion: reduce) {
    button { transition-duration: 0.01ms !important; }
  }
</style>
</head>
<body>
  <div id="top-area"></div>
  <div id="goal-area"></div>
  <div id="intent-area"></div>
  <div id="tabs-area"></div>
  <div id="outline-tools" class="outline-tools" style="display:none">
    <div class="outline-filter-row">
      <div class="filter-seg" role="group" aria-label="步骤筛选">
        <button type="button" class="filter-btn active" data-filter="all">全部</button>
        <button type="button" class="filter-btn" data-filter="pivots">转折</button>
        <button type="button" class="filter-btn" data-filter="edits">改动</button>
      </div>
      <input id="step-search" type="search" class="filter-search" placeholder="筛选文件或步骤…" aria-label="筛选步骤" />
    </div>
  </div>
  <div id="panel-scroll" class="panel-scroll"></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let currentState = ${initialJson};
  let filterMode = "all";
  let searchQuery = "";
  let expandedPhases = Object.create(null);
  let intentExpanded = false;
  let lastSessionId = currentState ? currentState.sessionId : null;
  let lastActiveIndex = -1;
  let lastTab = null;

  function esc(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderStepRow(item, activeIndex) {
    const cls = item.index === activeIndex ? "active" : item.index < activeIndex ? "visited" : "";
    const tags = [];
    if (item.hasDiff) tags.push('<span class="diff-stat-add">Diff</span>');
    if (item.isPivot) tags.push('<span class="pivot-mark">转折</span>');
    const tagStr = tags.join(" · ");
    const combinedMeta = item.meta
      ? esc(item.meta) + (tagStr ? " · " + tagStr : "")
      : tagStr;
    return '<button type="button" class="step-item ' + cls + '" data-action="selectStep" data-index="' + item.index + '" title="' + esc(item.title) + '">' +
      '<span class="step-num">#' + (item.index + 1) + '</span>' +
      '<span class="step-main">' +
        '<span class="step-name">' + esc(item.title) + '</span>' +
        (combinedMeta ? '<span class="step-meta" title="' + esc(item.metaTitle) + '">' + combinedMeta + '</span>' : '') +
      '</span>' +
    '</button>';
  }

  function renderStepsWithTurnDividers(items, activeIndex, allSteps) {
    const parts = [];
    let lastTurn = null;
    for (const item of items) {
      const prevStep = item.index > 0 ? allSteps[item.index - 1] : null;
      const isNewTurn =
        typeof item.turnIndex === "number" &&
        item.turnIndex > 1 &&
        ((prevStep && prevStep.turnIndex !== item.turnIndex) || (lastTurn !== null && lastTurn !== item.turnIndex));
      if (isNewTurn) {
        parts.push(
          '<div class="turn-divider" role="note">' +
            '<span class="turn-divider-label">第 ' + item.turnIndex + ' 轮</span>' +
            (item.turnPrompt ? '<span class="turn-divider-prompt" title="' + esc(item.turnPrompt) + '">' + esc(item.turnPrompt) + '</span>' : '') +
          '</div>'
        );
      }
      if (typeof item.turnIndex === "number") lastTurn = item.turnIndex;
      parts.push(renderStepRow(item, activeIndex));
    }
    return parts.join("");
  }

  function renderOutlineHtml(state) {
    if (!state.steps.length) {
      return '<div class="empty">连接工作台或在右侧导入 DSH / Claude Code / Codex / Gemini 日志后，这里会同步展示步骤目录与思维解说。</div>';
    }
    const q = searchQuery.trim().toLowerCase();
    const isFiltered = filterMode !== "all" || q.length > 0;
    const matchStep = (item) => {
      if (filterMode === "pivots" && !item.isPivot) return false;
      if (filterMode === "edits" && !item.isEdit) return false;
      if (!q) return true;
      return (item.title + " " + item.meta + " " + item.metaTitle).toLowerCase().includes(q);
    };

    if (!state.phases.length) {
      const filtered = state.steps.filter(matchStep);
      return filtered.length
        ? '<div class="step-list" role="list" aria-label="探索步骤目录">' + renderStepsWithTurnDividers(filtered, state.activeIndex, state.steps) + '</div>'
        : '<div class="empty">没有匹配当前筛选条件的步骤。</div>';
    }

    const autoCollapse = state.steps.length > 24;
    const groups = [];
    for (let pIdx = 0; pIdx < state.phases.length; pIdx++) {
      const phase = state.phases[pIdx];
      const slice = state.steps.slice(phase.startStep, phase.endStep + 1).filter(matchStep);
      if (!slice.length) continue;
      const isCurrent = state.activeIndex >= phase.startStep && state.activeIndex <= phase.endStep;
      const defaultOpen = !autoCollapse || isCurrent;
      const isOpen = isFiltered ? true : (Object.prototype.hasOwnProperty.call(expandedPhases, pIdx) ? expandedPhases[pIdx] : defaultOpen);
      const glyph = isOpen ? "▾" : "▸";
      const rangeStr = "#" + (phase.startStep + 1) + (phase.endStep > phase.startStep ? "–" + (phase.endStep + 1) : "") + " (" + (phase.endStep - phase.startStep + 1) + ")";
      const editPrefix = phase.editCount ? phase.editCount + "改 · " : "";
      groups.push(
        '<div class="phase-group">' +
          '<button type="button" class="phase-group-head' + (isCurrent ? " is-current" : "") + '" data-toggle-phase="' + pIdx + '" aria-expanded="' + (isOpen ? "true" : "false") + '" title="' + esc(phase.summary) + '">' +
            '<span class="phase-name">' + glyph + " 阶段 " + (pIdx + 1) + " · " + esc(phase.title) + '</span>' +
            '<span class="phase-range">' + esc(editPrefix + rangeStr) + '</span>' +
          '</button>' +
          (isOpen ? renderStepsWithTurnDividers(slice, state.activeIndex, state.steps) : "") +
        '</div>'
      );
    }
    return groups.length
      ? '<div class="step-list" role="list" aria-label="探索步骤目录">' + groups.join("") + '</div>'
      : '<div class="empty">没有匹配当前筛选条件的步骤。</div>';
  }

  function renderDetailHtml(state) {
    const d = state.detail;
    if (!d) {
      return '<div class="empty">连接工作台或在右侧导入 DSH / Claude Code / Codex / Gemini 日志后，这里会实时同步思维解说、契约关联与代码词级高亮。</div>';
    }
    const pills = [];
    if (d.narrationStatus === "pending") {
      pills.push('<span class="status-pill is-pending">精讲生成中…</span>');
    }
    if (typeof d.turnIndex === "number" && d.turnIndex > 1) {
      pills.push('<span class="status-pill is-turn" title="' + esc(d.turnPrompt || "") + '">第 ' + d.turnIndex + ' 轮对话</span>');
    }
    if (d.readingOrderRole === "clustered-continuation") {
      pills.push('<span class="status-pill">同文件续读</span>');
    } else if (d.readingOrderRole === "deferred-parallel") {
      pills.push('<span class="status-pill">顺延并行</span>');
    }

    const fileActionHtml = (d.fileRangeText || d.hasNativeDiff)
      ? '<div class="file-action-row">' +
          (d.fileRangeText ? '<button type="button" class="file-link-btn" data-action="openFile" title="' + esc(d.fileRangeText) + '">' + esc(d.fileRangeText) + '</button>' : '') +
          (d.hasNativeDiff ? '<button type="button" class="diff-open-btn" data-action="openDiff" data-index="' + d.stepIndex + '" title="在左侧 VS Code 编辑器打开原生左右 Diff 对比">原生 Diff</button>' : '') +
        '</div>'
      : "";

    const diffFilesHtml = d.diffFiles && d.diffFiles.length
      ? '<div class="section"><div class="section-label">本步改动文件（点击打开原生 Diff）</div><div class="diff-file-list">' +
          d.diffFiles.map((f) =>
            '<button type="button" class="diff-file-btn" data-action="openDiff" data-index="' + d.stepIndex + '" data-file="' + esc(f.filePath) + '" title="' + esc(f.filePath) + '">' +
              '<span class="diff-file-name">' + esc(f.fileBase) + '</span>' +
              '<span><span class="diff-stat-add">+' + f.additions + '</span><span class="diff-stat-del">-' + f.deletions + '</span></span>' +
            '</button>'
          ).join("") +
        '</div></div>'
      : "";

    const verifyHtml = d.verification
      ? '<div class="callout ' + (d.verification.status === "passed" ? "verify-pass" : "verify-fail") + '">' +
          '<div class="callout-label">' + (d.verification.status === "passed" ? "命令验证通过" : "命令验证失败") + '</div>' +
          '<div class="body">' + esc(d.verification.summary) + '</div>' +
          (d.verification.locations.length
            ? '<div class="term-row">' + d.verification.locations.map((loc) =>
                '<button type="button" class="term-chip" data-action="inspectFile" data-file="' + esc(loc.file) + '"' + (loc.line ? ' data-line="' + loc.line + '"' : '') + ' title="' + esc(loc.message || loc.file) + '">' +
                  esc(loc.fileBase) + (loc.line ? '<span class="term-line">L' + loc.line + '</span>' : '') +
                '</button>'
              ).join("") + '</div>'
            : '') +
        '</div>'
      : "";

    const explainHtml = d.codeExplanation && d.codeExplanation.length
      ? '<div class="section"><div class="section-label">' + (d.hasNativeDiff ? "改动释义" : "代码释义") + '（点击带行号条目可定位）</div><div class="explain-list">' +
          d.codeExplanation.map((item) => {
            if (item.line) {
              const endAttr = item.endLine ? ' data-end-line="' + item.endLine + '"' : "";
              const termAttr = item.term ? ' data-term="' + esc(item.term) + '"' : "";
              return '<button type="button" class="explain-item-btn" data-action="openTerm" data-line="' + item.line + '"' + endAttr + termAttr + '>' + esc(item.text) + '</button>';
            }
            return '<div class="explain-item">' + esc(item.text) + '</div>';
          }).join("") +
        '</div></div>'
      : "";

    const subagentsHtml = d.subagents && d.subagents.length
      ? '<div class="section"><div class="section-label">委派子任务</div>' +
          d.subagents.map((sub) =>
            '<div class="subagent-item">' +
              '<div class="subagent-head"><span>' + esc(sub.label) + '</span><span class="subagent-meta">' + esc(sub.status) + (sub.stepCount ? ' · ' + sub.stepCount + '步' : '') + '</span></div>' +
              (sub.summary ? '<div class="body">' + esc(sub.summary) + '</div>' : '') +
            '</div>'
          ).join("") +
        '</div>'
      : "";

    const bridgeHtml = d.bridgeBookmarks && d.bridgeBookmarks.length
      ? '<div class="term-row">' + d.bridgeBookmarks.map((bm) =>
          '<button type="button" class="bridge-chip" data-action="selectStep" data-index="' + bm.nextStepIndex + '" title="L' + bm.line + '：' + esc(bm.snippet) + '">→ #' + (bm.nextStepIndex + 1) + ' ' + esc(bm.nextLabel) + '<span class="term-line">L' + bm.line + '</span></button>'
        ).join("") + '</div>'
      : "";

    const termsHtml = d.termLinks.length
      ? '<div class="term-row">' + d.termLinks.map((link) => {
          const lineAttr = link.line ? ' data-line="' + link.line + '"' : "";
          const lineLabel = link.line ? '<span class="term-line">L' + link.line + '</span>' : "";
          return '<button type="button" class="term-chip" data-action="openTerm" data-term="' + esc(link.label) + '"' + lineAttr + '>' + esc(link.label) + lineLabel + '</button>';
        }).join("") + '</div>'
      : "";

    const notesHtml = d.pinnedNotes && d.pinnedNotes.length
      ? '<div class="callout notes"><div class="callout-label">钉选笔记（' + d.pinnedNotes.length + '）</div>' +
          d.pinnedNotes.map((note) =>
            '<div class="note-item">' +
              (note.question ? '<div class="note-q">问：' + esc(note.question) + '</div>' : '') +
              '<div class="body">' + esc(note.content) + '</div>' +
            '</div>'
          ).join("") +
        '</div>'
      : "";

    return '<div class="detail-sections">' +
      '<div class="section">' +
        (pills.length ? '<div class="status-pills">' + pills.join("") + '</div>' : '') +
        '<div class="section-label">' + (d.phaseTitle ? "阶段 · " + esc(d.phaseTitle) + " · " : "") + "为什么这样探索 · " + esc(d.toolSummary) + '</div>' +
        '<div class="detail-title">' + esc(d.title) + '</div>' +
        '<div class="body">' + esc(d.why) + '</div>' +
        fileActionHtml +
      '</div>' +
      verifyHtml +
      diffFilesHtml +
      (d.discardedHypothesis ? '<div class="callout pitfall"><div class="callout-label">排除 / 转向思路</div><div class="body">' + esc(d.discardedHypothesis) + '</div></div>' : '') +
      (d.focusHint ? '<div class="callout hint"><div class="callout-label">重点关注</div><div class="body">' + esc(d.focusHint) + '</div></div>' : '') +
      '<div class="section"><div class="section-label">这一步得到了什么</div><div class="body">' + esc(d.whatFound) + '</div></div>' +
      explainHtml +
      subagentsHtml +
      ((d.nextStepUsage || d.termLinks.length || (d.bridgeBookmarks && d.bridgeBookmarks.length))
        ? '<div class="callout contract"><div class="callout-label">下一步契约与跳转书签</div>' +
            (d.nextStepUsage ? '<div class="body">' + esc(d.nextStepUsage) + '</div>' : '') +
            bridgeHtml +
            termsHtml +
          '</div>'
        : '') +
      notesHtml +
      (d.pitfalls.length ? '<div class="callout pitfall"><div class="callout-label">需要注意的坑</div><ul>' + d.pitfalls.map((p) => '<li>' + esc(p) + '</li>').join("") + '</ul></div>' : '') +
      (d.rawReasoning ? '<details class="section raw-details"><summary>原始开放思维链（' + d.rawReasoning.length + ' 字符）</summary><pre>' + esc(d.rawReasoning) + '</pre></details>' : '') +
    '</div>';
  }

  function applyRender(state) {
    currentState = state;
    if (!state) return;

    if (state.sessionId !== lastSessionId) {
      filterMode = "all";
      searchQuery = "";
      expandedPhases = Object.create(null);
      const searchEl = document.getElementById("step-search");
      if (searchEl) searchEl.value = "";
    }

    const scrollBox = document.getElementById("panel-scroll");
    const prevScrollTop = scrollBox ? scrollBox.scrollTop : 0;

    const topArea = document.getElementById("top-area");
    if (topArea) {
      const dotCls = state.connected ? "ok" : "warn";
      const statusText = state.connected ? "已连接" : "未连接";
      const liveCls = state.liveFollow ? " live-on" : "";
      const liveText = state.liveFollow ? "Live" : "跟随";
      if (state.workbenchOpen) {
        topArea.innerHTML =
          '<div class="toolbar-compact">' +
            '<span class="status-inline ' + dotCls + '"><i class="dot" aria-hidden="true"></i>' + statusText + '</span>' +
            '<div class="utility-actions">' +
              '<button type="button" class="quiet-btn" data-action="sendToNarrator" title="将左侧当前文件/选区/图片放入右侧拆解对话">放入拆解</button>' +
              '<button type="button" class="quiet-btn" data-action="importLogs" title="导入本地 Agent 日志">导入</button>' +
              '<button type="button" class="quiet-btn" data-action="openConfig" title="模型与资源配置">配置</button>' +
              (state.connected ? '<button type="button" class="quiet-btn' + liveCls + '" data-action="toggleLiveFollow" title="切换 Live 跟随">' + liveText + '</button>' : '') +
              '<button type="button" class="quiet-btn" data-action="connect" title="重连本地服务">重连</button>' +
            '</div>' +
          '</div>';
      } else {
        topArea.innerHTML =
          '<button type="button" class="primary workbench-btn" data-action="openWorkbench">打开右侧分屏工作台</button>' +
          '<div class="utility-row">' +
            '<span class="status-inline ' + dotCls + '"><i class="dot" aria-hidden="true"></i>' + statusText + '</span>' +
            '<div class="utility-actions">' +
              '<button type="button" class="quiet-btn" data-action="sendToNarrator" title="将左侧当前文件/选区/图片放入右侧拆解对话">放入拆解</button>' +
              '<button type="button" class="quiet-btn" data-action="importLogs">导入日志</button>' +
              '<button type="button" class="quiet-btn" data-action="openConfig">模型配置</button>' +
              (state.connected ? '<button type="button" class="quiet-btn' + liveCls + '" data-action="toggleLiveFollow">' + liveText + '</button>' : '') +
              '<button type="button" class="quiet-btn" data-action="connect">重连</button>' +
            '</div>' +
          '</div>';
      }
    }

    const goalArea = document.getElementById("goal-area");
    if (goalArea) {
      goalArea.innerHTML = state.summaryText
        ? '<div class="section-goal" title="' + esc(state.summaryText) + '"><div class="goal-text">' + esc(state.summaryText) + '</div></div>'
        : "";
    }

    const intentArea = document.getElementById("intent-area");
    if (intentArea) {
      if (state.steps.length > 0 && (state.intentParts.length > 0 || state.gapCount > 0 || state.subGoals.length > 0)) {
        const gapSpan = state.gapCount > 0 ? '<span class="gap-count">' + state.gapCount + ' 缺口</span>' : "";
        const summaryHtml = esc(state.intentParts.join(" · ") || "意图拆解") + (gapSpan ? (state.intentParts.length ? " · " : "") + gapSpan : "");
        const goalsHtml = state.subGoals.length
          ? '<div class="intent-subgoals">' + state.subGoals.map((g) => {
              const glyph = g.status === "verified" ? "✓" : g.status === "exploring" ? "◐" : "○";
              const jump = g.firstStep !== undefined
                ? '<button type="button" class="quiet-btn intent-jump" data-action="selectStep" data-index="' + g.firstStep + '">#' + (g.firstStep + 1) + '</button>'
                : (g.firstFile ? '<button type="button" class="quiet-btn intent-jump" data-action="inspectFile" data-file="' + esc(g.firstFile) + '" title="' + esc(g.firstFile) + '">打开</button>' : "");
              return '<div class="intent-goal-row is-' + esc(g.status) + '"><span class="intent-glyph">' + glyph + '</span><span class="intent-goal-title" title="' + esc(g.summary || g.title) + '">' + esc(g.title) + '</span>' + jump + '</div>';
            }).join("") + '</div>'
          : "";
        const gapsHtml = state.gaps.length
          ? '<div class="intent-gaps">' + state.gaps.map((gap) => {
              const jump = gap.file ? '<button type="button" class="quiet-btn intent-jump" data-action="inspectFile" data-file="' + esc(gap.file) + '" title="' + esc(gap.file) + '">' + esc(gap.fileBase || gap.file) + '</button>' : "";
              return '<div class="intent-gap-row"><span class="intent-gap-area">缺口 · ' + esc(gap.area) + '</span>' + jump + '</div>';
            }).join("") + '</div>'
          : "";
        intentArea.innerHTML =
          '<details id="intent-disclosure" class="intent-disclosure"' + (intentExpanded ? " open" : "") + '>' +
            '<summary class="intent-summary"><span class="intent-summary-text">' + summaryHtml + '</span></summary>' +
            '<div class="intent-details-body">' + goalsHtml + gapsHtml + '</div>' +
          '</details>';
        const det = document.getElementById("intent-disclosure");
        if (det) {
          det.addEventListener("toggle", () => { intentExpanded = det.open; });
        }
      } else {
        intentArea.innerHTML = "";
      }
    }

    const tabsArea = document.getElementById("tabs-area");
    if (tabsArea) {
      if (state.steps.length > 0) {
        tabsArea.innerHTML =
          '<div class="tabs-stepper-row">' +
            '<div class="seg-tabs" role="tablist" aria-label="侧栏视图">' +
              '<button type="button" role="tab" aria-selected="' + (state.activeTab === "outline") + '" class="seg-tab ' + (state.activeTab === "outline" ? "active" : "") + '" data-action="setTab" data-tab="outline">步骤目录 (' + state.steps.length + ')</button>' +
              '<button type="button" role="tab" aria-selected="' + (state.activeTab === "detail") + '" class="seg-tab ' + (state.activeTab === "detail" ? "active" : "") + '" data-action="setTab" data-tab="detail">当前精讲</button>' +
            '</div>' +
            '<div class="stepper-inline">' +
              '<button type="button" class="step-nav-btn" ' + (state.activeIndex <= 0 ? "disabled" : "") + ' data-action="prev" title="上一步" aria-label="上一步">←</button>' +
              '<span class="pager">' + (state.activeIndex + 1) + '/' + state.steps.length + '</span>' +
              '<button type="button" class="step-nav-btn" ' + (state.activeIndex >= state.steps.length - 1 ? "disabled" : "") + ' data-action="next" title="下一步" aria-label="下一步">→</button>' +
            '</div>' +
          '</div>';
      } else {
        tabsArea.innerHTML = "";
      }
    }

    const toolsEl = document.getElementById("outline-tools");
    if (toolsEl) {
      toolsEl.style.display = state.steps.length > 0 && state.activeTab === "outline" ? "" : "none";
      document.querySelectorAll("[data-filter]").forEach((btn) => {
        btn.classList.toggle("active", btn.getAttribute("data-filter") === filterMode);
      });
    }

    if (scrollBox) {
      scrollBox.innerHTML =
        state.steps.length === 0
          ? renderOutlineHtml(state)
          : state.activeTab === "outline"
            ? renderOutlineHtml(state)
            : renderDetailHtml(state);
      scrollBox.scrollTop = prevScrollTop;
      if (
        state.activeTab === "outline" &&
        (state.activeIndex !== lastActiveIndex || state.sessionId !== lastSessionId || state.activeTab !== lastTab)
      ) {
        document.querySelector(".step-item.active")?.scrollIntoView({ block: "nearest" });
      }
    }

    lastSessionId = state.sessionId;
    lastActiveIndex = state.activeIndex;
    lastTab = state.activeTab;
  }

  document.addEventListener("click", (event) => {
    const phaseBtn = event.target instanceof Element ? event.target.closest("[data-toggle-phase]") : null;
    if (phaseBtn instanceof HTMLButtonElement) {
      const pIdx = Number(phaseBtn.dataset.togglePhase);
      if (Number.isSafeInteger(pIdx) && currentState) {
        const autoCollapse = currentState.steps.length > 24;
        const p = currentState.phases[pIdx];
        const isCurrent = p && currentState.activeIndex >= p.startStep && currentState.activeIndex <= p.endStep;
        const prevOpen = Object.prototype.hasOwnProperty.call(expandedPhases, pIdx)
          ? expandedPhases[pIdx]
          : (!autoCollapse || isCurrent);
        expandedPhases[pIdx] = !prevOpen;
        const scrollBox = document.getElementById("panel-scroll");
        if (scrollBox) {
          const top = scrollBox.scrollTop;
          scrollBox.innerHTML = renderOutlineHtml(currentState);
          scrollBox.scrollTop = top;
        }
      }
      return;
    }

    const filterBtn = event.target instanceof Element ? event.target.closest("[data-filter]") : null;
    if (filterBtn instanceof HTMLButtonElement) {
      const nextFilter = filterBtn.dataset.filter;
      if (nextFilter && currentState) {
        filterMode = nextFilter;
        document.querySelectorAll("[data-filter]").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-filter") === filterMode);
        });
        const scrollBox = document.getElementById("panel-scroll");
        if (scrollBox && currentState.activeTab === "outline") {
          scrollBox.innerHTML = renderOutlineHtml(currentState);
        }
      }
      return;
    }

    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!(target instanceof HTMLButtonElement) || target.disabled) return;
    const type = target.dataset.action;
    if (!type) return;
    const line = target.dataset.line ? Number(target.dataset.line) : undefined;
    const endLine = target.dataset.endLine ? Number(target.dataset.endLine) : undefined;
    const term = target.dataset.term || undefined;
    const file = target.dataset.file || undefined;
    const index = target.dataset.index !== undefined ? Number(target.dataset.index) : undefined;
    const tab = target.dataset.tab === "outline" || target.dataset.tab === "detail" ? target.dataset.tab : undefined;
    vscode.postMessage({ type, line, endLine, term, file, index, tab });
  });

  document.getElementById("step-search")?.addEventListener("input", (event) => {
    searchQuery = event.target && "value" in event.target ? String(event.target.value) : "";
    const scrollBox = document.getElementById("panel-scroll");
    if (scrollBox && currentState && currentState.activeTab === "outline") {
      scrollBox.innerHTML = renderOutlineHtml(currentState);
    }
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg && msg.type === "render" && msg.state) {
      applyRender(msg.state);
    }
  });

  if (currentState) applyRender(currentState);
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}
