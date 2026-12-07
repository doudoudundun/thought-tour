import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ChevronDown,
  Compass,
  FolderGit2,
  History,
  LayoutGrid,
  MessageSquare,
  Moon,
  Play,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Square,
  Sun,
  Undo2,
  X
} from "lucide-react";
import type { ChatChannel, ClientsStatus, CodeGraph, TourSession } from "@thought-tour/shared";
import {
  WORKBENCH_PANE_LABELS,
  type CustomLayoutPreset,
  type WorkbenchLayoutPreset,
  type WorkbenchPaneId
} from "../lib/workbenchLayout.js";

interface TopBarProps {
  graph: CodeGraph | null;
  workspaceFileCount?: number;
  session: TourSession | null;
  clients: ClientsStatus;
  scanning: boolean;
  runningTask: boolean;
  chatOpen: boolean;
  intentOpen?: boolean;
  hasChatActivity: boolean;
  isVsCodeEmbed?: boolean;
  theme: "dark" | "light";
  presets?: WorkbenchLayoutPreset[];
  visiblePanes?: WorkbenchPaneId[];
  availablePanes?: WorkbenchPaneId[];
  canUndoLayout?: boolean;
  customPresets?: CustomLayoutPreset[];
  onApplyPreset?: (preset: WorkbenchLayoutPreset) => void;
  onTogglePane?: (pane: WorkbenchPaneId) => void;
  onResetLayout?: () => void;
  onUndoLayout?: () => void;
  onSaveCustomPreset?: (label: string) => void;
  onApplyCustomPreset?: (preset: CustomLayoutPreset) => void;
  onDeleteCustomPreset?: (id: string) => void;
  onToggleTheme: () => void;
  onScanRepo: (repoRoot: string) => Promise<void>;
  onSendActor: (task: string) => Promise<void>;
  onSendNarrator: (question: string) => Promise<void>;
  onStopTask: () => Promise<void>;
  onToggleIntent?: () => void;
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
  intentOpen = false,
  hasChatActivity,
  isVsCodeEmbed = false,
  theme,
  presets = [],
  visiblePanes = [],
  availablePanes = [],
  canUndoLayout = false,
  customPresets = [],
  onApplyPreset,
  onTogglePane,
  onResetLayout,
  onUndoLayout,
  onSaveCustomPreset,
  onApplyCustomPreset,
  onDeleteCustomPreset,
  onToggleTheme,
  onScanRepo,
  onSendActor,
  onSendNarrator,
  onStopTask,
  onToggleIntent,
  onToggleChat,
  onOpenDshDrawer,
  onOpenConfigDrawer
}: TopBarProps) {
  const [repoOpen, setRepoOpen] = useState(false);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [customPresetName, setCustomPresetName] = useState("");
  const [repoInput, setRepoInput] = useState(graph?.repoRoot ?? "");
  const [taskInput, setTaskInput] = useState("");
  const [promptTarget, setPromptTarget] = useState<ChatChannel>("actor");
  const repoWrapRef = useRef<HTMLDivElement | null>(null);
  const repoTrigger = useRef<HTMLButtonElement>(null);
  const layoutWrapRef = useRef<HTMLDivElement | null>(null);
  const layoutTrigger = useRef<HTMLButtonElement>(null);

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

  useEffect(() => {
    if (!layoutOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (!layoutWrapRef.current?.contains(e.target as Node)) {
        setLayoutOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLayoutOpen(false);
        layoutTrigger.current?.focus();
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [layoutOpen]);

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
    <header className={`topbar${isVsCodeEmbed ? " is-embed" : ""}`}>
      <div className="topbar-left" ref={repoWrapRef}>
        {!isVsCodeEmbed && (
          <>
            <span className="topbar-brand">ThoughtTour</span>
            <span className="topbar-brand-sep" aria-hidden="true">/</span>
          </>
        )}
        <div className="repo-pill-wrap">
          <button
            type="button"
            className="header-pill repo-pill"
            ref={repoTrigger}
            aria-expanded={repoOpen}
            aria-haspopup="dialog"
            onClick={() => setRepoOpen((v) => !v)}
            title={graph ? `${graph.repoRoot}（点击切换代码库）` : "选择本地代码库"}
          >
            <FolderGit2 size={14} />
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
            isVsCodeEmbed
              ? promptTarget === "actor"
                ? "输入任务，让干活模型探索…"
                : "向拆解助手提问…"
              : promptTarget === "actor"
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
            {promptTarget === "actor" ? <Play size={12} /> : <Send size={12} />}
          </button>
        )}
      </form>

      <div className="topbar-actions">
        {!isVsCodeEmbed && clients.vscode > 0 && (
          <span
            className="vscode-dot-badge"
            title={`VS Code 已联动 (${clients.vscode})`}
            role="status"
            aria-label={`VS Code 已联动 (${clients.vscode})`}
          >
            <span className="emerald-dot" />
          </span>
        )}
        {session && session.steps.length > 0 && onToggleIntent && (() => {
          const phases = session.dossier?.phases ?? [];
          const activeIdx = session.activeStepIndex ?? 0;
          const curIdx = phases.findIndex((p) => activeIdx >= p.startStep && activeIdx <= p.endStep);
          const displayIdx = Math.max(1, (curIdx >= 0 ? curIdx : 0) + 1);
          const hasAlerts = Boolean(
            (session.dossier?.structuredPivots?.length ?? session.dossier?.pivots.length ?? 0) > 0 ||
              (session.dossier?.coverageGaps?.length ?? 0) > 0
          );
          const curPhase = phases[curIdx >= 0 ? curIdx : 0];
          const label = phases.length > 0 ? `阶段 ${displayIdx}/${phases.length}` : "意图";
          const title = phases.length > 0
            ? `阶段 ${displayIdx}/${phases.length}${curPhase?.title ? ` · ${curPhase.title}` : ""}（查看阶段与意图总览）`
            : "查看阶段拆分、假设账本与覆盖缺口";
          return (
            <button
              type="button"
              className={`topbar-intent-btn${intentOpen ? " active" : ""}`}
              onClick={onToggleIntent}
              title={title}
              aria-label="展开或收起阶段与意图总览"
              aria-pressed={intentOpen}
            >
              <Compass size={13} />
              <span className="topbar-intent-label">{label}</span>
              {hasAlerts && <span className="topbar-alert-dot" aria-hidden="true" />}
            </button>
          );
        })()}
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
        {presets.length > 0 && (
          <div className="layout-popover-wrap" ref={layoutWrapRef}>
            <button
              type="button"
              ref={layoutTrigger}
              className={`btn-icon${layoutOpen ? " active" : ""}`}
              onClick={() => setLayoutOpen((v) => !v)}
              title="布局预设与模块化分屏"
              aria-label="布局与模块"
              aria-expanded={layoutOpen}
              aria-haspopup="dialog"
            >
              <LayoutGrid size={15} />
            </button>
            {layoutOpen && (
              <div className="layout-popover" role="dialog" aria-label="模块化工作台布局设置">
                <div className="layout-popover-head">
                  <span>模块化布局</span>
                  <div className="layout-popover-head-actions">
                    {onUndoLayout && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={!canUndoLayout}
                        onClick={() => onUndoLayout()}
                        title="撤销上一次布局改动 (Alt+Shift+Z)"
                      >
                        <Undo2 size={11} />
                        <span>撤销</span>
                      </button>
                    )}
                    {onResetLayout && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => {
                          onResetLayout();
                          setLayoutOpen(false);
                        }}
                      >
                        <RotateCcw size={11} />
                        <span>恢复默认</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="layout-popover-section">
                  <div className="layout-popover-label">分屏预设</div>
                  <div className="layout-preset-grid">
                    {presets.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="layout-preset-btn"
                        title={preset.description}
                        onClick={() => {
                          onApplyPreset?.(preset);
                          setLayoutOpen(false);
                        }}
                      >
                        <strong>{preset.label}</strong>
                        <small>{preset.description}</small>
                      </button>
                    ))}
                  </div>
                </div>

                {(onSaveCustomPreset || customPresets.length > 0) && (
                  <div className="layout-popover-section">
                    <div className="layout-popover-label">自定义布局</div>
                    {onSaveCustomPreset && (
                      <form
                        className="layout-custom-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = customPresetName.trim();
                          if (!trimmed) return;
                          onSaveCustomPreset(trimmed);
                          setCustomPresetName("");
                        }}
                      >
                        <input
                          type="text"
                          className="input layout-custom-input"
                          maxLength={20}
                          value={customPresetName}
                          onChange={(e) => setCustomPresetName(e.target.value)}
                          placeholder="保存当前布局名称…"
                          aria-label="自定义布局名称"
                        />
                        <button
                          type="submit"
                          className="btn btn-sm"
                          disabled={!customPresetName.trim()}
                        >
                          保存
                        </button>
                      </form>
                    )}
                    {customPresets.length > 0 && (
                      <div className="layout-custom-list">
                        {customPresets.map((cp) => (
                          <div key={cp.id} className="layout-custom-chip">
                            <button
                              type="button"
                              className="layout-custom-apply"
                              onClick={() => {
                                onApplyCustomPreset?.(cp);
                                setLayoutOpen(false);
                              }}
                              title={`应用自定义布局「${cp.label}」`}
                            >
                              {cp.label}
                            </button>
                            {onDeleteCustomPreset && (
                              <button
                                type="button"
                                className="layout-custom-del"
                                onClick={() => onDeleteCustomPreset(cp.id)}
                                aria-label={`删除布局 ${cp.label}`}
                                title="删除此布局"
                              >
                                <X size={10} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="layout-popover-section">
                  <div className="layout-popover-label">显示模块</div>
                  <div className="layout-pane-toggle-grid">
                    {availablePanes.map((pane) => {
                      const active = visiblePanes.includes(pane);
                      const disableHide = active && visiblePanes.length <= 1;
                      return (
                        <button
                          key={pane}
                          type="button"
                          disabled={disableHide}
                          className={`layout-pane-chip${active ? " active" : ""}`}
                          aria-pressed={active}
                          onClick={() => onTogglePane?.(pane)}
                        >
                          {WORKBENCH_PANE_LABELS[pane]}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <p className="layout-popover-hint">
                  按住模块顶栏或标签拖至边缘可分屏停靠，拖至中心可合并为标签页，拖动分隔线可自由缩放（Alt+Shift+1–5 切预设，Alt+Shift+Z 撤销）。
                </p>
              </div>
            )}
          </div>
        )}
        <button
          type="button"
          className="btn-icon"
          onClick={onOpenDshDrawer}
          title="历史导览与 Agent 对话导入"
          aria-label="历史导览与 Agent 对话导入"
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
        {!isVsCodeEmbed && (
          <button
            type="button"
            className="btn-icon"
            onClick={onToggleTheme}
            title="切换深/浅色主题"
            aria-label="切换深浅主题"
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        )}
      </div>
    </header>
  );
}
