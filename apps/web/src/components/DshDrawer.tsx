import { useEffect, useState } from "react";
import {
  Download,
  History,
  PlayCircle,
  Radio,
  RefreshCw,
  Trash2,
  X
} from "lucide-react";
import type {
  DshSessionSummary,
  SavedSessionSummary,
  TourSession
} from "@thought-tour/shared";
import { downloadTourMarkdown } from "../lib/exportTour.js";

interface DshDrawerProps {
  open: boolean;
  currentSession: TourSession | null;
  sessions: DshSessionSummary[];
  loading: boolean;
  savedSessions: SavedSessionSummary[];
  loadingSaved: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onImport: (logPath: string, liveWatch: boolean) => Promise<void>;
  onRefreshSaved: () => Promise<void>;
  onLoadSaved: (sessionId: string) => Promise<void>;
  onDeleteSaved: (sessionId: string) => Promise<void>;
}

const SOURCE_LABELS: Record<SavedSessionSummary["sourceKind"], string> = {
  "open-cot-api": "Open-CoT",
  "local-guided": "本地探索",
  "dsh-replay": "DSH 回放",
  "dsh-live": "DSH Live"
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DshDrawer({
  open,
  currentSession,
  sessions,
  loading,
  savedSessions,
  loadingSaved,
  onClose,
  onRefresh,
  onImport,
  onRefreshSaved,
  onLoadSaved,
  onDeleteSaved
}: DshDrawerProps) {
  const [tab, setTab] = useState<"saved" | "dsh">("saved");
  const [query, setQuery] = useState("");
  const [importingPath, setImportingPath] = useState<string | null>(null);
  const [loadingSavedId, setLoadingSavedId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    void onRefreshSaved();
    void onRefresh();
  }, [open, onRefresh, onRefreshSaved]);

  if (!open) return null;

  const lower = query.trim().toLowerCase();
  const filteredDsh = lower
    ? sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(lower) ||
          s.cwd.toLowerCase().includes(lower) ||
          (s.model ?? "").toLowerCase().includes(lower)
      )
    : sessions;

  const filteredSaved = lower
    ? savedSessions.filter(
        (s) =>
          s.title.toLowerCase().includes(lower) ||
          s.task.toLowerCase().includes(lower) ||
          s.repoRoot.toLowerCase().includes(lower) ||
          (s.actorModel ?? "").toLowerCase().includes(lower)
      )
    : savedSessions;

  const handleImport = async (logPath: string, liveWatch: boolean) => {
    setImportingPath(logPath);
    try {
      await onImport(logPath, liveWatch);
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

  const activeLoading = tab === "saved" ? loadingSaved : loading;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div className="drawer-title">历史导览与 DSH 会话</div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {tab === "saved"
                ? "本机已自动保存的探索导览记录（支持随时回放与导出）"
                : "自动扫描 ~/.dsh/sessions（原生支持多帧 session.v4.jsonl.zstd）"}
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={activeLoading}
              onClick={() => void (tab === "saved" ? onRefreshSaved() : onRefresh())}
            >
              <RefreshCw size={13} className={activeLoading ? "spin" : ""} />
              刷新
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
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
            <span>本机 DSH 日志</span>
            <small className="drawer-tab-count">{sessions.length}</small>
          </button>
        </div>

        <div className="drawer-body">
          <input
            className="input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              tab === "saved"
                ? "按任务标题、仓库路径或模型筛选…"
                : "按标题、项目目录或模型名筛选…"
            }
          />

          {tab === "saved" ? (
            <>
              {currentSession && currentSession.steps.length > 0 && (
                <div className="info-card drawer-export-banner">
                  <div style={{ minWidth: 0 }}>
                    <strong style={{ fontSize: 12, color: "var(--text-strong)" }}>
                      当前导览 · {currentSession.steps.length} 步
                    </strong>
                    <div className="drawer-subline">{currentSession.title || currentSession.task}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => downloadTourMarkdown(currentSession)}
                  >
                    <Download size={12} />
                    <span>导出 .md</span>
                  </button>
                </div>
              )}

              {loadingSaved ? (
                <div className="empty-state">正在读取历史导览记录…</div>
              ) : filteredSaved.length === 0 ? (
                <div className="empty-state">
                  暂无已保存的探索导览。发起探索或导入 DSH 会话后会自动保存在本机。
                </div>
              ) : (
                filteredSaved.map((item) => {
                  const busy = loadingSavedId === item.id;
                  const isCurrent = currentSession?.id === item.id;
                  return (
                    <div
                      key={item.id}
                      className="info-card"
                      style={{ display: "flex", flexDirection: "column", gap: 7 }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8
                        }}
                      >
                        <strong style={{ fontSize: 12.5, color: "var(--text-strong)" }}>
                          {item.title || item.task || item.id}
                        </strong>
                        <span className={`badge${isCurrent ? " badge-ok" : ""}`}>
                          {isCurrent ? "当前 · " : ""}
                          {item.stepCount} 步
                        </span>
                      </div>

                      <div
                        className="input-mono"
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          wordBreak: "break-all"
                        }}
                      >
                        {item.repoRoot || "未知仓库路径"}
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap"
                        }}
                      >
                        <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                          {SOURCE_LABELS[item.sourceKind]}
                          {item.actorModel ? ` · ${item.actorModel}` : ""} ·{" "}
                          {new Date(item.updatedAt).toLocaleString()}
                        </span>

                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            disabled={busy}
                            onClick={() => void onDeleteSaved(item.id)}
                            title="删除此保存记录"
                            aria-label={`删除 ${item.title || item.id}`}
                          >
                            <Trash2 size={13} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy}
                            onClick={() => void handleLoadSaved(item.id)}
                          >
                            <PlayCircle size={13} />
                            {busy ? "加载中…" : "打开回放"}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </>
          ) : loading ? (
            <div className="empty-state">正在扫描 ~/.dsh/sessions…</div>
          ) : filteredDsh.length === 0 ? (
            <div className="empty-state">
              未发现符合条件的有效 DSH 会话日志（已自动过滤空探针日志）。
            </div>
          ) : (
            filteredDsh.map((item) => {
              const busy = importingPath === item.logPath;
              return (
                <div
                  key={item.logPath}
                  className="info-card"
                  style={{ display: "flex", flexDirection: "column", gap: 7 }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8
                    }}
                  >
                    <strong style={{ fontSize: 12.5, color: "var(--text-strong)" }}>
                      {item.title || item.sessionId}
                    </strong>
                    <span className="badge">{formatSize(item.fileSize)}</span>
                  </div>

                  <div
                    className="input-mono"
                    style={{
                      fontSize: 11,
                      color: "var(--text-muted)",
                      wordBreak: "break-all"
                    }}
                  >
                    {item.cwd || "未知工作目录"}
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap"
                    }}
                  >
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      {item.model ? `${item.model} · ` : ""}
                      {new Date(item.updatedAt).toLocaleString()}
                    </span>

                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void handleImport(item.logPath, false)}
                      >
                        <PlayCircle size={13} />
                        {busy ? "导入中…" : "导入回放"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy}
                        onClick={() => void handleImport(item.logPath, true)}
                      >
                        <Radio size={13} />
                        Live 实时跟随
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
