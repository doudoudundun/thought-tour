import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  FolderGit2,
  History,
  MessageSquare,
  Moon,
  Play,
  Send,
  SlidersHorizontal,
  Square,
  Sun
} from "lucide-react";
import type { ChatChannel, ClientsStatus, CodeGraph, TourSession } from "@thought-tour/shared";

interface TopBarProps {
  graph: CodeGraph | null;
  workspaceFileCount?: number;
  session: TourSession | null;
  clients: ClientsStatus;
  scanning: boolean;
  runningTask: boolean;
  chatOpen: boolean;
  hasChatActivity: boolean;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onScanRepo: (repoRoot: string) => Promise<void>;
  onSendActor: (task: string) => Promise<void>;
  onSendNarrator: (question: string) => Promise<void>;
  onStopTask: () => Promise<void>;
  onToggleChat: () => void;
  onOpenDshDrawer: () => void;
  onOpenConfigDrawer: () => void;
}

export function TopBar({
  graph,
  workspaceFileCount,
  session,
  clients,
  scanning,
  runningTask,
  chatOpen,
  hasChatActivity,
  theme,
  onToggleTheme,
  onScanRepo,
  onSendActor,
  onSendNarrator,
  onStopTask,
  onToggleChat,
  onOpenDshDrawer,
  onOpenConfigDrawer
}: TopBarProps) {
  const [repoOpen, setRepoOpen] = useState(false);
  const [repoInput, setRepoInput] = useState(graph?.repoRoot ?? "");
  const [taskInput, setTaskInput] = useState("");
  const [promptTarget, setPromptTarget] = useState<ChatChannel>("actor");
  const repoWrapRef = useRef<HTMLDivElement | null>(null);
  const repoTrigger = useRef<HTMLButtonElement>(null);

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
        e.stopPropagation();
        setRepoOpen(false);
        repoTrigger.current?.focus();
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

  const isActiveSessionRunning =
    runningTask || session?.status === "running" || session?.status === "watching";

  const handleTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = taskInput.trim();
    if (!trimmed || !graph) return;
    if (promptTarget === "actor") {
      if (isActiveSessionRunning) return;
      setTaskInput("");
      void onSendActor(trimmed);
    } else {
      setTaskInput("");
      void onSendNarrator(trimmed);
    }
  };

  return (
    <header className="topbar">
      <div className="repo-pill-wrap" ref={repoWrapRef}>
        <button
          type="button"
          className="header-pill repo-pill"
          ref={repoTrigger}
          aria-expanded={repoOpen}
          aria-haspopup="dialog"
          onClick={() => setRepoOpen((v) => !v)}
          title={graph ? `${graph.repoRoot}（点击切换代码库）` : "选择本地代码库"}
        >
          <FolderGit2 size={15} />
          <span className="repo-name-text">{graph?.repoName ?? "选择代码库"}</span>
          <ChevronDown size={13} />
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
                {workspaceFileCount ?? graph.nodes.length} 工作区文件 · {graph.nodes.length} 代码图节点 ·{" "}
                {graph.edges.length} 依赖边
              </div>
            )}
          </div>
        )}
      </div>

      <form className="header-pill task-pill" onSubmit={handleTaskSubmit}>
        <div className="prompt-target-switch" role="group" aria-label="输入目标模型">
          <button
            type="button"
            className={promptTarget === "actor" ? "active" : ""}
            onClick={() => setPromptTarget("actor")}
            title="发送给干活模型执行或继续探索"
          >
            干活
          </button>
          <button
            type="button"
            className={promptTarget === "narrator" ? "active" : ""}
            onClick={() => setPromptTarget("narrator")}
            title="直接向拆解对话模型提问"
          >
            拆解
          </button>
        </div>

        <input
          className="task-input"
          value={taskInput}
          onChange={(e) => setTaskInput(e.target.value)}
          placeholder={
            promptTarget === "actor"
              ? "输入任务，回车让干活模型探索…"
              : "问拆解助手：模型在干什么 / 这段代码作用…"
          }
          aria-label={promptTarget === "actor" ? "导读任务" : "向拆解助手提问"}
        />
        {promptTarget === "actor" && isActiveSessionRunning ? (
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
            title={
              !graph
                ? "请先选择代码库"
                : promptTarget === "actor"
                  ? "发送给干活模型 (Enter)"
                  : "发送给拆解助手 (Enter)"
            }
            aria-label={promptTarget === "actor" ? "开始思维导读" : "提问拆解助手"}
          >
            {promptTarget === "actor" ? <Play size={11} /> : <Send size={11} />}
          </button>
        )}
      </form>

      <div className="topbar-actions">
        {clients.vscode > 0 && (
          <span
            className="vscode-dot-badge"
            title={`VS Code 已联动 (${clients.vscode})`}
            role="status"
            aria-label={`VS Code 已联动 (${clients.vscode})`}
          >
            <span className="emerald-dot" />
          </span>
        )}
        <button
          type="button"
          className={`btn-icon chat-toggle-btn${chatOpen ? " active" : ""}`}
          onClick={onToggleChat}
          title="展开或收起双模型聊天面板"
          aria-label="展开或收起对话面板"
          aria-pressed={chatOpen}
        >
          <MessageSquare size={15} />
          {hasChatActivity && !chatOpen && <i className="chat-unread-dot" />}
        </button>
        <button
          type="button"
          className="btn-icon"
          onClick={onOpenDshDrawer}
          title="历史导览与 DSH 会话"
          aria-label="历史导览与 DSH 会话"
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
