export interface InteractiveHtmlTemplateParams {
  docTitle: string;
  defaultTheme: "dark" | "light";
  safeJson: string;
  safeImportCmd: string;
}

const OFFLINE_STYLE = String.raw`
:root {
  --bg: #080d0d; --bg-elev: #0f1717; --bg-card: #131e1e; --bg-inset: #0b1212;
  --border: #203131; --border-strong: #2d4646;
  --text: #e8f3f0; --text-strong: #f6fbfa; --muted: #8aa5a0;
  --accent: #34d399; --accent-soft: rgba(52,211,153,0.14); --accent-border: rgba(52,211,153,0.45);
  --teal: #2dd4bf; --teal-soft: rgba(45,212,191,0.12);
  --warn: #fbbf24; --warn-soft: rgba(251,191,36,0.13);
  --danger: #fb7185; --danger-soft: rgba(251,113,133,0.14);
  --info: #38bdf8; --info-soft: rgba(56,189,248,0.13);
  --purple: #c084fc;
  --diff-add: rgba(52,211,153,0.13); --diff-add-gutter: rgba(52,211,153,0.22);
  --diff-del: rgba(251,113,133,0.13); --diff-del-gutter: rgba(251,113,133,0.22);
  --focus-bg: rgba(52,211,153,0.11);
  --tok-kw: #c084fc; --tok-str: #86efac; --tok-num: #fdba74; --tok-com: #647f7a; --tok-type: #38bdf8; --tok-fn: #67e8f9;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Code", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
html[data-theme="light"] {
  --bg: #f4f7f6; --bg-elev: #ffffff; --bg-card: #ffffff; --bg-inset: #eef3f2;
  --border: #d7e2df; --border-strong: #b9cbc6;
  --text: #132421; --text-strong: #071412; --muted: #526b66;
  --accent: #059669; --accent-soft: rgba(5,150,105,0.11); --accent-border: rgba(5,150,105,0.42);
  --teal: #0d9488; --teal-soft: rgba(13,148,136,0.11);
  --warn: #b45309; --warn-soft: rgba(217,119,6,0.11);
  --danger: #dc2626; --danger-soft: rgba(220,38,38,0.11);
  --info: #0284c7; --info-soft: rgba(2,132,199,0.11);
  --purple: #7e22ce;
  --diff-add: rgba(16,185,129,0.12); --diff-add-gutter: rgba(16,185,129,0.22);
  --diff-del: rgba(239,68,68,0.11); --diff-del-gutter: rgba(239,68,68,0.20);
  --focus-bg: rgba(16,185,129,0.11);
  --tok-kw: #7e22ce; --tok-str: #047857; --tok-num: #c2410c; --tok-com: #6b807b; --tok-type: #0369a1; --tok-fn: #0e7490;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 13.5px; -webkit-font-smoothing: antialiased; }
body { display: flex; flex-direction: column; overflow: hidden; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; }
::-webkit-scrollbar-thumb:hover { background: var(--muted); }

.topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 9px 16px; border-bottom: 1px solid var(--border); background: var(--bg-elev); flex-shrink: 0; }
.brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
.brand-dot { width: 9px; height: 9px; border-radius: 999px; background: var(--accent); box-shadow: 0 0 10px var(--accent); flex-shrink: 0; }
.brand-badge { font-weight: 700; color: var(--accent); letter-spacing: 0.02em; white-space: nowrap; font-size: 14px; }
.brand-title { font-weight: 600; color: var(--text-strong); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 34vw; }
.brand-repo { font-family: var(--mono); font-size: 11.5px; color: var(--muted); padding: 2px 8px; border: 1px solid var(--border); background: var(--bg-inset); border-radius: 999px; white-space: nowrap; }
.controls { display: flex; align-items: center; gap: 6px; flex-shrink: 0; flex-wrap: wrap; }
button { font: inherit; font-size: 12.5px; color: var(--text); background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 5px 10px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: border-color .15s, background .15s, color .15s; }
button:hover { border-color: var(--accent-border); color: var(--text-strong); }
button.primary { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); font-weight: 600; }
button.primary:hover { border-color: var(--accent); }
button.small { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
button:disabled { opacity: 0.42; cursor: not-allowed; }

.workspace { flex: 1; min-height: 0; display: grid; grid-template-columns: 278px minmax(0, 1.18fr) minmax(350px, 0.92fr); }
@media (max-width: 1120px) { .workspace { grid-template-columns: 230px minmax(0, 1fr); } .right-col { display: none; } }
@media (max-width: 720px) { .workspace { grid-template-columns: 1fr; } .sidebar { display: none; } }

.sidebar { border-right: 1px solid var(--border); background: var(--bg-elev); display: flex; flex-direction: column; min-height: 0; }
.sidebar-head { padding: 10px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
.search { width: 100%; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-inset); color: var(--text); font: inherit; font-size: 12.5px; outline: none; }
.search:focus { border-color: var(--accent-border); }
.step-list { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 4px; }
.step-btn { width: 100%; text-align: left; justify-content: flex-start; flex-direction: column; align-items: flex-start; gap: 3px; padding: 8px 10px; border-radius: 9px; border: 1px solid transparent; background: transparent; }
.step-btn:hover { background: var(--bg-card); border-color: var(--border); }
.step-btn.active { background: var(--accent-soft); border-color: var(--accent-border); }
.step-btn-top { display: flex; align-items: center; gap: 6px; width: 100%; font-size: 11.5px; color: var(--muted); }
.step-num { font-family: var(--mono); font-weight: 700; color: var(--accent); }
.step-stage { padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--bg-inset); border: 1px solid var(--border); color: var(--muted); }
.step-stat-mini { margin-left: auto; font-family: var(--mono); font-size: 10.5px; }
.step-stat-mini .add { color: var(--accent); }
.step-stat-mini .del { color: var(--danger); margin-left: 3px; }
.step-title { font-size: 12.5px; font-weight: 500; color: var(--text-strong); line-height: 1.35; }
.step-file { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }

.center-col { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); background: var(--bg); }
.pane-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 14px; border-bottom: 1px solid var(--border); background: var(--bg-elev); font-size: 12px; color: var(--muted); flex-shrink: 0; flex-wrap: wrap; }
.file-pill { font-family: var(--mono); color: var(--text-strong); font-weight: 600; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 52%; }
.pane-tools { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.mode-tabs { display: inline-flex; padding: 2px; border-radius: 8px; background: var(--bg-inset); border: 1px solid var(--border); gap: 2px; }
.mode-tab { border: none; background: transparent; color: var(--muted); padding: 2px 8px; font-size: 11.5px; border-radius: 6px; cursor: pointer; }
.mode-tab:hover { color: var(--text); }
.mode-tab.active { background: var(--bg-card); color: var(--accent); font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,0.2); }

.code-scroll { flex: 1; overflow: auto; padding: 6px 0 18px; font-family: var(--mono); font-size: 12.5px; line-height: 1.62; }
.diff-file-bar { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 14px; font-weight: 600; background: var(--bg-elev); border-bottom: 1px solid var(--border); font-size: 12px; }
.hunk-bar { display: flex; align-items: center; padding: 3px 14px; background: var(--info-soft); color: var(--info); border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); font-size: 11.5px; margin-top: 6px; }
.code-line { display: flex; align-items: flex-start; padding: 0 14px 0 0; white-space: pre; position: relative; min-height: 20px; }
.code-line:hover { background: rgba(148,163,184,0.06); }
.code-line.is-focus { background: var(--focus-bg); box-shadow: inset 3px 0 0 var(--accent); }
.code-line.is-add { background: var(--diff-add); }
.code-line.is-del { background: var(--diff-del); }
.code-line.is-add .ln { background: var(--diff-add-gutter); color: var(--accent); }
.code-line.is-del .ln { background: var(--diff-del-gutter); color: var(--danger); }
.code-line.has-rev-bug { background: var(--danger-soft); box-shadow: inset 3px 0 0 var(--danger); }
.code-line.has-rev-risk { background: var(--warn-soft); box-shadow: inset 3px 0 0 var(--warn); }
.code-line.has-rev-suggestion { background: var(--info-soft); box-shadow: inset 3px 0 0 var(--info); }
.code-line.has-rev-question { background: var(--accent-soft); box-shadow: inset 3px 0 0 var(--accent); }
.code-line.is-flash { animation: ttFlash 1.4s ease-out; }
@keyframes ttFlash { 0% { background: rgba(52,211,153,0.42); } 100% { background: transparent; } }
.ln { width: 56px; flex-shrink: 0; color: var(--muted); text-align: right; padding: 0 10px 0 6px; user-select: none; opacity: 0.78; position: relative; }
.ln.can-rev { cursor: pointer; }
.ln.can-rev:hover { color: var(--accent); opacity: 1; font-weight: 700; }
.ln.can-rev:hover::before { content: "+"; position: absolute; left: 6px; color: var(--accent); font-weight: 700; }
.diff-sign { width: 18px; flex-shrink: 0; text-align: center; user-select: none; opacity: 0.75; }
.code-line.is-add .diff-sign { color: var(--accent); font-weight: 700; }
.code-line.is-del .diff-sign { color: var(--danger); font-weight: 700; }
.code-text { white-space: pre-wrap; word-break: break-word; flex: 1; min-width: 0; padding-left: 4px; }

.split-grid { display: grid; grid-template-columns: 1fr 1fr; width: 100%; }
.split-cell { display: flex; align-items: flex-start; min-width: 0; border-right: 1px solid var(--border); padding-right: 8px; }
.split-cell:last-child { border-right: none; }
.split-cell.is-add { background: var(--diff-add); }
.split-cell.is-del { background: var(--diff-del); }
.split-cell.is-empty { background: var(--bg-inset); opacity: 0.45; }

.tok-kw { color: var(--tok-kw); font-weight: 500; }
.tok-str { color: var(--tok-str); }
.tok-num { color: var(--tok-num); }
.tok-com { color: var(--tok-com); font-style: italic; }
.tok-type { color: var(--tok-type); }
.tok-fn { color: var(--tok-fn); }

.rev-pill { display: inline-flex; align-items: center; gap: 3px; font-size: 10.5px; padding: 1px 6px; margin-left: 8px; border-radius: 999px; border: 1px solid var(--warn); color: var(--warn); background: var(--warn-soft); cursor: pointer; flex-shrink: 0; }
.rev-pill.is-bug { border-color: var(--danger); color: var(--danger); background: var(--danger-soft); }
.rev-pill.is-suggestion { border-color: var(--info); color: var(--info); background: var(--info-soft); }
.rev-pill.is-question { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }

.right-col { display: flex; flex-direction: column; min-height: 0; background: var(--bg); }
.guide-scroll { flex: 1; overflow: auto; padding: 12px 14px 18px; display: flex; flex-direction: column; gap: 10px; }
.card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 11px; padding: 12px 14px; }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 7px; flex-wrap: wrap; }
.card h3 { margin: 0 0 7px; font-size: 12.5px; color: var(--accent); letter-spacing: 0.02em; display: flex; align-items: center; gap: 6px; }
.card-head h3 { margin: 0; }
.card p { margin: 0; line-height: 1.65; color: var(--text); }
.card ul { margin: 0; padding-left: 18px; line-height: 1.68; display: flex; flex-direction: column; gap: 5px; }
.card.hero { border-color: var(--accent-border); background: linear-gradient(180deg, var(--accent-soft), var(--bg-card) 58%); }
.hero-title { font-size: 15px; font-weight: 700; color: var(--text-strong); margin: 4px 0 8px; line-height: 1.4; }
.focus-callout { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: var(--bg-inset); border: 1px solid var(--border); border-left: 3px solid var(--accent); font-size: 12.5px; line-height: 1.6; color: var(--text); }
.card.warn { border-color: rgba(251,191,36,0.42); background: linear-gradient(180deg, var(--warn-soft), var(--bg-card) 60%); }
.card.warn h3 { color: var(--warn); }
.card.socratic { border-color: rgba(45,212,191,0.42); background: linear-gradient(180deg, var(--teal-soft), var(--bg-card) 60%); }
.card.socratic h3 { color: var(--teal); }
.card.socratic details { margin-top: 8px; font-size: 12.5px; color: var(--muted); }
.card.socratic summary { cursor: pointer; color: var(--teal); font-weight: 500; user-select: none; }
.card.discard { border-color: rgba(251,113,133,0.35); }
.card.discard h3 { color: var(--danger); }

.inline-code { font-family: var(--mono); font-size: 11.8px; padding: 1px 5px; border-radius: 5px; background: var(--bg-inset); border: 1px solid var(--border); color: var(--text-strong); }
.line-jump-pill { display: inline-flex; align-items: center; font-family: var(--mono); font-size: 11px; padding: 1px 6px; margin: 0 2px; border-radius: 5px; border: 1px solid var(--accent-border); background: var(--accent-soft); color: var(--accent); cursor: pointer; vertical-align: baseline; }
.line-jump-pill:hover { background: var(--accent); color: #05110e; }

.chip-wrap { display: flex; flex-wrap: wrap; gap: 6px; }
.file-chip { display: inline-flex; align-items: center; gap: 5px; font-family: var(--mono); font-size: 11.5px; padding: 3px 8px; border-radius: 7px; background: var(--bg-inset); border: 1px solid var(--border); color: var(--text); }
.file-chip.clickable { cursor: pointer; border-color: var(--accent-border); }
.file-chip.clickable:hover { background: var(--accent-soft); color: var(--accent); }
.file-chip .chip-step { font-size: 10.5px; color: var(--accent); font-weight: 700; }

.phase-row { display: flex; flex-direction: column; gap: 3px; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-inset); margin-bottom: 6px; cursor: pointer; }
.phase-row:hover { border-color: var(--accent-border); }
.phase-row-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12.5px; }

.graph-box { height: 268px; border-top: 1px solid var(--border); background: var(--bg-elev); display: flex; flex-direction: column; flex-shrink: 0; }
.graph-svg-wrap { flex: 1; overflow: auto; padding: 8px; background: radial-gradient(circle at 1px 1px, var(--border) 1px, transparent 0); background-size: 18px 18px; }
.badge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg-inset); color: var(--muted); font-family: var(--mono); }
.badge.ok { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
.badge.fail { color: var(--danger); border-color: rgba(251,113,133,0.45); background: var(--danger-soft); }
.badge.warn { color: var(--warn); border-color: rgba(251,191,36,0.45); background: var(--warn-soft); }
.badge.info { color: var(--info); border-color: rgba(56,189,248,0.45); background: var(--info-soft); }

.field-row { display: flex; gap: 8px; flex-wrap: wrap; }
.field-row label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); flex: 1; min-width: 100px; }
.field-input, .field-select, .field-textarea { width: 100%; padding: 7px 9px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-inset); color: var(--text); font: inherit; font-size: 13px; }
.field-textarea { min-height: 78px; resize: vertical; }
.rev-item { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-inset); margin-bottom: 8px; display: flex; flex-direction: column; gap: 6px; }
.rev-item.is-resolved { opacity: 0.56; }
.rev-item-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 12px; flex-wrap: wrap; }
.rev-item-actions { display: inline-flex; gap: 5px; }
.rev-item-actions button { padding: 2px 7px; font-size: 11px; border-radius: 6px; }

.footer { display: flex; align-items: center; justify-content: space-between; padding: 6px 16px; border-top: 1px solid var(--border); background: var(--bg-elev); font-size: 11.5px; color: var(--muted); flex-shrink: 0; }
.footer a { color: var(--accent); text-decoration: none; }
.reimport-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.6); backdrop-filter: blur(4px); display: none; align-items: center; justify-content: center; padding: 16px; z-index: 40; }
.reimport-backdrop.open { display: flex; }
.reimport-dialog { width: min(540px, 95vw); background: var(--bg-elev); border: 1px solid var(--border-strong); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }
.reimport-cmd { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-inset); font-family: var(--mono); font-size: 12px; overflow-x: auto; }
.qk-list { max-height: 360px; overflow: auto; display: flex; flex-direction: column; gap: 4px; }
.qk-item { width: 100%; text-align: left; justify-content: space-between; padding: 8px 10px; border-radius: 8px; border: 1px solid transparent; background: var(--bg-inset); }
.qk-item:hover, .qk-item.is-selected { border-color: var(--accent-border); background: var(--accent-soft); }
.qk-item-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.qk-item-title { font-weight: 600; font-size: 12.5px; color: var(--text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qk-item-sub { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

const OFFLINE_SCRIPT = String.raw`
(function () {
  const data = JSON.parse(document.getElementById("tt-data").textContent || "{}");
  const steps = Array.isArray(data.steps) ? data.steps : [];
  if (!Array.isArray(data.reviewAnnotations)) data.reviewAnnotations = [];
  const storageKey = "tt-offline-review-v1:" + (data.sessionId || data.title || "tour");
  const authorKey = "tt-offline-review-author";
  let dirtyCount = 0;

  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      const parsedDraft = JSON.parse(saved);
      if (Array.isArray(parsedDraft) && parsedDraft.length) {
        const byId = new Map(data.reviewAnnotations.map((a) => [a.id || (a.file + ":" + a.startLine + ":" + a.comment), a]));
        for (const item of parsedDraft) {
          const k = item.id || (item.file + ":" + item.startLine + ":" + item.comment);
          if (!byId.has(k)) dirtyCount++;
          byId.set(k, item);
        }
        data.reviewAnnotations = Array.from(byId.values());
      }
    }
  } catch {}

  let active = 0;
  let filter = "";
  let showOverview = false;
  let codeViewMode = "diff"; // "diff" | "split" | "source"
  let graphZoom = 1;
  let timer = null;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const KIND_LABELS = { bug: "缺陷 Bug", risk: "风险 Risk", suggestion: "建议 Suggestion", question: "疑问 Question" };
  const KIND_RANK = { bug: 4, risk: 3, suggestion: 2, question: 1 };
  const ACTION_LABELS = { read: "读取", edit: "修改", write: "写入", grep: "检索", glob: "目录", bash: "命令", deps: "依赖", delegate: "委派", thought: "思考", summary: "总结" };

  // Pre-index first step per file for one-click jumps from blast-radius / dossier / review items
  const fileToStep = new Map();
  steps.forEach((s, i) => {
    if (s.primaryFile && !fileToStep.has(s.primaryFile)) fileToStep.set(s.primaryFile, i);
  });

  // Zero-dependency single-pass XSS-safe syntax highlighter
  const TOKEN_RE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\b(?:import|export|from|default|function|async|await|return|const|let|var|class|interface|type|enum|extends|implements|new|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|typeof|instanceof|readonly|private|public|protected|static|void|def|lambda|pass|yield|with|as|in|not|and|or|fn|pub|struct|impl|trait|match|use|mod|mut|ref|func|package|defer|go|chan|select|true|false|null|undefined|None|True|False|self|this)\b|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]{1,40}\b|\b[a-z_$][A-Za-z0-9_$]*(?=\s*\())/g;
  const KW_SET = new Set(["import","export","from","default","function","async","await","return","const","let","var","class","interface","type","enum","extends","implements","new","if","else","for","while","switch","case","break","continue","try","catch","finally","throw","typeof","instanceof","readonly","private","public","protected","static","void","def","lambda","pass","yield","with","as","in","not","and","or","fn","pub","struct","impl","trait","match","use","mod","mut","ref","func","package","defer","go","chan","select","true","false","null","undefined","None","True","False","self","this"]);

  function highlightLine(raw) {
    const str = String(raw ?? "");
    if (!str) return "";
    if (str.length > 600) return esc(str);
    let out = "";
    let last = 0;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(str)) !== null) {
      if (m.index > last) out += esc(str.slice(last, m.index));
      const tok = m[0];
      let cls = "";
      if (tok.startsWith("//") || tok.startsWith("/*") || tok.startsWith("#")) cls = "tok-com";
      else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("\x60")) cls = "tok-str";
      else if (/^\d/.test(tok)) cls = "tok-num";
      else if (KW_SET.has(tok)) cls = "tok-kw";
      else if (/^[A-Z]/.test(tok)) cls = "tok-type";
      else cls = "tok-fn";
      out += '<span class="' + cls + '">' + esc(tok) + '</span>';
      last = m.index + tok.length;
    }
    if (last < str.length) out += esc(str.slice(last));
    return out;
  }

  // Safe inline Markdown + clickable L123 / L123-L145 jump pills
  function renderRichText(raw) {
    let s = esc(raw || "");
    s = s.replace(/\x60([^\x60]+)\x60/g, '<code class="inline-code">$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\bL(\d{1,6})(?:[–-]L?(\d{1,6}))?\b/g, (full, a, b) => {
      return '<button type="button" class="line-jump-pill" data-jump-line="' + a + '" title="点击定位到第 ' + a + ' 行">' + full + '</button>';
    });
    return s;
  }

  $("tt-repo").textContent = data.repoName || "Repo";
  $("tt-title").textContent = data.title || "ThoughtTour";

  function syncDraftAndBadges() {
    try { localStorage.setItem(storageKey, JSON.stringify(data.reviewAnnotations)); } catch {}
    const total = data.reviewAnnotations.length;
    const openCount = data.reviewAnnotations.filter((a) => !a.resolved).length;
    const llmCount = steps.filter((s) => s.narratorSource === "llm").length;
    $("tt-meta").innerHTML = [
      '<span class="badge">' + steps.length + ' 步</span>',
      llmCount > 0 ? '<span class="badge ok">✦ ' + llmCount + ' 步 LLM 精讲</span>' : '<span class="badge info">⚙ 语义解析</span>',
      data.changesSummary ? '<span class="badge ok">+' + data.changesSummary.totalAdditions + ' / -' + data.changesSummary.totalDeletions + '</span>' : '',
      total ? '<span class="badge' + (openCount ? ' fail' : ' ok') + '">' + openCount + '/' + total + ' 条批注</span>' : ''
    ].join("");
    const saveBtn = $("tt-save-html");
    saveBtn.textContent = dirtyCount > 0 ? ("💾 保存带批注 HTML (" + dirtyCount + ")") : "💾 保存带批注 HTML";
    if (dirtyCount > 0) saveBtn.classList.add("primary");
    else saveBtn.classList.remove("primary");
  }

  function escapeJsonForScript(obj) {
    return JSON.stringify(obj)
      .replace(/</g, "\\u003c")
      .replace(/>/g, "\\u003e")
      .replace(/&/g, "\\u0026")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  }

  function saveAnnotatedHtml() {
    const dataEl = $("tt-data");
    dataEl.textContent = escapeJsonForScript(data);
    $("tt-reimport-modal").classList.remove("open");
    $("tt-rev-modal").classList.remove("open");
    const docHtml = "<!DOCTYPE html>\n" + document.documentElement.outerHTML;
    const blob = new Blob([docHtml], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const baseName = (data.title || "thought-tour").replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-").slice(0, 48) || "thought-tour";
    a.href = url;
    a.download = baseName + "-reviewed.html";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 150);
    dirtyCount = 0;
    syncDraftAndBadges();
  }

  function buildOfflineFixPrompt() {
    const open = data.reviewAnnotations.filter((a) => !a.resolved);
    if (!open.length) return "";
    const lines = ["请根据以下 " + open.length + " 条离线审阅批注逐项定位并修复（来源：" + (data.title || "ThoughtTour") + "）：", ""];
    open.forEach((a, i) => {
      const range = a.endLine > a.startLine ? ("L" + a.startLine + "-" + a.endLine) : ("L" + a.startLine);
      lines.push((i + 1) + ". **[" + (KIND_LABELS[a.kind] || a.kind) + "]** \x60" + a.file + ":" + range + "\x60" + (a.author ? "（@" + a.author.replace(/^@/, "") + "）" : ""));
      lines.push("   - 审查意见：" + a.comment);
    });
    return lines.join("\n");
  }

  function buildOfflinePrMarkdown() {
    const open = data.reviewAnnotations.filter((a) => !a.resolved);
    if (!open.length) return "";
    const order = ["bug", "risk", "suggestion", "question"];
    const emoji = { bug: "🔴", risk: "🟠", suggestion: "💡", question: "❓" };
    const lines = ["## ThoughtTour Code Review 摘要 · " + (data.title || "Walkthrough"), "", "共汇总 **" + open.length + "** 条待处理审查意见：", ""];
    order.forEach((kind) => {
      const items = open.filter((a) => a.kind === kind);
      if (!items.length) return;
      lines.push("### " + (emoji[kind] || "•") + " " + (KIND_LABELS[kind] || kind) + " (" + items.length + ")");
      items.forEach((a) => {
        const range = a.endLine > a.startLine ? ("L" + a.startLine + "-L" + a.endLine) : ("L" + a.startLine);
        const by = a.author ? (" · _@" + a.author.replace(/^@/, "") + "_") : "";
        lines.push("- **\x60" + a.file + ":" + range + "\x60**" + by + ": " + a.comment);
      });
      lines.push("");
    });
    return lines.join("\n").trim();
  }

  function openReviewModal(file, lineNum, snippet) {
    if (!file) return;
    $("tt-rev-file").value = file;
    $("tt-rev-start").value = String(Math.max(1, Number(lineNum) || 1));
    $("tt-rev-end").value = String(Math.max(1, Number(lineNum) || 1));
    $("tt-rev-comment").value = "";
    try { $("tt-rev-author").value = localStorage.getItem(authorKey) || ""; } catch {}
    $("tt-rev-modal").dataset.snippet = snippet || "";
    $("tt-rev-modal").classList.add("open");
    $("tt-rev-comment").focus();
  }

  function jumpToCodeLine(lineNum) {
    const step = steps[active];
    if (!step) return;
    const target = Number(lineNum);
    if (!target || target < 1) return;
    let el = $("tt-code").querySelector('[data-line-num="' + target + '"]');
    if (!el && codeViewMode !== "source" && step.codeWindow && step.codeWindow.lines && step.codeWindow.lines.length) {
      codeViewMode = "source";
      renderCode(step, false);
      el = $("tt-code").querySelector('[data-line-num="' + target + '"]');
    }
    if (!el) {
      // Find nearest rendered line
      const all = Array.from($("tt-code").querySelectorAll("[data-line-num]"));
      let best = null;
      let bestDist = Infinity;
      for (const node of all) {
        const d = Math.abs(Number(node.getAttribute("data-line-num")) - target);
        if (d < bestDist) { bestDist = d; best = node; }
      }
      el = best;
    }
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.remove("is-flash");
      void el.offsetWidth;
      el.classList.add("is-flash");
    }
  }

  function renderSidebar() {
    const q = filter.trim().toLowerCase();
    const list = $("tt-step-list");
    list.innerHTML = "";
    steps.forEach((step, idx) => {
      const hay = [step.title, step.primaryFile, step.why, step.whatFound, step.transitionLabel].filter(Boolean).join(" ").toLowerCase();
      if (q && !hay.includes(q)) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "step-btn" + (idx === active && !showOverview ? " active" : "");
      const diffStat = step.diff
        ? '<span class="step-stat-mini"><span class="add">+' + step.diff.additions + '</span><span class="del">-' + step.diff.deletions + '</span></span>'
        : '';
      btn.innerHTML =
        '<div class="step-btn-top"><span class="step-num">#' + (idx + 1) + '</span>' +
        '<span class="step-stage">' + esc(step.transitionLabel || ACTION_LABELS[step.actionKind] || step.actionKind) + '</span>' +
        diffStat + '</div>' +
        '<div class="step-title">' + esc(step.title) + '</div>' +
        (step.primaryFile ? '<div class="step-file">' + esc(step.primaryFile) + '</div>' : '');
      btn.onclick = () => { showOverview = false; select(idx); };
      list.appendChild(btn);
    });
  }

  function getLineReviews(file, ln) {
    if (!file || !ln) return [];
    return data.reviewAnnotations.filter((a) => !a.resolved && a.file === file && ln >= a.startLine && ln <= Math.max(a.startLine, a.endLine || a.startLine));
  }

  function lineReviewHtml(file, ln) {
    const revs = getLineReviews(file, ln);
    if (!revs.length) return { cls: "", pill: "" };
    revs.sort((a, b) => (KIND_RANK[b.kind] || 0) - (KIND_RANK[a.kind] || 0));
    const top = revs[0];
    const tip = revs.map((r) => "[" + (KIND_LABELS[r.kind] || r.kind) + "] " + r.comment).join(" | ");
    return {
      cls: " has-rev-" + (top.kind || "risk"),
      pill: '<span class="rev-pill is-' + esc(top.kind || "risk") + '" data-open-rev="1" title="' + esc(tip) + '">⚑ ' + revs.length + '</span>'
    };
  }

  function renderViewModeTabs(step) {
    const wrap = $("tt-view-tabs");
    const hasDiff = Boolean(step.diff && step.diff.files && step.diff.files.length);
    const hasSrc = Boolean(step.codeWindow && step.codeWindow.lines && step.codeWindow.lines.length);
    if (!hasDiff) {
      wrap.style.display = "none";
      return;
    }
    wrap.style.display = "inline-flex";
    const tabs = [
      { id: "diff", label: "行内 Diff" },
      { id: "split", label: "分栏 Diff" }
    ];
    if (hasSrc) tabs.push({ id: "source", label: "源码上下文" });
    if (!tabs.some((t) => t.id === codeViewMode)) codeViewMode = "diff";
    wrap.innerHTML = tabs.map((t) =>
      '<button type="button" class="mode-tab' + (codeViewMode === t.id ? ' active' : '') + '" data-code-mode="' + t.id + '">' + t.label + '</button>'
    ).join("");
    wrap.querySelectorAll("[data-code-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        codeViewMode = btn.getAttribute("data-code-mode") || "diff";
        renderCode(step, false);
      });
    });
  }

  function renderSplitHunk(filePath, hunk) {
    const rows = [];
    const lines = hunk.lines || [];
    let i = 0;
    while (i < lines.length) {
      const cur = lines[i];
      if (cur.kind === "context") {
        const ln = cur.newLine ?? cur.oldLine ?? "";
        const rv = ln ? lineReviewHtml(filePath, Number(ln)) : { cls: "", pill: "" };
        rows.push(
          '<div class="split-grid" ' + (cur.newLine ? 'data-line-num="' + cur.newLine + '"' : '') + '>' +
          '<div class="split-cell"><span class="ln">' + (cur.oldLine ?? "") + '</span><span class="code-text">' + highlightLine(cur.text) + '</span></div>' +
          '<div class="split-cell' + rv.cls + '"><span class="ln' + (ln ? ' can-rev' : '') + '" data-rev-file="' + esc(filePath) + '" data-rev-line="' + ln + '" data-rev-code="' + esc(cur.text) + '" title="点击添加离线批注">' + (cur.newLine ?? "") + '</span><span class="code-text">' + highlightLine(cur.text) + '</span>' + rv.pill + '</div>' +
          '</div>'
        );
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].kind === "del") { dels.push(lines[i]); i++; }
      while (i < lines.length && lines[i].kind === "add") { adds.push(lines[i]); i++; }
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k++) {
        const d = dels[k];
        const a = adds[k];
        const rv = a && a.newLine ? lineReviewHtml(filePath, Number(a.newLine)) : { cls: "", pill: "" };
        rows.push(
          '<div class="split-grid" ' + (a && a.newLine ? 'data-line-num="' + a.newLine + '"' : '') + '>' +
          (d
            ? '<div class="split-cell is-del"><span class="ln">' + (d.oldLine ?? "") + '</span><span class="diff-sign">-</span><span class="code-text">' + highlightLine(d.text) + '</span></div>'
            : '<div class="split-cell is-empty"><span class="ln"></span><span class="code-text"></span></div>') +
          (a
            ? '<div class="split-cell is-add' + rv.cls + '"><span class="ln' + (a.newLine ? ' can-rev' : '') + '" data-rev-file="' + esc(filePath) + '" data-rev-line="' + (a.newLine ?? "") + '" data-rev-code="' + esc(a.text) + '" title="点击添加离线批注">' + (a.newLine ?? "") + '</span><span class="diff-sign">+</span><span class="code-text">' + highlightLine(a.text) + '</span>' + rv.pill + '</div>'
            : '<div class="split-cell is-empty"><span class="ln"></span><span class="code-text"></span></div>') +
          '</div>'
        );
      }
    }
    return rows.join("");
  }

  function renderCode(step, autoScroll) {
    const codeEl = $("tt-code");
    const stepFile = step.primaryFile || (step.diff && step.diff.files && step.diff.files[0] && step.diff.files[0].filePath) || "";
    $("tt-file-label").textContent = stepFile || step.toolSummary || "步骤输出";
    $("tt-add-rev-btn").style.display = stepFile ? "inline-flex" : "none";
    const range = step.focusRange ? ("L" + step.focusRange.startLine + (step.focusRange.endLine > step.focusRange.startLine ? "–" + step.focusRange.endLine : "") + (step.focusRange.symbolName ? " · " + step.focusRange.symbolName : "")) : "";
    $("tt-file-range").textContent = range;

    renderViewModeTabs(step);
    const hasDiff = Boolean(step.diff && step.diff.files && step.diff.files.length);
    const hasSrc = Boolean(step.codeWindow && step.codeWindow.lines && step.codeWindow.lines.length);

    if (hasDiff && codeViewMode !== "source") {
      const parts = [];
      for (const f of step.diff.files) {
        parts.push('<div class="diff-file-bar"><span>' + esc(f.filePath) + '</span><span><span class="badge ok">+' + f.additions + '</span> <span class="badge fail">-' + f.deletions + '</span></span></div>');
        for (const h of f.hunks) {
          if (h.header) parts.push('<div class="hunk-bar">' + esc(h.header) + '</div>');
          if (codeViewMode === "split") {
            parts.push(renderSplitHunk(f.filePath, h));
          } else {
            for (const l of h.lines) {
              const cls = l.kind === "add" ? " is-add" : l.kind === "del" ? " is-del" : "";
              const sign = l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ";
              const ln = l.newLine ?? l.oldLine ?? "";
              const rv = ln ? lineReviewHtml(f.filePath, Number(ln)) : { cls: "", pill: "" };
              parts.push(
                '<div class="code-line' + cls + rv.cls + '"' + (l.newLine ? ' data-line-num="' + l.newLine + '"' : '') + '>' +
                '<span class="ln' + (ln ? ' can-rev' : '') + '" data-rev-file="' + esc(f.filePath) + '" data-rev-line="' + ln + '" data-rev-code="' + esc(l.text) + '" title="点击添加离线批注">' + ln + '</span>' +
                '<span class="diff-sign">' + sign + '</span>' +
                '<span class="code-text">' + highlightLine(l.text) + '</span>' + rv.pill + '</div>'
              );
            }
          }
        }
      }
      codeEl.innerHTML = parts.join("");
      bindCodeClicks(codeEl);
      if (autoScroll !== false) {
        const firstFocus = codeEl.querySelector(".is-add, .is-del");
        if (firstFocus) firstFocus.scrollIntoView({ block: "nearest" });
      }
      return;
    }

    if (hasSrc) {
      const { startLine, focusStart, focusEnd, lines } = step.codeWindow;
      codeEl.innerHTML = lines.map((line, i) => {
        const ln = startLine + i;
        const isFocus = focusStart && ln >= focusStart && ln <= (focusEnd || focusStart);
        const rv = lineReviewHtml(stepFile, ln);
        return '<div class="code-line' + (isFocus ? ' is-focus' : '') + rv.cls + '" data-line-num="' + ln + '"><span class="ln' + (stepFile ? ' can-rev' : '') + '" data-rev-file="' + esc(stepFile) + '" data-rev-line="' + ln + '" data-rev-code="' + esc(line) + '" title="点击添加离线批注">' + ln + '</span><span class="code-text">' + highlightLine(line) + '</span>' + rv.pill + '</div>';
      }).join("");
      bindCodeClicks(codeEl);
      if (autoScroll !== false) {
        const firstFocus = codeEl.querySelector(".is-focus");
        if (firstFocus) firstFocus.scrollIntoView({ block: "center" });
      }
      return;
    }

    codeEl.innerHTML = '<div style="padding:18px;color:var(--muted);">本步无源码或差异片段。</div>';
  }

  function bindCodeClicks(codeEl) {
    codeEl.querySelectorAll(".ln.can-rev").forEach((el) => {
      el.addEventListener("click", () => {
        openReviewModal(el.getAttribute("data-rev-file"), el.getAttribute("data-rev-line"), el.getAttribute("data-rev-code"));
      });
    });
    codeEl.querySelectorAll("[data-open-rev]").forEach((el) => {
      el.addEventListener("click", () => {
        showOverview = true;
        if (steps[active]) renderGuide(steps[active]);
        renderSidebar();
      });
    });
  }

  function bindGuideInteractions(guide) {
    guide.querySelectorAll("[data-jump-line]").forEach((btn) => {
      btn.addEventListener("click", () => {
        jumpToCodeLine(Number(btn.getAttribute("data-jump-line") || 1));
      });
    });
    guide.querySelectorAll("[data-jump-step]").forEach((el) => {
      el.addEventListener("click", () => {
        const idx = Number(el.getAttribute("data-jump-step"));
        if (Number.isFinite(idx) && idx >= 0 && idx < steps.length) {
          showOverview = false;
          select(idx);
        }
      });
    });
    guide.querySelectorAll("[data-rev-jump]").forEach((el) => {
      el.addEventListener("click", () => {
        const file = el.getAttribute("data-rev-jump");
        const ln = Number(el.getAttribute("data-rev-jump-line") || 1);
        const targetIdx = file && fileToStep.has(file) ? fileToStep.get(file) : active;
        showOverview = false;
        select(targetIdx);
        setTimeout(() => jumpToCodeLine(ln), 40);
      });
    });
  }

  function renderGuide(step) {
    $("tt-step-heading").textContent = showOverview ? "任务总览 & Review 批注" : ("第 " + (active + 1) + " / " + steps.length + " 步 · " + (step.transitionLabel || ACTION_LABELS[step.actionKind] || step.actionKind));
    $("tt-step-badge").innerHTML = step.verification
      ? '<span class="badge ' + (step.verification.status === "passed" ? "ok" : step.verification.status === "failed" ? "fail" : "") + '">' + esc(step.verification.summary) + '</span>'
      : (step.narratorSource === "llm" ? '<span class="badge ok">✦ LLM 精讲</span>' : '<span class="badge info">⚙ 语义解析</span>');

    const guide = $("tt-guide");
    if (showOverview) {
      const blocks = [];
      const reviews = data.reviewAnnotations || [];
      const openCount = reviews.filter((a) => !a.resolved).length;
      blocks.push(
        '<div class="card warn"><div class="card-head">' +
        '<h3>Review 批注清单（待处理 ' + openCount + ' / 共 ' + reviews.length + '）</h3>' +
        '<div style="display:flex;gap:5px;flex-wrap:wrap;">' +
        (openCount ? '<button type="button" id="tt-copy-fix" class="small">复制 Fix Prompt</button>' : '') +
        (openCount ? '<button type="button" id="tt-copy-pr" class="small">复制 PR 评论</button>' : '') +
        '<button type="button" id="tt-save-inline" class="primary small">💾 保存带批注 HTML</button>' +
        '</div></div>' +
        (reviews.length
          ? reviews.map((a, idx) =>
              '<div class="rev-item' + (a.resolved ? ' is-resolved' : '') + '">' +
              '<div class="rev-item-head"><span><button type="button" class="line-jump-pill" data-rev-jump="' + esc(a.file) + '" data-rev-jump-line="' + a.startLine + '">' + esc(a.file) + ':L' + a.startLine + (a.endLine > a.startLine ? '–' + a.endLine : '') + '</button> <span class="badge ' + (a.kind === "bug" ? "fail" : a.kind === "risk" ? "warn" : "info") + '">' + esc(KIND_LABELS[a.kind] || a.kind) + '</span>' + (a.author ? ' <span class="badge">@' + esc(a.author.replace(/^@/, "")) + '</span>' : '') + '</span>' +
              '<span class="rev-item-actions"><button type="button" data-rev-toggle="' + idx + '">' + (a.resolved ? '标为未解决' : '✓ 解决') + '</button><button type="button" data-rev-del="' + idx + '">删除</button></span></div>' +
              '<p style="margin:0;">' + renderRichText(a.comment) + '</p></div>'
            ).join("")
          : '<p style="color:var(--muted);">点击左侧代码行号或右上角「+ 批注」即可添加离线批注，保存后发回作者即可直接拖入 ThoughtTour 自动合并并派发修复。</p>') +
        '</div>'
      );
      if (data.task) blocks.push('<div class="card"><h3>原始任务</h3><p>' + renderRichText(data.task) + '</p></div>');
      if (data.dossier) {
        if (data.dossier.summary) blocks.push('<div class="card"><h3>全局摘要</h3><p>' + renderRichText(data.dossier.summary) + '</p></div>');
        if (data.dossier.phases && data.dossier.phases.length) {
          blocks.push('<div class="card"><h3>阶段拆解（点击跳步）</h3>' + data.dossier.phases.map((p) =>
            '<div class="phase-row" data-jump-step="' + p.startStep + '"><div class="phase-row-head"><strong>' + esc(p.title) + '</strong><span class="badge">#' + (p.startStep + 1) + '–#' + (p.endStep + 1) + '</span></div><p style="font-size:12.5px;color:var(--muted);">' + renderRichText(p.summary) + '</p></div>'
          ).join("") + '</div>');
        }
        if (data.dossier.subGoals && data.dossier.subGoals.length) {
          blocks.push('<div class="card"><h3>子目标与核验状态</h3><ul>' + data.dossier.subGoals.map((sg) =>
            '<li><span class="badge ' + (sg.status === "verified" ? "ok" : "warn") + '">' + esc(sg.status) + '</span> <strong>' + esc(sg.title) + '</strong>' + (sg.summary ? '：' + renderRichText(sg.summary) : '') + '</li>'
          ).join("") + '</ul></div>');
        }
        if (data.dossier.keyFiles && data.dossier.keyFiles.length) {
          blocks.push('<div class="card"><h3>核心关键文件</h3><div class="chip-wrap">' + data.dossier.keyFiles.map((kf) => {
            const idx = fileToStep.get(kf.file);
            return idx !== undefined
              ? '<button type="button" class="file-chip clickable" data-jump-step="' + idx + '" title="' + esc(kf.role) + '"><span class="chip-step">#' + (idx + 1) + '</span>' + esc(kf.file) + '</button>'
              : '<span class="file-chip" title="' + esc(kf.role) + '">' + esc(kf.file) + '</span>';
          }).join("") + '</div></div>');
        }
        if (data.dossier.pivots && data.dossier.pivots.length) {
          blocks.push('<div class="card"><h3>关键思路转折</h3><ul>' + data.dossier.pivots.map((p) => '<li>' + renderRichText(p) + '</li>').join("") + '</ul></div>');
        }
      }
      guide.innerHTML = blocks.join("");
      bindGuideInteractions(guide);
      const copyBtn = $("tt-copy-fix");
      if (copyBtn) {
        copyBtn.onclick = () => {
          const text = buildOfflineFixPrompt();
          if (text && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => { copyBtn.textContent = "已复制"; setTimeout(() => { copyBtn.textContent = "复制 Fix Prompt"; }, 1600); }).catch(() => {});
          }
        };
      }
      const copyPrBtn = $("tt-copy-pr");
      if (copyPrBtn) {
        copyPrBtn.onclick = () => {
          const text = buildOfflinePrMarkdown();
          if (text && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => { copyPrBtn.textContent = "已复制"; setTimeout(() => { copyPrBtn.textContent = "复制 PR 评论"; }, 1600); }).catch(() => {});
          }
        };
      }
      const saveInline = $("tt-save-inline");
      if (saveInline) saveInline.onclick = saveAnnotatedHtml;
      guide.querySelectorAll("[data-rev-toggle]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = Number(btn.getAttribute("data-rev-toggle"));
          if (data.reviewAnnotations[i]) {
            data.reviewAnnotations[i].resolved = !data.reviewAnnotations[i].resolved;
            dirtyCount++;
            syncDraftAndBadges();
            renderCode(steps[active], false);
            renderGuide(steps[active]);
          }
        });
      });
      guide.querySelectorAll("[data-rev-del]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const i = Number(btn.getAttribute("data-rev-del"));
          if (data.reviewAnnotations[i]) {
            data.reviewAnnotations.splice(i, 1);
            dirtyCount++;
            syncDraftAndBadges();
            renderCode(steps[active], false);
            renderGuide(steps[active]);
          }
        });
      });
      return;
    }

    const cards = [];
    cards.push(
      '<div class="card hero">' +
      '<div class="card-head"><span class="badge ok">步骤 #' + (active + 1) + ' · ' + esc(step.transitionLabel || ACTION_LABELS[step.actionKind] || step.actionKind) + '</span>' +
      (step.diff ? '<span><span class="badge ok">+' + step.diff.additions + '</span> <span class="badge fail">-' + step.diff.deletions + '</span></span>' : '') + '</div>' +
      '<div class="hero-title">' + esc(step.title) + '</div>' +
      (step.why ? '<p>' + renderRichText(step.why) + '</p>' : '') +
      (step.focusHint ? '<div class="focus-callout">💡 ' + renderRichText(step.focusHint) + '</div>' : '') +
      '</div>'
    );
    if (step.whatFound) cards.push('<div class="card"><h3>关键发现</h3><p>' + renderRichText(step.whatFound) + '</p></div>');
    if (step.codeExplanation && step.codeExplanation.length) {
      cards.push('<div class="card"><h3>代码逐段释义（点击行号可定位）</h3><ul>' + step.codeExplanation.map((x) => '<li>' + renderRichText(x) + '</li>').join("") + '</ul></div>');
    }
    if (step.blastRadiusFiles && step.blastRadiusFiles.length) {
      cards.push(
        '<div class="card"><h3>受影响文件 / 爆炸半径（' + step.blastRadiusFiles.length + '）</h3><div class="chip-wrap">' +
        step.blastRadiusFiles.map((f) => {
          const idx = fileToStep.get(f);
          return idx !== undefined
            ? '<button type="button" class="file-chip clickable" data-jump-step="' + idx + '"><span class="chip-step">#' + (idx + 1) + '</span>' + esc(f) + '</button>'
            : '<span class="file-chip">' + esc(f) + '</span>';
        }).join("") +
        '</div></div>'
      );
    }
    if (step.pitfalls && step.pitfalls.length) {
      cards.push('<div class="card warn"><h3>⚠ 易踩坑 / 审查注意点</h3><ul>' + step.pitfalls.map((x) => '<li>' + renderRichText(x) + '</li>').join("") + '</ul></div>');
    }
    if (step.discardedHypothesis) {
      cards.push('<div class="card discard"><h3>已排除的假设</h3><p>' + renderRichText(step.discardedHypothesis) + '</p></div>');
    }
    if (step.nextStepUsage) {
      const nextBtn = active < steps.length - 1
        ? '<div style="margin-top:8px;"><button type="button" class="primary small" data-jump-step="' + (active + 1) + '">前往第 ' + (active + 2) + ' 步 →</button></div>'
        : '';
      cards.push('<div class="card"><h3>承接下一步</h3><p>' + renderRichText(step.nextStepUsage) + '</p>' + nextBtn + '</div>');
    }
    if (step.socraticQuestion) {
      cards.push(
        '<div class="card socratic"><h3>🧭 审查自测思考</h3><p>' + renderRichText(step.socraticQuestion) + '</p>' +
        (step.socraticHint ? '<details><summary>展开参考线索</summary><p style="margin-top:6px;">' + renderRichText(step.socraticHint) + '</p></details>' : '') +
        '</div>'
      );
    }
    if (step.architectureNote) cards.push('<div class="card"><h3>架构定位</h3><p>' + renderRichText(step.architectureNote) + '</p></div>');
    if (step.pinnedNotes && step.pinnedNotes.length) {
      cards.push('<div class="card"><h3>📌 钉选笔记</h3><ul>' + step.pinnedNotes.map((n) => '<li>' + (n.question ? '<strong>' + esc(n.question) + '</strong>：' : '') + renderRichText(n.content) + '</li>').join("") + '</ul></div>');
    }
    guide.innerHTML = cards.join("");
    bindGuideInteractions(guide);
  }

  function renderGraph() {
    const g = data.graph;
    if (!g || !g.nodes || !g.nodes.length) return;
    $("tt-graph-box").style.display = "flex";
    const visibleNodes = g.nodes.filter((n) => n.firstStep <= active);
    const byFile = new Map(visibleNodes.map((n) => [n.file, n]));
    const curStep = steps[active];
    const activeFile = curStep?.primaryFile;
    const blastSet = new Set(curStep?.blastRadiusFiles || []);
    $("tt-graph-stat").textContent = visibleNodes.length + " / " + g.nodes.length + " 节点";

    const domainSvg = (g.domains || []).map((dom) => {
      const hasVisible = visibleNodes.some((n) => n.x >= dom.x && n.x <= dom.x + dom.width && n.y >= dom.y && n.y <= dom.y + dom.height);
      if (!hasVisible) return "";
      return '<g>' +
        '<rect x="' + dom.x + '" y="' + dom.y + '" width="' + dom.width + '" height="' + dom.height + '" rx="12" fill="' + (dom.color || '#34d399') + '" fill-opacity="0.06" stroke="' + (dom.color || '#34d399') + '" stroke-opacity="0.28" stroke-width="1" />' +
        '<text x="' + (dom.x + 12) + '" y="' + (dom.y + 18) + '" fill="' + (dom.color || '#34d399') + '" font-size="11" font-weight="600" font-family="var(--mono)">' + esc(dom.name) + '</text>' +
        '</g>';
    }).join("");

    const edgeSvg = g.edges.filter((e) => byFile.has(e.source) && byFile.has(e.target) && (e.stepIndex === undefined || e.stepIndex <= active)).map((e) => {
      const a = byFile.get(e.source);
      const b = byFile.get(e.target);
      const isTrail = e.kind === "trail";
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const cx1 = a.x + dx * 0.45;
      const cy1 = a.y + (Math.abs(dy) < 10 ? -24 : dy * 0.1);
      const cx2 = b.x - dx * 0.45;
      const cy2 = b.y - (Math.abs(dy) < 10 ? 24 : dy * 0.1);
      const d = 'M ' + a.x + ' ' + a.y + ' C ' + cx1 + ' ' + cy1 + ', ' + cx2 + ' ' + cy2 + ', ' + b.x + ' ' + b.y;
      return '<path d="' + d + '" fill="none" stroke="' + (isTrail ? 'var(--accent)' : 'var(--muted)') + '" stroke-width="' + (isTrail ? 2 : 1.15) + '" stroke-opacity="' + (isTrail ? 0.8 : 0.42) + '"' + (isTrail ? '' : ' stroke-dasharray="4 3"') + ' marker-end="url(#' + (isTrail ? 'tt-arr-trail' : 'tt-arr-dep') + ')" />';
    }).join("");

    const nodeSvg = visibleNodes.map((n) => {
      const isCur = n.file === activeFile;
      const isBlast = !isCur && blastSet.has(n.file);
      const w = n.width || 190;
      const h = n.height || 40;
      const rx = n.x - w / 2;
      const ry = n.y - h / 2;
      const stepTarget = n.steps[0] ?? n.firstStep;
      const stroke = isCur ? 'var(--accent)' : isBlast ? 'var(--warn)' : (n.color || 'var(--border)');
      const stat = (n.additions || n.deletions) ? ('+' + (n.additions || 0) + '/-' + (n.deletions || 0)) : ('#' + (stepTarget + 1));
      return '<g data-step="' + stepTarget + '" style="cursor:pointer;">' +
        '<rect x="' + rx + '" y="' + ry + '" width="' + w + '" height="' + h + '" rx="9" fill="var(--bg-card)" stroke="' + stroke + '" stroke-width="' + (isCur ? 2.4 : isBlast ? 1.8 : 1.1) + '" />' +
        '<rect x="' + (rx + 1) + '" y="' + (ry + 4) + '" width="4" height="' + (h - 8) + '" rx="2" fill="' + (n.color || 'var(--accent)') + '" />' +
        '<text x="' + (rx + 14) + '" y="' + (ry + 17) + '" fill="var(--text-strong)" font-size="11.5" font-weight="600" font-family="var(--mono)">' + esc(n.label.slice(0, 20)) + '</text>' +
        '<text x="' + (rx + 14) + '" y="' + (ry + 32) + '" fill="' + (isCur ? 'var(--accent)' : isBlast ? 'var(--warn)' : 'var(--muted)') + '" font-size="10" font-family="var(--mono)">' + esc(isBlast ? ('受影响 · ' + stat) : stat) + '</text>' +
        '</g>';
    }).join("");

    const svgW = Math.round(g.width * graphZoom);
    const svgH = Math.round(g.height * graphZoom);
    const defs =
      '<defs>' +
      '<marker id="tt-arr-trail" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--accent)" /></marker>' +
      '<marker id="tt-arr-dep" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="var(--muted)" fill-opacity="0.7" /></marker>' +
      '</defs>';

    $("tt-graph").innerHTML = '<svg width="' + svgW + '" height="' + svgH + '" viewBox="0 0 ' + g.width + ' ' + g.height + '">' + defs + domainSvg + edgeSvg + nodeSvg + '</svg>';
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
    renderCode(steps[active], true);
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
  $("tt-save-html").onclick = saveAnnotatedHtml;
  $("tt-zoom-in").onclick = () => { graphZoom = Math.min(1.8, +(graphZoom + 0.15).toFixed(2)); renderGraph(); };
  $("tt-zoom-out").onclick = () => { graphZoom = Math.max(0.55, +(graphZoom - 0.15).toFixed(2)); renderGraph(); };
  $("tt-zoom-fit").onclick = () => { graphZoom = 1; renderGraph(); };
  $("tt-add-rev-btn").onclick = () => {
    const step = steps[active];
    if (!step) return;
    const f = step.primaryFile || (step.diff && step.diff.files && step.diff.files[0] && step.diff.files[0].filePath) || "";
    openReviewModal(f, step.focusRange?.startLine || step.codeWindow?.startLine || 1, "");
  };
  const revModal = $("tt-rev-modal");
  $("tt-rev-close").onclick = () => { revModal.classList.remove("open"); };
  $("tt-rev-cancel").onclick = () => { revModal.classList.remove("open"); };
  revModal.onclick = (e) => { if (e.target === revModal) revModal.classList.remove("open"); };
  $("tt-rev-submit").onclick = () => {
    const file = ($("tt-rev-file").value || "").trim();
    const startLine = Math.max(1, parseInt($("tt-rev-start").value, 10) || 1);
    const endLine = Math.max(startLine, parseInt($("tt-rev-end").value, 10) || startLine);
    const kind = $("tt-rev-kind").value || "risk";
    const author = ($("tt-rev-author").value || "").trim().slice(0, 64);
    const comment = ($("tt-rev-comment").value || "").trim();
    if (!file || !comment) return;
    try { if (author) localStorage.setItem(authorKey, author); } catch {}
    data.reviewAnnotations.push({
      id: "offline-rev-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7),
      file,
      startLine,
      endLine,
      kind,
      comment,
      ...(author ? { author } : {}),
      ...(revModal.dataset.snippet ? { codeSnippet: revModal.dataset.snippet } : {}),
      stepIndex: active,
      resolved: false,
      createdAt: new Date().toISOString()
    });
    dirtyCount++;
    revModal.classList.remove("open");
    syncDraftAndBadges();
    if (steps[active]) {
      renderCode(steps[active], false);
      renderGuide(steps[active]);
    }
  };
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
    }, 2800);
  };
  $("tt-search").oninput = (e) => { filter = e.target.value || ""; renderSidebar(); };

  // Global Cmd+K / Ctrl+K Quick Jump Palette across steps, files, phases, and review annotations
  const qkModal = $("tt-qk-modal");
  const qkInput = $("tt-qk-input");
  const qkList = $("tt-qk-list");
  let qkItems = [];
  let qkSel = 0;

  function buildQuickJumpCatalog() {
    const out = [];
    steps.forEach((s, idx) => {
      out.push({
        kind: "步骤 #" + (idx + 1),
        title: s.title,
        sub: s.primaryFile || s.toolSummary || "",
        hay: [s.title, s.primaryFile, s.why, s.whatFound, s.transitionLabel].filter(Boolean).join(" ").toLowerCase(),
        run: () => { showOverview = false; select(idx); }
      });
    });
    if (data.dossier && Array.isArray(data.dossier.phases)) {
      data.dossier.phases.forEach((p) => {
        out.push({
          kind: "阶段",
          title: p.title,
          sub: "#" + (p.startStep + 1) + "–#" + (p.endStep + 1) + " · " + (p.summary || ""),
          hay: [p.title, p.summary].filter(Boolean).join(" ").toLowerCase(),
          run: () => { showOverview = false; select(p.startStep || 0); }
        });
      });
    }
    (data.reviewAnnotations || []).forEach((a) => {
      out.push({
        kind: a.resolved ? "已解决批注" : (KIND_LABELS[a.kind] || "批注"),
        title: a.comment,
        sub: a.file + ":L" + a.startLine + (a.author ? " · @" + a.author.replace(/^@/, "") : ""),
        hay: [a.file, a.comment, a.author, a.kind].filter(Boolean).join(" ").toLowerCase(),
        run: () => {
          const idx = fileToStep.has(a.file) ? fileToStep.get(a.file) : active;
          showOverview = false;
          select(idx);
          setTimeout(() => jumpToCodeLine(a.startLine), 40);
        }
      });
    });
    return out;
  }

  function renderQuickJump() {
    const q = (qkInput.value || "").trim().toLowerCase();
    const all = buildQuickJumpCatalog();
    qkItems = (q ? all.filter((it) => it.hay.includes(q)) : all).slice(0, 40);
    if (qkSel >= qkItems.length) qkSel = Math.max(0, qkItems.length - 1);
    if (!qkItems.length) {
      qkList.innerHTML = '<div style="padding:14px;text-align:center;color:var(--muted);">无匹配结果</div>';
      return;
    }
    qkList.innerHTML = qkItems.map((it, i) =>
      '<button type="button" class="qk-item' + (i === qkSel ? ' is-selected' : '') + '" data-qk-idx="' + i + '">' +
      '<div class="qk-item-main"><div class="qk-item-title">' + esc(it.title) + '</div><div class="qk-item-sub">' + esc(it.sub) + '</div></div>' +
      '<span class="badge">' + esc(it.kind) + '</span></button>'
    ).join("");
    qkList.querySelectorAll("[data-qk-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-qk-idx"));
        const target = qkItems[idx];
        qkModal.classList.remove("open");
        if (target) target.run();
      });
    });
  }

  function openQuickJump() {
    qkSel = 0;
    qkInput.value = "";
    qkModal.classList.add("open");
    renderQuickJump();
    qkInput.focus();
  }

  $("tt-qk-btn").onclick = openQuickJump;
  $("tt-qk-close").onclick = () => { qkModal.classList.remove("open"); };
  qkModal.onclick = (e) => { if (e.target === qkModal) qkModal.classList.remove("open"); };
  qkInput.oninput = () => { qkSel = 0; renderQuickJump(); };
  qkInput.onkeydown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (qkItems.length) { qkSel = (qkSel + 1) % qkItems.length; renderQuickJump(); } }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (qkItems.length) { qkSel = (qkSel - 1 + qkItems.length) % qkItems.length; renderQuickJump(); } }
    else if (e.key === "Enter") { e.preventDefault(); const target = qkItems[qkSel]; qkModal.classList.remove("open"); if (target) target.run(); }
    else if (e.key === "Escape") { e.preventDefault(); qkModal.classList.remove("open"); }
  };

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (qkModal.classList.contains("open")) qkModal.classList.remove("open");
      else openQuickJump();
      return;
    }
    if (e.key === "Escape") {
      if (qkModal.classList.contains("open")) { qkModal.classList.remove("open"); return; }
      if (revModal.classList.contains("open")) { revModal.classList.remove("open"); return; }
      if (modal.classList.contains("open")) { modal.classList.remove("open"); return; }
    }
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT")) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); stopPlay(); showOverview = false; select(active - 1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); stopPlay(); showOverview = false; select(active + 1); }
    else if (e.code === "Space") { e.preventDefault(); $("tt-play").click(); }
  });

  syncDraftAndBadges();
  if (steps.length) select(0);
  else {
    $("tt-code").innerHTML = '<div style="padding:18px;color:var(--muted);">暂无步骤。</div>';
    $("tt-guide").innerHTML = '<div class="card"><p>当前导览没有步骤内容。</p></div>';
  }
})();
`;

export function renderInteractiveTourHtmlDocument(params: InteractiveHtmlTemplateParams): string {
  const { docTitle, defaultTheme, safeJson, safeImportCmd } = params;
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${defaultTheme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${docTitle}</title>
<style>${OFFLINE_STYLE}</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-dot" aria-hidden="true"></span>
    <span class="brand-badge">ThoughtTour</span>
    <span class="brand-repo" id="tt-repo"></span>
    <span class="brand-title" id="tt-title"></span>
  </div>
  <div class="controls">
    <button id="tt-prev" title="上一步 (←)">← 上一步</button>
    <span class="badge" id="tt-counter">0 / 0</span>
    <button id="tt-next" class="primary" title="下一步 (→)">下一步 →</button>
    <button id="tt-play" title="自动播放 (Space)">▶ 播放</button>
    <button id="tt-qk-btn" title="全局快跳步骤/文件/批注 (⌘K / Ctrl+K)">⌘K 快跳</button>
    <button id="tt-overview">概览 / 批注</button>
    <button id="tt-save-html" title="将新增/修改的离线 Review 批注写入单文件 HTML 并下载，发回 ThoughtTour 即可自动合并修复">💾 保存带批注 HTML</button>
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
      <div class="pane-tools">
        <div class="mode-tabs" id="tt-view-tabs" style="display:none;"></div>
        <span id="tt-file-range"></span>
        <button id="tt-add-rev-btn" type="button" class="small" title="为当前代码文件添加离线 Review 批注（也可直接点击任意行号）">+ 批注</button>
      </div>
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
        <div class="pane-tools">
          <span id="tt-graph-stat"></span>
          <button id="tt-zoom-out" type="button" class="small" title="缩小">−</button>
          <button id="tt-zoom-fit" type="button" class="small" title="重置缩放">1:1</button>
          <button id="tt-zoom-in" type="button" class="small" title="放大">+</button>
        </div>
      </div>
      <div class="graph-svg-wrap" id="tt-graph"></div>
    </div>
  </section>
</main>
<footer class="footer">
  <span>快捷键：<code>⌘K</code> 全局快跳 · <code>←</code> / <code>→</code> 切步 · <code>Space</code> 播放 · 点击行号加批注 · 点击精讲中的 <code>L行号</code> 可直达定位</span>
  <span>Built with <a href="https://github.com/doudoudundun/thought-tour" target="_blank" rel="noopener noreferrer">ThoughtTour</a></span>
</footer>
<div class="reimport-backdrop" id="tt-qk-modal" role="dialog" aria-modal="true" aria-label="全局快跳 (⌘K)">
  <div class="reimport-dialog" style="width:min(580px,95vw);">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <strong style="font-size:14.5px;">⌘K 全局快跳（步骤 · 阶段 · 文件 · 批注）</strong>
      <button id="tt-qk-close" type="button" class="small">Esc</button>
    </div>
    <input class="search" id="tt-qk-input" type="search" placeholder="输入文件名、函数名、阶段或批注关键词…" />
    <div class="qk-list" id="tt-qk-list"></div>
  </div>
</div>
<div class="reimport-backdrop" id="tt-reimport-modal" role="dialog" aria-modal="true" aria-label="回导到 ThoughtTour 动态工作台">
  <div class="reimport-dialog">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <strong style="font-size:15px;">回导为动态 ThoughtTour 会话</strong>
      <button id="tt-reimport-close" type="button">关闭</button>
    </div>
    <p style="margin:0;color:var(--muted);line-height:1.6;">
      本 HTML 已内嵌完整结构化导览数据。将其导回 ThoughtTour 后，可自动关联本地代码库并恢复<strong>完整源码查看、调用链追溯、迷雾图爆炸半径、解说追问、行内 Review 批注与 Agent 续跑</strong>；若命中当前活动会话还将自动增量合并离线批注。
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
<div class="reimport-backdrop" id="tt-rev-modal" role="dialog" aria-modal="true" aria-label="添加离线 Review 批注">
  <div class="reimport-dialog">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <strong style="font-size:15px;">添加离线行内 Review 批注</strong>
      <button id="tt-rev-close" type="button">关闭</button>
    </div>
    <div class="field-row">
      <label>目标文件<input class="field-input" id="tt-rev-file" readonly /></label>
      <label style="max-width:96px;">起始行<input class="field-input" id="tt-rev-start" type="number" min="1" /></label>
      <label style="max-width:96px;">结束行<input class="field-input" id="tt-rev-end" type="number" min="1" /></label>
    </div>
    <div class="field-row">
      <label>严重度
        <select class="field-select" id="tt-rev-kind">
          <option value="bug">缺陷 Bug</option>
          <option value="risk" selected>风险 Risk</option>
          <option value="suggestion">建议 Suggestion</option>
          <option value="question">疑问 Question</option>
        </select>
      </label>
      <label>审阅人署名（可选）<input class="field-input" id="tt-rev-author" placeholder="如 @alice" /></label>
    </div>
    <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);">
      审查意见
      <textarea class="field-textarea" id="tt-rev-comment" placeholder="描述具体问题、潜在风险或修改建议…"></textarea>
    </label>
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button id="tt-rev-cancel" type="button">取消</button>
      <button id="tt-rev-submit" type="button" class="primary">添加批注</button>
    </div>
  </div>
</div>
<script type="application/json" id="tt-data">${safeJson}</script>
<script>${OFFLINE_SCRIPT}</script>
</body>
</html>`;
}
