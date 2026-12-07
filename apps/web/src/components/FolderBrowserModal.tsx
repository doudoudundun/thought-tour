import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Eye,
  Folder,
  FolderGit2,
  FolderOpen,
  HardDrive,
  Home,
  Info,
  Search,
  X
} from "lucide-react";
import type { WorkspaceBrowseResponse, WorkspaceDirectoryEntry } from "@thought-tour/shared";

export interface FolderBrowserModalProps {
  open: boolean;
  initialDir?: string;
  notice?: string;
  scanning: boolean;
  onBrowse: (dir?: string, showHidden?: boolean) => Promise<WorkspaceBrowseResponse>;
  onSelect: (path: string) => Promise<void> | void;
  onClose: () => void;
}

const PROJECT_KIND_LABELS: Record<NonNullable<WorkspaceDirectoryEntry["projectKind"]>, string> = {
  node: "Node",
  python: "Python",
  go: "Go",
  rust: "Rust",
  java: "Java"
};

interface BreadcrumbSegment {
  label: string;
  path: string;
}

function splitBreadcrumbs(dir: string): BreadcrumbSegment[] {
  if (!dir) return [];
  const winDriveMatch = /^([A-Za-z]:)(?:\\(.*))?$/.exec(dir);
  if (winDriveMatch) {
    const driveRoot = `${winDriveMatch[1]}\\`;
    const segments: BreadcrumbSegment[] = [{ label: driveRoot, path: driveRoot }];
    const rest = (winDriveMatch[2] ?? "").split(/[\\/]+/).filter(Boolean);
    let acc = driveRoot;
    for (const part of rest) {
      acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  if (dir.startsWith("/")) {
    const segments: BreadcrumbSegment[] = [{ label: "/", path: "/" }];
    const rest = dir.split("/").filter(Boolean);
    let acc = "";
    for (const part of rest) {
      acc += `/${part}`;
      segments.push({ label: part, path: acc });
    }
    return segments;
  }

  return [{ label: dir, path: dir }];
}

/** In-app Explorer-style local directory browser modal used directly or as fallback when native dialogs are unavailable. */
export function FolderBrowserModal({
  open,
  initialDir,
  notice,
  scanning,
  onBrowse,
  onSelect,
  onClose
}: FolderBrowserModalProps) {
  const [data, setData] = useState<WorkspaceBrowseResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const loadDir = useCallback(
    async (targetDir?: string, hiddenOverride?: boolean) => {
      const hidden = hiddenOverride ?? showHidden;
      setLoading(true);
      setBrowseError(null);
      try {
        const res = await onBrowse(targetDir, hidden);
        setData(res);
        setSelectedPath(null);
        setFilterText("");
      } catch (err) {
        setBrowseError(err instanceof Error ? err.message : "读取目录失败");
      } finally {
        setLoading(false);
      }
    },
    [onBrowse, showHidden]
  );

  useEffect(() => {
    if (!open) return;
    setFilterText("");
    setSelectedPath(null);
    setBrowseError(null);
    void loadDir(initialDir, showHidden);
  }, [open, initialDir]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !scanning) {
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, scanning, onClose]);

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = filterText.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((item) => item.name.toLowerCase().includes(q));
  }, [data?.entries, filterText]);

  const breadcrumbs = useMemo(
    () => (data ? splitBreadcrumbs(data.currentDir) : []),
    [data]
  );

  const selectedEntry = useMemo(
    () => data?.entries.find((item) => item.path === selectedPath) ?? null,
    [data?.entries, selectedPath]
  );

  if (!open) return null;

  const targetPath = selectedPath || data?.currentDir || "";
  const confirmLabel = scanning
    ? "扫描中…"
    : selectedEntry
      ? `选择「${selectedEntry.name}」并扫描`
      : "选择当前目录并扫描";

  return (
    <div
      className="fork-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !scanning) {
          onClose();
        }
      }}
    >
      <section
        className="folder-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label="浏览本地代码库目录"
      >
        <header className="fork-modal-head">
          <div className="fork-modal-title-wrap">
            <div className="fork-modal-title">
              <FolderOpen size={15} />
              <span>浏览本地代码库目录</span>
            </div>
            <div className="fork-modal-sub">
              {data ? `当前位置：${data.currentDir}` : "正在读取本地文件系统…"}
            </div>
          </div>
          <button
            type="button"
            className="btn-icon"
            onClick={onClose}
            disabled={scanning}
            aria-label="关闭目录浏览窗口"
          >
            <X size={15} />
          </button>
        </header>

        <div className="folder-modal-body">
          {notice && (
            <div className="folder-modal-notice" role="status">
              <Info size={14} />
              <span>{notice}</span>
            </div>
          )}

          <div className="folder-modal-toolbar">
            <div className="folder-roots-row">
              {data?.roots.map((root) => {
                const active = data.currentDir.toLowerCase().startsWith(root.toLowerCase());
                return (
                  <button
                    key={root}
                    type="button"
                    className={`btn btn-sm folder-root-btn${active ? " is-active" : ""}`}
                    onClick={() => void loadDir(root)}
                    disabled={loading || scanning}
                    title={`切换到 ${root}`}
                  >
                    <HardDrive size={12} />
                    <span>{root}</span>
                  </button>
                );
              })}
              {data?.homeDir && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void loadDir(data.homeDir)}
                  disabled={loading || scanning}
                  title={data.homeDir}
                >
                  <Home size={12} />
                  <span>主目录</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => data?.parentDir && void loadDir(data.parentDir)}
                disabled={loading || scanning || !data?.parentDir}
                title={data?.parentDir ? `返回上级：${data.parentDir}` : "已在根目录"}
              >
                <ArrowUp size={12} />
                <span>上一级</span>
              </button>
            </div>

            <button
              type="button"
              className={`btn btn-sm folder-hidden-btn${showHidden ? " is-active" : ""}`}
              onClick={() => {
                const next = !showHidden;
                setShowHidden(next);
                void loadDir(data?.currentDir, next);
              }}
              disabled={loading || scanning}
            >
              <Eye size={12} />
              <span>隐藏目录</span>
            </button>
          </div>

          {breadcrumbs.length > 0 && (
            <nav className="folder-breadcrumbs" aria-label="路径导航">
              {breadcrumbs.map((seg, idx) => (
                <span key={seg.path} className="folder-crumb-item">
                  {idx > 0 && <ChevronRight size={12} className="folder-crumb-sep" aria-hidden="true" />}
                  <button
                    type="button"
                    className={`folder-crumb-btn${idx === breadcrumbs.length - 1 ? " is-current" : ""}`}
                    onClick={() => void loadDir(seg.path)}
                    disabled={loading || scanning}
                    title={seg.path}
                  >
                    {seg.label}
                  </button>
                </span>
              ))}
            </nav>
          )}

          <div className="folder-filter-wrap">
            <Search size={13} className="folder-filter-icon" aria-hidden="true" />
            <input
              className="input folder-filter-input"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="筛选当前目录子文件夹…"
              aria-label="筛选子文件夹"
            />
          </div>

          {browseError && (
            <div className="folder-modal-error" role="alert">
              {browseError}
            </div>
          )}

          <div className="folder-list" role="listbox" aria-label="子目录列表">
            {loading && !data ? (
              <div className="folder-list-empty">正在读取目录…</div>
            ) : filteredEntries.length === 0 ? (
              <div className="folder-list-empty">
                {filterText.trim()
                  ? `没有匹配「${filterText.trim()}」的子文件夹`
                  : "当前目录没有子文件夹，可直接选择当前目录"}
              </div>
            ) : (
              filteredEntries.map((entry) => {
                const isSelected = selectedPath === entry.path;
                return (
                  <div
                    key={entry.path}
                    role="option"
                    aria-selected={isSelected}
                    className={`folder-list-row${isSelected ? " is-selected" : ""}`}
                    onClick={() => setSelectedPath((prev) => (prev === entry.path ? null : entry.path))}
                    onDoubleClick={() => {
                      if (!loading && !scanning) {
                        void loadDir(entry.path);
                      }
                    }}
                  >
                    <span className="folder-row-main">
                      {entry.isGitRepo ? (
                        <FolderGit2 size={15} className="folder-row-icon is-git" />
                      ) : (
                        <Folder size={15} className="folder-row-icon" />
                      )}
                      <span className="folder-row-name">{entry.name}</span>
                    </span>
                    <span className="folder-row-meta">
                      {entry.isGitRepo && <span className="folder-badge is-git">Git</span>}
                      {entry.projectKind && (
                        <span className="folder-badge">{PROJECT_KIND_LABELS[entry.projectKind]}</span>
                      )}
                      <button
                        type="button"
                        className="btn-icon folder-enter-btn"
                        title={`进入 ${entry.name}`}
                        aria-label={`进入 ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!loading && !scanning) {
                            void loadDir(entry.path);
                          }
                        }}
                      >
                        <ChevronRight size={14} />
                      </button>
                    </span>
                  </div>
                );
              })
            )}
          </div>

          {data?.truncated && (
            <div className="folder-truncated-hint">仅展示前 300 个子目录，请缩小范围或使用筛选框。</div>
          )}
        </div>

        <footer className="folder-modal-foot">
          <div className="folder-target-preview" title={targetPath}>
            <span>目标目录：</span>
            <code>{targetPath || "-"}</code>
          </div>
          <div className="folder-foot-actions">
            <button type="button" className="btn btn-sm" onClick={onClose} disabled={scanning}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={scanning || !targetPath}
              onClick={() => targetPath && void onSelect(targetPath)}
            >
              {confirmLabel}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
