import { memo, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AppWindow,
  ChevronDown,
  Compass,
  Copy,
  ExternalLink,
  FileDiff,
  FileUp,
  Flag,
  FolderGit2,
  FolderOpen,
  FolderTree,
  History,
  LayoutGrid,
  MessageSquare,
  Minus,
  Moon,
  Play,
  Plus,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Square,
  Sun,
  Undo2,
  X
} from "lucide-react";
import {
  desktopCloseWindow,
  desktopIsWindowMaximized,
  desktopMinimizeWindow,
  desktopToggleMaximizeWindow,
  shouldShowWindowsWindowControls
} from "../lib/desktopBridge.js";
import { useSharedPill } from "../lib/sharedTransitions.js";
import type {
  ChatChannel,
  ClientsStatus,
  CodeGraph,
  ReleaseCheckResponse,
  SessionChangeSummary,
  TourSession,
  WorkspaceWindowSummary
} from "@thought-tour/shared";
import type { ChangesOverviewTab } from "./ChangesOverviewModal.js";
import { DiffCounts } from "./UnifiedDiff.js";
import type { PickRepoResult } from "../hooks/useWorkbench.js";
import {
  WORKBENCH_PANE_LABELS,
  type CustomLayoutPreset,
  type WorkbenchLayoutPreset,
  type WorkbenchPaneId
} from "../lib/workbenchLayout.js";

interface TopBarProps {
  windowId?: string;
  windows?: WorkspaceWindowSummary[];
  onSwitchWindow?: (windowId: string) => void;
  onFocusWindow?: (windowId: string) => void;
  onPopoutWindow?: (windowId: string) => void;
  onCreateWindow?: (options?: { repoRoot?: string; openMode?: "popup" | "inplace" }) => Promise<unknown>;
  onCloseWindow?: (windowId: string) => Promise<void>;
  graph: CodeGraph | null;
  workspaceFileCount?: number;
  session: TourSession | null;
  changesSummary?: SessionChangeSummary | null;
  onOpenChangesOverview?: (initialTab?: ChangesOverviewTab) => void;
  clients: ClientsStatus;
  scanning: boolean;
  pickingRepo?: boolean;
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
  onPickRepo?: (initialDir?: string) => Promise<PickRepoResult>;
  onOpenFolderBrowser?: (initialDir?: string, notice?: string) => void;
  onScanRepo: (repoRoot: string) => Promise<void>;
  onSendActor: (task: string) => Promise<void>;
  onSendNarrator: (question: string) => Promise<void>;
  onStopTask: () => Promise<void>;
  onToggleIntent?: () => void;
  onToggleChat: () => void;
  onOpenHandoffDrawer?: () => void;
  onOpenDshDrawer: () => void;
  onOpenConfigDrawer: () => void;
  onOpenQuickJump?: () => void;
  unresolvedReviewCount?: number;
  totalReviewCount?: number;
  onOpenReviewQueue?: () => void;
  releaseUpdate?: ReleaseCheckResponse | null;
  onDismissReleaseUpdate?: () => void;
}

function IconTooltip({
  title,
  desc,
  align = "center"
}: {
  title: string;
  desc?: string;
  align?: "center" | "right";
}) {
  return (
    <span className={`icon-tooltip is-${align}`} role="tooltip">
      <strong>{title}</strong>
      {desc && <small>{desc}</small>}
    </span>
  );
}

