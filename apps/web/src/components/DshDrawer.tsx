import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Download,
  ExternalLink,
  FileCode2,
  FileUp,
  FolderGit2,
  History,
  PlayCircle,
  Radio,
  RefreshCw,
  Search,
  Trash2,
  X
} from "lucide-react";
import type {
  AgentSourceId,
  DshSessionSummary,
  SavedSessionSummary,
  SessionSearchHit,
  SessionSearchResponse,
  TourSession,
  WorkspaceWindowSummary
} from "@thought-tour/shared";
import { apiFetch } from "../lib/apiFetch.js";
import { downloadTourMarkdown } from "../lib/exportTour.js";
import {
  formatBytes,
  formatRelativeTime,
  normalizePath,
  splitCompactPath
} from "../lib/drawerFormat.js";

interface DshDrawerProps {
  open: boolean;
  windowId?: string;
  windows?: WorkspaceWindowSummary[];
  isVsCodeEmbed?: boolean;
  currentSession: TourSession | null;
  currentRepoRoot?: string;
  sessions: DshSessionSummary[];
  loading: boolean;
  savedSessions: SavedSessionSummary[];
  loadingSaved: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onImport: (logPath: string, liveWatch: boolean, options?: { openInNewWindow?: boolean }) => Promise<unknown>;
  onRefreshSaved: () => Promise<void>;
  onLoadSaved: (sessionId: string) => Promise<unknown>;
  onOpenSavedInNewWindow?: (sessionId: string) => Promise<unknown>;
  onFocusWindow?: (windowId: string, notice?: string) => void;
  onDeleteSaved: (sessionId: string) => Promise<void>;
  onOpenHandoffDrawer?: () => void;
  onExportInteractiveHtml?: (session: TourSession) => Promise<void> | void;
  onImportInteractiveHtml?: (html: string, filename?: string) => Promise<unknown>;
}

const SOURCE_LABELS: Record<SavedSessionSummary["sourceKind"], string> = {
  "open-cot-api": "Open-CoT",
  "local-guided": "本地探索",
  "acp-agent": "ACP Agent",
  "dsh-replay": "DSH 回放",
  "dsh-live": "DSH Live",
  "agent-replay": "Agent 回放",
  "agent-live": "Agent Live",
  "git-diff": "Git/PR 导览",
  "html-import": "HTML 回导",
  "onboarding-tour": "架构入门导览"
};

const SEARCH_FIELD_LABELS: Record<string, string> = {
  title: "标题",
  task: "任务",
  file: "文件",
  symbol: "符号",
  note: "笔记",
  review: "批注",
  turn: "轮次",
  step: "步骤"
};

const AGENT_LABELS: Record<AgentSourceId, string> = {
  dsh: "DSH",
  "claude-code": "Claude Code",
  codex: "Codex",
  "gemini-cli": "Gemini"
};

