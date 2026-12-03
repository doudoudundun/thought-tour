import { useEffect, useState, type FormEvent } from "react";
import {
  Cpu,
  FolderGit2,
  History,
  Moon,
  Play,
  PlugZap,
  SlidersHorizontal,
  Square,
  Sun
} from "lucide-react";
import type {
  ClientsStatus,
  CodeGraph,
  DualModelConfigSummary,
  TourSession
} from "@thought-tour/shared";

interface TopBarProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  config: DualModelConfigSummary | null;
  clients: ClientsStatus;
  wsConnected: boolean;
  scanning: boolean;
  runningTask: boolean;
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
  config,
  clients,
  wsConnected,
  scanning,
  runningTask,
  theme,
  onToggleTheme,
  onScanRepo,
  onRunTask,
  onStopTask,
  onOpenDshDrawer,
  onOpenConfigDrawer
}: TopBarProps) {
  const [repoInput, setRepoInput] = useState(graph?.repoRoot ?? "");
  const [taskInput, setTaskInput] = useState("");
  const [runMode, setRunMode] = useState<"auto" | "open-cot-api" | "local-guided">("auto");

  useEffect(() => {
    if (graph?.repoRoot) {
      setRepoInput(graph.repoRoot);
    }
  }, [graph?.repoRoot]);

  const handleScanSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = repoInput.trim();
    if (!trimmed || scanning) return;
    void onScanRepo(trimmed);
  };

  const handleTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = taskInput.trim();
    if (!trimmed || runningTask) return;
    void onRunTask(trimmed, runMode);
  };

  const isActiveSessionRunning =
    runningTask || session?.status === "running" || session?.status === "watching";

  const actorSummary = config?.actor;
  const narratorSummary = config?.narrator;

  return (
    <header className="panel topbar">
      <div className="topbar-row">
        <div className="brand-group">
          <div className="brand-mark">
            <span className="brand-pulse" />
            <span>ThoughtTour</span>
          </div>
          {graph && (
            <span className="badge" title={graph.repoRoot}>
              {graph.repoName} · {graph.nodes.length} 文件 / {graph.edges.length} 依赖边
            </span>
          )}
        </div>

        <form className="repo-form" onSubmit={handleScanSubmit}>
          <input
            className="input input-mono"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="输入本地代码库绝对路径…"
            aria-label="代码库路径"
          />
          <button
            type="submit"
            className="btn"
            disabled={scanning || !repoInput.trim()}
          >
            <FolderGit2 size={14} />
            {scanning ? "扫描中…" : "生成代码结构图"}
          </button>
        </form>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm" onClick={onOpenDshDrawer}>
            <History size={14} />
            导入 DSH 会话
          </button>

          <button type="button" className="btn btn-sm" onClick={onOpenConfigDrawer}>
            <SlidersHorizontal size={14} />
            模型与 DSH 凭证
          </button>

          {actorSummary && (
            <span
              className={`badge ${actorSummary.hasApiKey ? "badge-accent" : "badge-amber"}`}
              title={`主模型: ${actorSummary.model} | 解说插件: ${
                narratorSummary?.enabled ? narratorSummary.model : "已关闭"
              }`}
            >
              <Cpu size={12} />
              {actorSummary.source === "dsh" ? "DSH" : "API"} ·{" "}
              {actorSummary.model || "未选模型"}
            </span>
          )}

          <span
            className={`badge ${clients.vscode > 0 ? "badge-ok" : ""}`}
            title={
              wsConnected
                ? "WebSocket 已连接本地守护进程 ws://127.0.0.1:4318/ws"
                : "WebSocket 重连中…"
            }
          >
            <PlugZap size={12} />
            {clients.vscode > 0
              ? `VS Code 已联动 (${clients.vscode})`
              : "等待 VS Code 连接"}
          </span>

          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={onToggleTheme}
            title="切换深/浅色主题"
            aria-label="切换深浅色主题"
          >
            {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </div>

      <form className="task-form" onSubmit={handleTaskSubmit}>
        <div className="task-input-wrap">
          <input
            className="input"
            value={taskInput}
            onChange={(e) => setTaskInput(e.target.value)}
            placeholder="输入想让开源模型梳理或推演修改的任务（例：梳理请求入口到代码结构图生成的调用链路，并分析加缓存的影响面）…"
            aria-label="任务描述"
          />
        </div>

        <select
          className="select"
          value={runMode}
          onChange={(e) =>
            setRunMode(e.target.value as "auto" | "open-cot-api" | "local-guided")
          }
          aria-label="执行模式"
        >
          <option value="auto">自动（优先 DSH 凭证开放思维链）</option>
          <option value="open-cot-api">强制使用开放思维链 API</option>
          <option value="local-guided">本地图谱快速演练（零 Key）</option>
        </select>

        {isActiveSessionRunning ? (
          <button type="button" className="btn btn-danger" onClick={() => void onStopTask()}>
            <Square size={13} />
            停止执行
          </button>
        ) : (
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!taskInput.trim() || !graph}
          >
            <Play size={13} />
            开始思维导读
          </button>
        )}
      </form>
    </header>
  );
}