export const TopBar = memo(function TopBar({
  windowId = "default",
  windows = [],
  onSwitchWindow,
  onFocusWindow,
  onPopoutWindow,
  onCreateWindow,
  onCloseWindow,
  graph,
  workspaceFileCount,
  session,
  changesSummary,
  onOpenChangesOverview,
  clients,
  scanning,
  pickingRepo = false,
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
  onPickRepo,
  onOpenFolderBrowser,
  onScanRepo,
  onSendActor,
  onSendNarrator,
  onStopTask,
  onToggleIntent,
  onToggleChat,
  onOpenHandoffDrawer,
  onOpenDshDrawer,
  onOpenConfigDrawer,
  onOpenQuickJump,
  unresolvedReviewCount = 0,
  totalReviewCount = 0,
  onOpenReviewQueue,
  releaseUpdate = null,
  onDismissReleaseUpdate
}: TopBarProps) {
  const [repoOpen, setRepoOpen] = useState(false);
  const [windowsOpen, setWindowsOpen] = useState(false);
  const [creatingWindow, setCreatingWindow] = useState(false);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [customPresetName, setCustomPresetName] = useState("");
  const [repoInput, setRepoInput] = useState(graph?.repoRoot ?? "");
  const [taskInput, setTaskInput] = useState("");
  const [promptTarget, setPromptTarget] = useState<ChatChannel>("actor");
  const [windowMaximized, setWindowMaximized] = useState(false);
  const showWindowsControls = !isVsCodeEmbed && shouldShowWindowsWindowControls();
  const targetPill = useSharedPill<HTMLDivElement>(promptTarget);
  const repoWrapRef = useRef<HTMLDivElement | null>(null);
  const repoTrigger = useRef<HTMLButtonElement>(null);
  const windowsWrapRef = useRef<HTMLDivElement | null>(null);
  const windowsTrigger = useRef<HTMLButtonElement>(null);
  const layoutWrapRef = useRef<HTMLDivElement | null>(null);
  const layoutTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setRepoInput(graph?.repoRoot ?? "");
  }, [graph?.repoRoot, windowId]);

  useEffect(() => {
    if (!showWindowsControls) return;
    let alive = true;
    const syncMaximized = () => {
      void desktopIsWindowMaximized().then((maximized) => {
        if (!alive) return;
        setWindowMaximized(maximized);
        if (maximized) {
          document.documentElement.setAttribute("data-window-maximized", "true");
        } else {
          document.documentElement.removeAttribute("data-window-maximized");
        }
      });
    };
    syncMaximized();
    window.addEventListener("resize", syncMaximized);
    window.addEventListener("focus", syncMaximized);
    return () => {
      alive = false;
      window.removeEventListener("resize", syncMaximized);
      window.removeEventListener("focus", syncMaximized);
      document.documentElement.removeAttribute("data-window-maximized");
    };
  }, [showWindowsControls]);

  useEffect(() => {
    if (!repoOpen || pickingRepo) return;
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
  }, [repoOpen, pickingRepo]);

  useEffect(() => {
    if (!windowsOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (!windowsWrapRef.current?.contains(e.target as Node)) {
        setWindowsOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setWindowsOpen(false);
        windowsTrigger.current?.focus();
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [windowsOpen]);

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

  const handleBrowseRepo = async () => {
    if (!onPickRepo || scanning || pickingRepo) return;
    const initialDir = repoInput.trim() || graph?.repoRoot;
    const picked = await onPickRepo(initialDir);
    if (picked.path) {
      setRepoInput(picked.path);
      setRepoOpen(false);
      await onScanRepo(picked.path);
      return;
    }
    if (picked.fallbackRequired && onOpenFolderBrowser) {
      setRepoOpen(false);
      onOpenFolderBrowser(initialDir, picked.reason);
    }
  };

  const handleScanSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = repoInput.trim();
    if (!trimmed || scanning || pickingRepo) return;
    void onScanRepo(trimmed);
    setRepoOpen(false);
  };

  const handleOpenRepoInNewWindow = async () => {
    if (!onCreateWindow || creatingWindow) return;
    const trimmed = repoInput.trim();
    setCreatingWindow(true);
    try {
      await onCreateWindow({
        ...(trimmed ? { repoRoot: trimmed } : {}),
        openMode: "popup"
      });
      setRepoOpen(false);
      setWindowsOpen(false);
    } finally {
      setCreatingWindow(false);
    }
  };

  const handleCreateBlankWindow = async () => {
    if (!onCreateWindow || creatingWindow) return;
    setCreatingWindow(true);
    try {
      await onCreateWindow({ openMode: "popup" });
      setWindowsOpen(false);
    } finally {
      setCreatingWindow(false);
    }
  };

  const otherActiveWindow = windows.some(
    (item) => item.id !== windowId && (item.sessionStatus === "running" || item.sessionStatus === "watching")
  );

  const isActiveSessionRunning =
    runningTask || session?.status === "running";

  const isMacPlatform =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const quickJumpShortcut = isMacPlatform ? "⌘K" : "Ctrl+K";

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
    <header
      className={`topbar${isVsCodeEmbed ? " is-embed" : ""}`}
      data-tauri-drag-region="deep"
    >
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
            <span className="repo-name-text">{scanning ? "扫描中…" : (graph?.repoName ?? "选择代码库")}</span>
            <ChevronDown size={13} />
          </button>

          {repoOpen && (
            <div className="repo-popover" role="dialog" aria-label="切换本地代码库" data-tauri-drag-region="false">
              {(onPickRepo || onOpenFolderBrowser) && (
                <div className="repo-popover-actions">
                  {onPickRepo && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm repo-browse-btn"
                      onClick={() => void handleBrowseRepo()}
                      disabled={scanning || pickingRepo}
                    >
                      <FolderOpen size={14} />
                      {pickingRepo ? "请在系统窗口中选择文件夹…" : "选择本地文件夹…"}
                    </button>
                  )}
                  {onOpenFolderBrowser && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setRepoOpen(false);
                        onOpenFolderBrowser(repoInput.trim() || graph?.repoRoot);
                      }}
                      disabled={scanning || pickingRepo}
                      title="打开应用内置本地目录浏览窗口"
                    >
                      <FolderTree size={13} />
                      浏览目录
                    </button>
                  )}
                </div>
              )}
              <div className="repo-popover-label">或手动输入路径</div>
              <form className="repo-popover-form" onSubmit={handleScanSubmit}>
                <input
                  className="input input-mono"
                  value={repoInput}
                  onChange={(e) => setRepoInput(e.target.value)}
                  placeholder="输入本地代码库路径…"
                  autoFocus
                  disabled={pickingRepo}
                  aria-label="代码库路径"
                />
                <button
                  type="submit"
                  className="btn btn-sm"
                  disabled={scanning || pickingRepo || !repoInput.trim()}
                >
                  <FolderGit2 size={13} />
                  {scanning ? "扫描…" : "扫描"}
                </button>
                {!isVsCodeEmbed && onCreateWindow && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={creatingWindow || pickingRepo || !repoInput.trim()}
                    onClick={() => void handleOpenRepoInNewWindow()}
                    title="在独立的新项目窗口中打开此路径"
                  >
                    <ExternalLink size={13} />
                    <span>新窗口</span>
                  </button>
                )}
              </form>
              {graph && (
                <>
                  <div className="repo-popover-path" title={graph.repoRoot}>
                    {graph.repoRoot}
                  </div>
                  <div className="repo-popover-meta">
                    {workspaceFileCount ?? graph.nodes.length} 工作区文件 · {graph.nodes.length} 代码图节点 ·{" "}
                    {graph.edges.length} 依赖边
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {!isVsCodeEmbed && onCreateWindow && (
          <div className="windows-pill-wrap" ref={windowsWrapRef}>
            <button
              type="button"
              ref={windowsTrigger}
              className={`header-pill windows-pill has-tooltip${windowsOpen ? " active is-tooltip-suppressed" : ""}${windows.length > 1 ? " has-multi" : ""}`}
              aria-expanded={windowsOpen}
              aria-haspopup="dialog"
              aria-label={`项目窗口管理，当前共 ${Math.max(1, windows.length)} 个窗口`}
              onClick={() => {
                setRepoOpen(false);
                setWindowsOpen((v) => !v);
              }}
            >
              <AppWindow size={13} />
              {windows.length > 1 && <span className="windows-count">{windows.length}</span>}
              {otherActiveWindow && <span className="windows-active-dot" aria-hidden="true" />}
              <IconTooltip
                title="多项目窗口"
                desc={
                  windows.length > 1
                    ? `当前共 ${windows.length} 个独立项目窗口，点击切换或弹出新窗口`
                    : "可拆出多个独立窗口并行查看不同代码库"
                }
                align="center"
              />
            </button>
            <button
              type="button"
              className="btn-icon windows-add-btn has-tooltip"
              disabled={creatingWindow}
              aria-label="新建独立项目窗口"
              onClick={() => void handleCreateBlankWindow()}
            >
              <Plus size={14} />
              <IconTooltip
                title="新建项目窗口"
                desc="在独立浏览器窗口中打开新工作台，互不干扰"
                align="center"
              />
            </button>

            {windowsOpen && (
              <div className="windows-popover" role="dialog" aria-label="已打开的项目窗口" data-tauri-drag-region="false">
                <div className="windows-popover-head">
                  <span>项目窗口 ({Math.max(1, windows.length)})</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={creatingWindow}
                    onClick={() => void handleCreateBlankWindow()}
                  >
                    <Plus size={12} />
                    <span>{creatingWindow ? "创建中…" : "新建独立窗口"}</span>
                  </button>
                </div>
                <div className="windows-popover-list">
                  {(windows.length
                    ? windows
                    : [
                        {
                          id: windowId,
                          repoRoot: graph?.repoRoot ?? null,
                          repoName: graph?.repoName ?? null,
                          sessionId: session?.id ?? null,
                          sessionTitle: session?.title ?? null,
                          sessionStatus: session?.status ?? null,
                          stepCount: session?.steps.length ?? 0,
                          clients,
                          updatedAt: new Date().toISOString(),
                          isDefault: windowId === "default"
                        }
                      ]
                  ).map((item) => {
                    const isCurrent = item.id === windowId;
                    const isLive = item.sessionStatus === "running" || item.sessionStatus === "watching";
                    const title = item.repoName || (item.isDefault ? "主窗口 · 未选仓库" : `新窗口 (${item.id})`);
                    const subtitle = item.sessionTitle
                      ? `${item.sessionTitle} · ${item.stepCount} 步`
                      : item.repoRoot
                        ? "已扫描仓库 · 空闲"
                        : "空白项目窗口";
                    return (
                      <div
                        key={item.id}
                        className={`window-row${isCurrent ? " is-current" : ""}`}
                      >
                        <button
                          type="button"
                          className="window-row-main"
                          onClick={() => {
                            setWindowsOpen(false);
                            if (isCurrent) return;
                            if (onSwitchWindow) onSwitchWindow(item.id);
                            else onFocusWindow?.(item.id);
                          }}
                          title={
                            isCurrent
                              ? item.repoRoot || title
                              : `点击在当前标签切换到「${title}」${item.repoRoot ? `（${item.repoRoot}）` : ""}`
                          }
                        >
                          <span
                            className={`window-row-dot${isLive ? " is-live" : isCurrent ? " is-current" : ""}`}
                            aria-hidden="true"
                          />
                          <span className="window-row-copy">
                            <span className="window-row-title">
                              <span>{title}</span>
                              {isCurrent && <span className="window-row-badge">当前</span>}
                              {isLive && <span className="window-row-badge is-live">{item.sessionStatus === "running" ? "执行中" : "跟读中"}</span>}
                            </span>
                            <span className="window-row-sub">{subtitle}</span>
                          </span>
                        </button>
                        <div className="window-row-actions">
                          {onPopoutWindow && !isCurrent && (
                            <button
                              type="button"
                              className="btn-icon window-row-action"
                              title="在独立浏览器窗口中打开"
                              aria-label={`在独立窗口打开 ${title}`}
                              onClick={() => {
                                setWindowsOpen(false);
                                onPopoutWindow(item.id);
                              }}
                            >
                              <ExternalLink size={12} />
                            </button>
                          )}
                          {onCloseWindow && !item.isDefault && (
                            <button
                              type="button"
                              className="btn-icon window-row-action is-danger"
                              title="关闭此项目窗口（已保存会话保留在磁盘）"
                              aria-label={`关闭窗口 ${title}`}
                              onClick={() => void onCloseWindow(item.id)}
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="windows-popover-foot">
                  点击项目行可在当前标签直接切换；点击右侧 ↗ 可在独立浏览器窗口打开。同一历史会话不会在两个服务端窗口重复加载。
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <form className="header-pill task-pill" onSubmit={handleTaskSubmit} data-tauri-drag-region="false">
        <div
          className="prompt-target-switch lg-shared-track"
          role="group"
          aria-label="输入目标模型"
          ref={targetPill.containerRef}
        >
          <span
            className={targetPill.indicatorClassName}
            style={targetPill.indicatorStyle}
            aria-hidden="true"
          />
          <button
            type="button"
            className={promptTarget === "actor" ? "active" : ""}
            data-shared-pill-active={promptTarget === "actor" ? "true" : undefined}
            onClick={() => setPromptTarget("actor")}
            title="发送给干活模型执行或继续探索"
          >
            干活
          </button>
          <button
            type="button"
            className={promptTarget === "narrator" ? "active" : ""}
            data-shared-pill-active={promptTarget === "narrator" ? "true" : undefined}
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
        <div className="topbar-context-group" data-tauri-drag-region="false">
        {onOpenQuickJump && (graph || session) && (
          <button
            type="button"
            className="topbar-quick-jump has-tooltip"
            aria-haspopup="dialog"
            aria-label={`全局快速跳转 (${quickJumpShortcut})`}
            onClick={onOpenQuickJump}
          >
            <Search size={13} />
            <kbd className="topbar-quick-jump-kbd">{quickJumpShortcut}</kbd>
            <IconTooltip
              title={`快速跳转 (${quickJumpShortcut})`}
              desc="一键搜索本会话的步骤、文件、符号与钉选笔记"
              align="center"
            />
          </button>
        )}
        {onOpenChangesOverview && graph?.repoRoot && (
          changesSummary && changesSummary.totalEditSteps > 0 ? (
            <button
              type="button"
              className="topbar-changes has-tooltip"
              aria-haspopup="dialog"
              aria-label={`改动总览与 Git Diff，${changesSummary.totalFiles} 个文件，新增 ${changesSummary.totalAdditions} 行，删除 ${changesSummary.totalDeletions} 行`}
              onClick={() => onOpenChangesOverview("steps")}
            >
              <FileDiff size={14} />
              <span>改动 / Git Diff<span className="topbar-changes-files"> · {changesSummary.totalFiles} 文件</span></span>
              <DiffCounts additions={changesSummary.totalAdditions} deletions={changesSummary.totalDeletions} />
              <IconTooltip
                title="改动总览 & Git Diff"
                desc="查看会话改动、工作区 Git Diff，并可一键交给工作/拆解模型处理"
                align="center"
              />
            </button>
          ) : (
            <button
              type="button"
              className="topbar-changes topbar-git-diff-btn has-tooltip"
              aria-haspopup="dialog"
              aria-label="查看当前仓库 Git Diff"
              onClick={() => onOpenChangesOverview("git")}
            >
              <FileDiff size={14} />
              <span>Git Diff</span>
              <IconTooltip
                title="工作区 Git Diff"
                desc="查看未提交、已暂存或分支 Diff，支持一键发给工作/拆解模型处理"
                align="center"
              />
            </button>
          )
        )}
        {!isVsCodeEmbed && clients.vscode > 0 && (
          <span
            className="vscode-dot-badge has-tooltip"
            tabIndex={0}
            role="status"
            aria-label={`VS Code 已联动 (${clients.vscode})`}
          >
            <span className="emerald-dot" />
            <IconTooltip
              title="VS Code 已联动"
              desc={`当前已连接 ${clients.vscode} 个 VS Code 窗口`}
              align="center"
            />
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
          const desc = phases.length > 0
            ? `阶段 ${displayIdx}/${phases.length}${curPhase?.title ? ` · ${curPhase.title}` : ""}，查看阶段拆分与意图`
            : "查看阶段拆分、假设账本与覆盖缺口";
          return (
            <button
              type="button"
              className={`topbar-intent-btn has-tooltip${intentOpen ? " active" : ""}`}
              onClick={onToggleIntent}
              aria-label="展开或收起阶段与意图总览"
              aria-pressed={intentOpen}
            >
              <Compass size={13} />
              <span className="topbar-intent-label">{label}</span>
              {hasAlerts && <span className="topbar-alert-dot" aria-hidden="true" />}
              <IconTooltip title="阶段与意图总览" desc={desc} align="center" />
            </button>
          );
        })()}
        </div>
        <div className="topbar-utility-group" data-tauri-drag-region="false">
        <button
          type="button"
          className={`btn-icon chat-toggle-btn has-tooltip${chatOpen ? " active" : ""}`}
          onClick={onToggleChat}
          aria-label="展开或收起双模型聊天面板"
          aria-pressed={chatOpen}
        >
          <MessageSquare size={15} />
          {hasChatActivity && !chatOpen && <i className="chat-unread-dot" />}
          <IconTooltip
            title="双模型对话"
            desc="展开或收起干活模型与拆解对话面板"
            align="center"
          />
        </button>
        {presets.length > 0 && (
          <div className="layout-popover-wrap" ref={layoutWrapRef}>
            <button
              type="button"
              ref={layoutTrigger}
              className={`btn-icon has-tooltip${layoutOpen ? " active is-tooltip-suppressed" : ""}`}
              onClick={() => setLayoutOpen((v) => !v)}
              aria-label="工作台布局与模块"
              aria-expanded={layoutOpen}
              aria-haspopup="dialog"
            >
              <LayoutGrid size={15} />
              <IconTooltip
                title="工作台布局"
                desc="切换分屏预设、显示或隐藏模块"
                align="center"
              />
            </button>
            {layoutOpen && (
              <div className="layout-popover" role="dialog" aria-label="模块化工作台布局设置" data-tauri-drag-region="false">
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
        {releaseUpdate?.hasUpdate && releaseUpdate.latestVersion && releaseUpdate.releaseUrl && (
          <div className="topbar-update-pill" role="status">
            <a
              href={releaseUpdate.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`发现 ThoughtTour 新版 v${releaseUpdate.latestVersion}（当前 v${releaseUpdate.currentVersion}），点击前往 GitHub Release 下载`}
            >
              新版 v{releaseUpdate.latestVersion}
            </a>
            {onDismissReleaseUpdate && (
              <button
                type="button"
                className="topbar-update-dismiss"
                onClick={onDismissReleaseUpdate}
                aria-label="忽略此版本提示"
                title="忽略此版本提示"
              >
                <X size={10} />
              </button>
            )}
          </div>
        )}
        {onOpenReviewQueue && totalReviewCount > 0 && (
          <button
            type="button"
            className={`topbar-review-btn has-tooltip${unresolvedReviewCount > 0 ? " has-pending" : ""}`}
            onClick={onOpenReviewQueue}
            aria-label={`Review 批注清单（待处理 ${unresolvedReviewCount}）`}
          >
            <Flag size={13} />
            <span>Review {unresolvedReviewCount > 0 ? unresolvedReviewCount : totalReviewCount}</span>
            <IconTooltip
              title="Review 批注与 Fix Prompt"
              desc={`待处理 ${unresolvedReviewCount} / 共 ${totalReviewCount} 条，一键生成修复指令`}
              align="right"
            />
          </button>
        )}
        {onOpenHandoffDrawer && (
          <button
            type="button"
            className="btn-icon has-tooltip"
            onClick={onOpenHandoffDrawer}
            aria-label="外部对话任务交接"
          >
            <FileUp size={15} />
            <IconTooltip
              title="外部对话任务交接"
              desc="导入历史对话文件，整理任务交给 Kimi / Agent"
              align="right"
            />
          </button>
        )}
        <button
          type="button"
          className="btn-icon has-tooltip"
          onClick={onOpenDshDrawer}
          aria-label="历史与日志导入"
        >
          <History size={15} />
          <IconTooltip
            title="历史与日志导入"
            desc="查看已保存导览或导入本地 Agent 日志"
            align="right"
          />
        </button>
        <button
          type="button"
          className="btn-icon has-tooltip"
          onClick={onOpenConfigDrawer}
          aria-label="模型与通道配置"
        >
          <SlidersHorizontal size={15} />
          <IconTooltip
            title="模型与通道配置"
            desc="配置 ACP Agent、API 通道与解说模型"
            align="right"
          />
        </button>
        {!isVsCodeEmbed && (
          <button
            type="button"
            className="btn-icon has-tooltip"
            onClick={onToggleTheme}
            aria-label="切换深/浅色主题"
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            <IconTooltip
              title="切换深/浅色主题"
              desc={theme === "dark" ? "当前为深色模式，点击切换浅色" : "当前为浅色模式，点击切换深色"}
              align="right"
            />
          </button>
        )}
        </div>
        {showWindowsControls && (
          <div className="topbar-win-controls" role="group" aria-label="窗口控制" data-tauri-drag-region="false">
            <button
              type="button"
              className="win-ctrl-btn"
              onClick={() => void desktopMinimizeWindow()}
              aria-label="最小化窗口"
              title="最小化"
            >
              <Minus size={13} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="win-ctrl-btn"
              onClick={() => {
                void desktopToggleMaximizeWindow().then(() =>
                  desktopIsWindowMaximized().then((maximized) => {
                    setWindowMaximized(maximized);
                    if (maximized) {
                      document.documentElement.setAttribute("data-window-maximized", "true");
                    } else {
                      document.documentElement.removeAttribute("data-window-maximized");
                    }
                  })
                );
              }}
              aria-label={windowMaximized ? "还原窗口" : "最大化窗口"}
              title={windowMaximized ? "向下还原" : "最大化"}
            >
              {windowMaximized ? <Copy size={11} strokeWidth={1.8} /> : <Square size={11} strokeWidth={1.8} />}
            </button>
            <button
              type="button"
              className="win-ctrl-btn is-close"
              onClick={() => void desktopCloseWindow()}
              aria-label="关闭窗口"
              title="关闭"
            >
              <X size={13} strokeWidth={1.9} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
});