const AGENT_OPTIONS: Array<{ id: AgentSourceId; label: string }> = [
  { id: "dsh", label: "DSH" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini-cli", label: "Gemini" }
];

export function DshDrawer({
  open,
  windowId = "default",
  windows = [],
  isVsCodeEmbed = false,
  currentSession,
  currentRepoRoot,
  sessions,
  loading,
  savedSessions,
  loadingSaved,
  onClose,
  onRefresh,
  onImport,
  onRefreshSaved,
  onLoadSaved,
  onOpenSavedInNewWindow,
  onFocusWindow,
  onDeleteSaved,
  onOpenHandoffDrawer,
  onExportInteractiveHtml,
  onImportInteractiveHtml
}: DshDrawerProps) {
  const htmlInputRef = useRef<HTMLInputElement | null>(null);
  const [importingHtml, setImportingHtml] = useState(false);
  const [tab, setTab] = useState<"saved" | "dsh">("saved");
  const [query, setQuery] = useState("");
  const [repoFilter, setRepoFilter] = useState<"all" | "current">("all");
  const [agentFilter, setAgentFilter] = useState<"all" | AgentSourceId>("all");
  const [importingPath, setImportingPath] = useState<string | null>(null);
  const [loadingSavedId, setLoadingSavedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [exportingHtml, setExportingHtml] = useState(false);
  const [searchHits, setSearchHits] = useState<SessionSearchHit[] | null>(null);
  const [searchingLibrary, setSearchingLibrary] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmDeleteId(null);
      return;
    }
    void onRefreshSaved();
    void onRefresh();
  }, [open, onRefresh, onRefreshSaved]);

  useEffect(() => {
    setConfirmDeleteId(null);
  }, [tab]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!open || tab !== "saved" || trimmed.length < 2) {
      setSearchHits(null);
      setSearchingLibrary(false);
      return;
    }
    const controller = new AbortController();
    setSearchingLibrary(true);
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: trimmed, limit: "30" });
      if (repoFilter === "current" && currentRepoRoot) {
        params.set("repoRoot", currentRepoRoot);
      }
      void apiFetch<SessionSearchResponse>(`/api/sessions/search?${params.toString()}`, {
        signal: controller.signal
      })
        .then((res) => {
          if (!controller.signal.aborted) {
            setSearchHits(res.hits);
            setSearchingLibrary(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearchHits(null);
            setSearchingLibrary(false);
          }
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [currentRepoRoot, open, query, repoFilter, tab]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const normalizedRepo = currentRepoRoot ? normalizePath(currentRepoRoot) : "";
  const effectiveRepoFilter = normalizedRepo ? repoFilter : "all";
  const lower = query.trim().toLowerCase();

  const agentCounts: Record<AgentSourceId, number> = {
    dsh: 0,
    "claude-code": 0,
    codex: 0,
    "gemini-cli": 0
  };
  for (const session of sessions) {
    const agent = (session.agent ?? "dsh") as AgentSourceId;
    agentCounts[agent] = (agentCounts[agent] ?? 0) + 1;
  }

  const searchMatchMap = new Map<string, SessionSearchHit["matches"]>();
  if (searchHits) {
    for (const hit of searchHits) {
      searchMatchMap.set(hit.session.id, hit.matches);
    }
  }

  const filteredSaved = searchHits
    ? searchHits.map((hit) => hit.session)
    : savedSessions.filter((s) => {
        if (effectiveRepoFilter === "current" && normalizedRepo) {
          if (!s.repoRoot || normalizePath(s.repoRoot) !== normalizedRepo) return false;
        }
        if (!lower) return true;
        const agentLabel = s.agentSource ? (AGENT_LABELS[s.agentSource] ?? String(s.agentSource)).toLowerCase() : "";
        return (
          (s.title ?? "").toLowerCase().includes(lower) ||
          (s.task ?? "").toLowerCase().includes(lower) ||
          (s.repoRoot ?? "").toLowerCase().includes(lower) ||
          (s.actorModel ?? "").toLowerCase().includes(lower) ||
          agentLabel.includes(lower)
        );
      });

  const filteredAgents = sessions.filter((s) => {
    const agent = (s.agent ?? "dsh") as AgentSourceId;
    if (agentFilter !== "all" && agent !== agentFilter) return false;
    if (effectiveRepoFilter === "current" && normalizedRepo) {
      if (!s.cwd || normalizePath(s.cwd) !== normalizedRepo) return false;
    }
    if (!lower) return true;
    const agentLabel = (AGENT_LABELS[agent] ?? String(agent)).toLowerCase();
    return (
      (s.title ?? "").toLowerCase().includes(lower) ||
      (s.cwd ?? "").toLowerCase().includes(lower) ||
      (s.model ?? "").toLowerCase().includes(lower) ||
      agentLabel.includes(lower)
    );
  });

  const handleImport = async (logPath: string, liveWatch: boolean, openInNewWindow = false) => {
    setImportingPath(logPath);
    try {
      await onImport(logPath, liveWatch, openInNewWindow ? { openInNewWindow: true } : undefined);
      onClose();
    } finally {
      setImportingPath(null);
    }
  };

  const handleLoadSaved = async (sessionId: string) => {
    setLoadingSavedId(sessionId);
    try {
      await onLoadSaved(sessionId);
      onClose();
    } finally {
      setLoadingSavedId(null);
    }
  };

  const handleOpenSavedInNewWindow = async (sessionId: string) => {
    if (!onOpenSavedInNewWindow) return;
    setLoadingSavedId(sessionId);
    try {
      await onOpenSavedInNewWindow(sessionId);
      onClose();
    } finally {
      setLoadingSavedId(null);
    }
  };

  const findWindowForSaved = (item: SavedSessionSummary): WorkspaceWindowSummary | undefined => {
    const byLive = windows.find((w) => w.sessionId === item.id);
    if (byLive) return byLive;
    if (item.openInWindowId) {
      const matched = windows.find((w) => w.id === item.openInWindowId);
      if (matched && (!matched.sessionId || matched.sessionId === item.id)) {
        return matched;
      }
    }
    return undefined;
  };

  const findWindowForLogPath = (logPath: string): WorkspaceWindowSummary | undefined => {
    const target = normalizePath(logPath);
    const liveMatch = windows.find((w) => w.dshLogPath && normalizePath(w.dshLogPath) === target);
    if (liveMatch) return liveMatch;
    const savedMatch = savedSessions.find(
      (s) => s.dshLogPath && normalizePath(s.dshLogPath) === target && s.openInWindowId
    );
    if (savedMatch?.openInWindowId) {
      return windows.find((w) => w.id === savedMatch.openInWindowId);
    }
    return undefined;
  };

  const handleConfirmDelete = async (sessionId: string) => {
    setDeletingId(sessionId);
    try {
      await onDeleteSaved(sessionId);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  const resetFilters = () => {
    setQuery("");
    setRepoFilter("all");
    setAgentFilter("all");
  };

  const activeLoading = tab === "saved" ? loadingSaved : loading;
  const totalForTab = tab === "saved" ? savedSessions.length : sessions.length;
  const hasFilters =
    Boolean(query.trim()) ||
    effectiveRepoFilter === "current" ||
    (tab === "dsh" && agentFilter !== "all");

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-drawer-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-header">
          <div className="drawer-header-text">
            <h2 id="dsh-drawer-title" className="drawer-title">
              历史导览与对话导入
            </h2>
            <p className="drawer-subtitle">
              {tab === "saved"
                ? "已自动保存在本机的导览记录，支持随时回放或导出"
                : "自动扫描 DSH、Claude Code、Codex 与 Gemini CLI 本地日志，支持回放或实时跟随"}
            </p>
          </div>
          <div className="drawer-header-actions">
            {onImportInteractiveHtml && (
              <>
                <input
                  ref={htmlInputRef}
                  type="file"
                  accept=".html,.htm,text/html"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    setImportingHtml(true);
                    void file
                      .text()
                      .then((html) => onImportInteractiveHtml(html, file.name))
                      .then(() => onClose())
                      .catch(() => undefined)
                      .finally(() => setImportingHtml(false));
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={importingHtml}
                  onClick={() => htmlInputRef.current?.click()}
                  title="将 ThoughtTour 导出的离线静态 HTML 导览回导为可交互、可追问、可续跑的动态会话"
                >
                  <FileCode2 size={13} />
                  <span>{importingHtml ? "回导中…" : "导入静态 HTML"}</span>
                </button>
              </>
            )}
            {onOpenHandoffDrawer && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={onOpenHandoffDrawer}
                title="上传任意外部历史对话并整理任务交给 Agent 执行"
              >
                <FileUp size={13} />
                <span>外部文件整理交接</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={activeLoading}
              onClick={() => void (tab === "saved" ? onRefreshSaved() : onRefresh())}
            >
              <RefreshCw size={13} className={activeLoading ? "spin" : ""} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost drawer-close-btn"
              onClick={onClose}
              aria-label="关闭历史与导入抽屉"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="drawer-tabs" role="tablist" aria-label="历史来源切换">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "saved"}
            className={`drawer-tab-btn${tab === "saved" ? " active" : ""}`}
            onClick={() => setTab("saved")}
          >
            <History size={13} />
            <span>已保存导览</span>
            <small className="drawer-tab-count">{savedSessions.length}</small>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "dsh"}
            className={`drawer-tab-btn${tab === "dsh" ? " active" : ""}`}
            onClick={() => setTab("dsh")}
          >
            <Radio size={13} />
            <span>本地 Agent 日志</span>
            <small className="drawer-tab-count">{sessions.length}</small>
          </button>
        </div>

        <div className="drawer-toolbar">
          <div className="drawer-search-box">
            <Search size={14} className="drawer-search-icon" aria-hidden="true" />
            <input
              className="input drawer-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={tab === "saved" ? "筛选已保存导览" : "筛选 Agent 会话日志"}
              placeholder={
                tab === "saved"
                  ? "按任务标题、仓库路径、Agent 或模型筛选…"
                  : "按标题、项目目录、Agent 或模型筛选…"
              }
            />
            {query && (
              <button
                type="button"
                className="drawer-search-clear"
                onClick={() => setQuery("")}
                aria-label="清空搜索"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {normalizedRepo && (
            <div className="seg-control drawer-repo-filter" role="radiogroup" aria-label="按仓库筛选">
              <button
                type="button"
                role="radio"
                aria-checked={repoFilter === "all"}
                className={`seg-option${repoFilter === "all" ? " active" : ""}`}
                onClick={() => setRepoFilter("all")}
              >
                全部仓库
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={repoFilter === "current"}
                className={`seg-option${repoFilter === "current" ? " active" : ""}`}
                onClick={() => setRepoFilter("current")}
              >
                仅当前仓库
              </button>
            </div>
          )}

          {tab === "dsh" && (
            <div
              className="seg-control drawer-agent-filter"
              role="radiogroup"
              aria-label="按 Agent 来源筛选"
            >
              <button
                type="button"
                role="radio"
                aria-checked={agentFilter === "all"}
                className={`seg-option${agentFilter === "all" ? " active" : ""}`}
                onClick={() => setAgentFilter("all")}
              >
                全部 ({sessions.length})
              </button>
              {AGENT_OPTIONS.map((opt) => {
                const count = agentCounts[opt.id];
                const isSelected = agentFilter === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    disabled={count === 0 && !isSelected}
                    className={`seg-option${isSelected ? " active" : ""}`}
                    onClick={() => setAgentFilter(opt.id)}
                  >
                    {opt.label} ({count})
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="drawer-body drawer-body-list">
          {tab === "saved" && currentSession && currentSession.steps.length > 0 && (
            <div className="drawer-current-strip">
              <div className="drawer-current-copy">
                <div className="drawer-current-label">
                  当前导览 · {currentSession.steps.length} 步
                </div>
                <div className="drawer-subline">
                  {currentSession.title || currentSession.task}
                </div>
              </div>
              <div className="drawer-export-group">
                {onExportInteractiveHtml && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm drawer-export-btn"
                    disabled={exportingHtml}
                    onClick={() => {
                      setExportingHtml(true);
                      void Promise.resolve(onExportInteractiveHtml(currentSession)).finally(() =>
                        setExportingHtml(false)
                      );
                    }}
                    title="导出单个零依赖离线可交互 HTML 导览文件（内置迷雾图、代码/Diff 与精讲）"
                  >
                    <FileCode2 size={13} />
                    <span>{exportingHtml ? "打包 HTML…" : "交互式 HTML"}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm drawer-export-btn"
                  onClick={() => downloadTourMarkdown(currentSession)}
                >
                  <Download size={13} />
                  <span>导出 Markdown</span>
                </button>
              </div>
            </div>
          )}

          {activeLoading ? (
            <div className="empty-state">
              {tab === "saved"
                ? "正在读取历史导览记录…"
                : "正在扫描本机 DSH / Claude Code / Codex / Gemini 会话日志…"}
            </div>
          ) : totalForTab === 0 ? (
            <div className="empty-state">
              {tab === "saved"
                ? "暂无已保存的探索导览。发起探索或导入 Agent 会话后会自动保存在本机。"
                : "未在 ~/.dsh、~/.claude、~/.codex 或 ~/.gemini 发现有效的本地 Agent 会话日志。"}
            </div>
          ) : tab === "saved" ? (
            filteredSaved.length === 0 ? (
              <div className="empty-state">
                <span>未找到匹配的会话记录</span>
                {hasFilters && (
                  <button type="button" className="btn btn-sm" onClick={resetFilters}>
                    重置筛选
                  </button>
                )}
              </div>
            ) : (
              <div className="session-list">
                {filteredSaved.map((item) => {
                  const busy = loadingSavedId === item.id || deletingId === item.id;
                  const openInWindow = findWindowForSaved(item);
                  const isCurrent = currentSession?.id === item.id;
                  const openInOtherWindow = openInWindow && openInWindow.id !== windowId ? openInWindow : undefined;
                  const confirming = confirmDeleteId === item.id;
                  const pathParts = item.repoRoot ? splitCompactPath(item.repoRoot) : null;
                  const agentLabel =
                    item.agentSource && item.agentSource !== "dsh"
                      ? (AGENT_LABELS[item.agentSource] ?? String(item.agentSource))
                      : null;
                  const metaParts = [
                    `${item.stepCount} 步`,
                    item.turnCount && item.turnCount > 1 ? `${item.turnCount} 轮对话` : null,
                    SOURCE_LABELS[item.sourceKind] ?? String(item.sourceKind),
                    item.dshLogPath ? "支持自动同步" : null,
                    agentLabel,
                    item.actorModel || null,
                    formatRelativeTime(item.updatedAt)
                  ]
                    .filter(Boolean)
                    .join(" · ");

                  return (
                    <div
                      key={item.id}
                      className={`session-row${isCurrent ? " is-current" : ""}`}
                    >
                      <div className="session-row-head">
                        <div className="session-row-title">
                          {item.title || item.task || item.id}
                        </div>
                        {isCurrent && (
                          <span className="status-indicator is-ok">
                            <span className="status-dot is-ok" aria-hidden="true" />
                            当前
                          </span>
                        )}
                        {!isCurrent && openInOtherWindow && (
                          <span
                            className="status-indicator is-window-open"
                            title={`此历史会话已在窗口「${openInOtherWindow.repoName || openInOtherWindow.id}」中打开`}
                          >
                            <span className="status-dot is-accent" aria-hidden="true" />
                            已在窗口 · {openInOtherWindow.repoName || openInOtherWindow.id}
                          </span>
                        )}
                      </div>

                      <div
                        className="session-row-meta"
                        title={new Date(item.updatedAt).toLocaleString()}
                      >
                        <span>{metaParts}</span>
                        {(item.subagentCount ?? 0) > 0 && (
                          <span className="session-subagent-count">子任务 ×{item.subagentCount}</span>
                        )}
                      </div>

                      {searchMatchMap.get(item.id)?.length ? (
                        <div className="session-search-matches">
                          {searchMatchMap.get(item.id)!.slice(0, 3).map((m, mIdx) => (
                            <span key={`${m.field}:${mIdx}`} className="session-search-chip" title={m.snippet}>
                              <strong>{SEARCH_FIELD_LABELS[m.field] ?? m.field}</strong>
                              <span className="session-search-chip-text">{m.snippet}</span>
                            </span>
                          ))}
                        </div>
                      ) : searchingLibrary && lower.length >= 2 ? (
                        <div className="session-search-hint">正在全文检索文件、符号与笔记…</div>
                      ) : null}

                      <div className="session-row-foot">
                        <div
                          className="session-row-path"
                          title={item.repoRoot || "未知仓库路径"}
                        >
                          <FolderGit2 size={13} aria-hidden="true" />
                          {pathParts ? (
                            <span className="session-path-text input-mono">
                              {pathParts.parent && (
                                <span className="session-path-parent">
                                  {pathParts.parent === "/" ? "/" : `${pathParts.parent}/`}
                                </span>
                              )}
                              <span className="session-path-name">{pathParts.name}</span>
                            </span>
                          ) : (
                            <span className="session-path-parent">未知仓库路径</span>
                          )}
                        </div>

                        <div className="session-row-actions">
                          {confirming ? (
                            <div className="session-confirm-group" aria-live="polite">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                disabled={busy}
                                onClick={() => void handleConfirmDelete(item.id)}
                              >
                                {deletingId === item.id ? "删除中…" : "确认删除"}
                              </button>
                            </div>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy || Boolean(openInOtherWindow)}
                                onClick={() => setConfirmDeleteId(item.id)}
                                title={
                                  openInOtherWindow
                                    ? "该会话已在其他窗口打开，请先在对应窗口关闭后再删除"
                                    : "删除此保存记录"
                                }
                                aria-label={`删除 ${item.title || item.id}`}
                              >
                                <Trash2 size={13} />
                              </button>
                              {openInOtherWindow ? (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={busy}
                                  onClick={() => {
                                    const label = openInOtherWindow.repoName || openInOtherWindow.sessionTitle || openInOtherWindow.id;
                                    if (onFocusWindow) {
                                      onFocusWindow(
                                        openInOtherWindow.id,
                                        `该历史会话已在窗口「${label}」中打开，已自动切换过去`
                                      );
                                      onClose();
                                    } else {
                                      void handleLoadSaved(item.id);
                                    }
                                  }}
                                >
                                  <ArrowUpRight size={13} />
                                  <span>前往已有窗口</span>
                                </button>
                              ) : (
                                <>
                                  {!isCurrent && !isVsCodeEmbed && onOpenSavedInNewWindow && (
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-ghost"
                                      disabled={busy}
                                      onClick={() => void handleOpenSavedInNewWindow(item.id)}
                                      title="在独立的新项目窗口中打开此历史导览"
                                      aria-label={`在新窗口打开 ${item.title || item.id}`}
                                    >
                                      <ExternalLink size={13} />
                                      <span>新窗口</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={`btn btn-sm ${
                                      isCurrent ? "btn-ghost session-current-btn" : "btn-primary"
                                    }`}
                                    disabled={busy || isCurrent}
                                    onClick={() => void handleLoadSaved(item.id)}
                                  >
                                    <PlayCircle size={13} />
                                    <span>
                                      {isCurrent
                                        ? "当前已打开"
                                        : loadingSavedId === item.id
                                          ? "加载中…"
                                          : "打开回放"}
                                    </span>
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : filteredAgents.length === 0 ? (
            <div className="empty-state">
              <span>未找到匹配的会话记录</span>
              {hasFilters && (
                <button type="button" className="btn btn-sm" onClick={resetFilters}>
                  重置筛选
                </button>
              )}
            </div>
          ) : (
            <div className="session-list">
              {filteredAgents.map((item) => {
                const busy = importingPath === item.logPath;
                const agent = item.agent ?? "dsh";
                const openLogWindow = findWindowForLogPath(item.logPath);
                const openLogInOtherWindow = openLogWindow && openLogWindow.id !== windowId ? openLogWindow : undefined;
                const sameRepo = Boolean(
                  normalizedRepo && item.cwd && normalizePath(item.cwd) === normalizedRepo
                );
                const pathParts = item.cwd ? splitCompactPath(item.cwd) : null;
                const metaParts = [
                  AGENT_LABELS[agent] ?? String(agent),
                  item.model || null,
                  formatBytes(item.fileSize),
                  item.stepCountHint ? `${item.stepCountHint} 步` : null,
                  formatRelativeTime(item.updatedAt)
                ]
                  .filter(Boolean)
                  .join(" · ");

                return (
                  <div
                    key={item.logPath}
                    className={`session-row${sameRepo ? " is-matched-repo" : ""}`}
                  >
                    <div className="session-row-head">
                      <div className="session-row-title">{item.title || item.sessionId}</div>
                      {openLogInOtherWindow ? (
                        <span
                          className="status-indicator is-window-open"
                          title={`该会话已在窗口「${openLogInOtherWindow.repoName || openLogInOtherWindow.id}」中打开`}
                        >
                          <span className="status-dot is-accent" aria-hidden="true" />
                          已在窗口 · {openLogInOtherWindow.repoName || openLogInOtherWindow.id}
                        </span>
                      ) : sameRepo ? (
                        <span className="status-indicator is-ok">
                          <span className="status-dot is-ok" aria-hidden="true" />
                          当前仓库
                        </span>
                      ) : null}
                    </div>

                    <div
                      className="session-row-meta"
                      title={new Date(item.updatedAt).toLocaleString()}
                    >
                      <span>{metaParts}</span>
                      {(item.subagentCount ?? 0) > 0 && (
                        <span className="session-subagent-count">子任务 ×{item.subagentCount}</span>
                      )}
                    </div>

                    <div className="session-row-foot">
                      <div className="session-row-path" title={item.cwd || "未知工作目录"}>
                        <FolderGit2 size={13} aria-hidden="true" />
                        {pathParts ? (
                          <span className="session-path-text input-mono">
                            {pathParts.parent && (
                              <span className="session-path-parent">
                                {pathParts.parent === "/" ? "/" : `${pathParts.parent}/`}
                              </span>
                            )}
                            <span className="session-path-name">{pathParts.name}</span>
                          </span>
                        ) : (
                          <span className="session-path-parent">未知工作目录</span>
                        )}
                      </div>

                      <div className="session-row-actions">
                        {openLogInOtherWindow ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy}
                            onClick={() => {
                              const label = openLogInOtherWindow.repoName || openLogInOtherWindow.sessionTitle || openLogInOtherWindow.id;
                              if (onFocusWindow) {
                                onFocusWindow(
                                  openLogInOtherWindow.id,
                                  `该会话已在窗口「${label}」中打开，已自动切换过去`
                                );
                                onClose();
                              } else {
                                void handleImport(item.logPath, true);
                              }
                            }}
                          >
                            <ArrowUpRight size={13} />
                            <span>前往已有窗口</span>
                          </button>
                        ) : (
                          <>
                            {!isVsCodeEmbed && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                title="在独立的新项目窗口中导入并同步此会话"
                                onClick={() => void handleImport(item.logPath, true, true)}
                              >
                                <ExternalLink size={13} />
                                <span>新窗口</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              title="只读导入当前快照，不监听后续新对话"
                              onClick={() => void handleImport(item.logPath, false)}
                            >
                              <PlayCircle size={13} />
                              <span>仅回放</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy}
                              title="默认模式：导入或原地恢复已有会话，持续同步日志新轮次并自动过滤历史读取"
                              onClick={() => void handleImport(item.logPath, true)}
                            >
                              <Radio size={13} />
                              <span>{busy ? "同步中…" : "导入并同步"}</span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
