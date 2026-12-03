import { useEffect, useState } from "react";
import { PlayCircle, Radio, RefreshCw, X } from "lucide-react";
import type { DshSessionSummary } from "@thought-tour/shared";

interface DshDrawerProps {
  open: boolean;
  sessions: DshSessionSummary[];
  loading: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onImport: (logPath: string, liveWatch: boolean) => Promise<void>;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DshDrawer({
  open,
  sessions,
  loading,
  onClose,
  onRefresh,
  onImport
}: DshDrawerProps) {
  const [query, setQuery] = useState("");
  const [importingPath, setImportingPath] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      void onRefresh();
    }
  }, [open, onRefresh]);

  if (!open) return null;

  const lower = query.trim().toLowerCase();
  const filtered = lower
    ? sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(lower) ||
          s.cwd.toLowerCase().includes(lower) ||
          (s.model ?? "").toLowerCase().includes(lower)
      )
    : sessions;

  const handleImport = async (logPath: string, liveWatch: boolean) => {
    setImportingPath(logPath);
    try {
      await onImport(logPath, liveWatch);
      onClose();
    } finally {
      setImportingPath(null);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div className="drawer-title">导入本机 DSH 会话轨迹</div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              自动扫描 ~/.dsh/sessions（原生支持多帧 session.v4.jsonl.zstd）
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              <RefreshCw size={13} className={loading ? "spin" : ""} />
              刷新
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          <input
            className="input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按标题、项目目录或模型名筛选…"
          />

          {loading ? (
            <div className="empty-state">正在扫描 ~/.dsh/sessions…</div>
          ) : filtered.length === 0 ? (
            <div className="empty-state">
              未发现符合条件的有效 DSH 会话日志（已自动过滤空探针日志）。
            </div>
          ) : (
            filtered.map((item) => {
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
