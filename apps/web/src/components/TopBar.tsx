import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  FolderGit2,
  History,
  Moon,
  Play,
  SlidersHorizontal,
  Square,
  Sun
} from "lucide-react";
import type { ClientsStatus, CodeGraph, TourSession } from "@thought-tour/shared";

interface TopBarProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  clients: ClientsStatus;
  scanning: boolean;
  runningTask: boolean;
  runMode: "auto" | "open-cot-api" | "local-guided";
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onScanRepo: (repoRoot: string) => Promise<void>;
  onRunTask: (task: string, mode: "auto" | "open-cot-api" | "local-guided") => Promise<void>;
  onStopTask: () => Promise<void>;
  onOpenDshDrawer: () => void;
  onOpenConfigDrawer: () => void;
}

export function TopBar({
  graph,
  session,
  clients,
  scanning,
  runningTask,
  runMode,
  theme,
  onToggleTheme,
  onScanRepo,
  onRunTask,
  onStopTask,
  onOpenDshDrawer,
  onOpenConfigDrawer
}: TopBarProps) {
  const [repoOpen, setRepoOpen] = useState(false);
  const [repoInput, setRepoInput] = useState(graph?.repoRoot ?? "");
  const [taskInput, setTaskInput] = useState("");
  const repoWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (graph?.repoRoot) {
      setRepoInput(graph.repoRoot);
    }
  }, [graph?.repoRoot]);

  useEffect(() => {
    if (!repoOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (!repoWrapRef.current?.contains(e.target as Node)) {
        setRepoOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setRepoOpen(false);
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [repoOpen]);

  const handleScanSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = repoInput.trim();
    if (!trimmed || scanning) return;
    void onScanRepo(trimmed);
    setRepoOpen(false);
  };

  const handleTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = taskInput.trim();
    if (!trimmed || runningTask) return;
    void onRunTask(trimmed, runMode);
  };

  const isActiveSessionRunning =
    runningTask || session?.status === "running" || session?.status === "watching";

  return (
    <header className="topbar-float">
      {/* Left: Repo selector pill + anchored popover */}
      <div className="repo-pill-wrap" ref={repoWrapRef}>
        <button
          type="button"
          className="glass-pill repo-pill"
          onClick={() => setRepoOpen((v) => !v)}
          title={graph ? `${graph.repoRoot}（点击切换代码库）` : "选择本地代码库"}
        >
          <span className="repo-dot" />
          <span className="repo-name-text">{graph?.repoName ?? "选择代码库"}</span>
          <ChevronDown size={13} style={{ color: "var(--text-dim)" }} />
        </button>

        {repoOpen && (
          <div className="repo-popover" role="dialog" aria-label="切换本地代码库">
            <form className="repo-popover-form" onSubmit={handleScanSubmit}>
              <input
                className="input input-mono"
                value={repoInput}
                onChange={(e) => setRepoInput(e.target.value)}
                placeholder="输入本地代码库绝对路径…"
                autoFocus
                aria-label="代码库路径"
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={scanning || !repoInput.trim()}
              >
                <FolderGit2 size={13} />
                {scanning ? "扫描…" : "扫描"}
              </button>
            </form>
            {graph && (
              <div className="repo-popover-meta">
                {graph.nodes.length} 文件 · {graph.edges.length} 依赖边 ·{" "}
                {graph.modules.length} 模块
              </div>
            )}
          </div>
        )}
      </div>

      {/* Center: Single clean task prompt pill */}
      <form className="glass-pill task-pill" onSubmit={handleTaskSubmit}>
        <input
          className="task-input"
          value={taskInput}
          onChange={(e) => setTaskInput(e.target.value)}
          placeholder="输入任务，回车开始思维导读…"
          aria-label="导读任务"
        />
        {isActiveSessionRunning ? (
          <button
            type="button"
            className="btn btn-danger task-submit-btn"
            onClick={() => void onStopTask()}
            title="停止当前执行"
            aria-label="停止执行"
          >
            <Square size={11} />
          </button>
        ) : (
          <button
            type="submit"
            className="btn btn-primary task-submit-btn"
            disabled={!taskInput.trim() || !graph}
            title={!graph ? "请先选择代码库" : "开始思维导读 (Enter)"}
            aria-label="开始思维导读"
          >
            <Play size={11} />
          </button>
        )}
      </form>

      {/* Right: Minimal icon group (+ VS Code dot only when connected) */}
      <div className="glass-pill topbar-actions">
        {clients.vscode > 0 && (
          <span
            className="vscode-dot-badge"
            title={`VS Code 已联动 (${clients.vscode})`}
          >
            <span className="emerald-dot" />
            VS Code
          </span>
        )}
        <button
          type="button"
          className="btn-icon"
          onClick={onOpenDshDrawer}
          title="导入 DSH 会话"
          aria-label="导入 DSH 会话"
        >
          <History size={15} />
        </button>
        <button
          type="button"
          className="btn-icon"
          onClick={onOpenConfigDrawer}
          title="模型与设置"
          aria-label="模型与设置"
        >
          <SlidersHorizontal size={15} />
        </button>
        <button
          type="button"
          className="btn-icon"
          onClick={onToggleTheme}
          title="切换深/浅色主题"
          aria-label="切换深浅主题"
        >
          {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>
    </header>
  );
}
