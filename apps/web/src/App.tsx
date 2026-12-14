import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { aggregateSessionChanges, type ChatAttachment, type ChatChannel, type SessionPhase } from "@thought-tour/shared";
import { useWorkbench, type ActorRunMode } from "./hooks/useWorkbench.js";
import { TopBar } from "./components/TopBar.js";
import type { ChangesOverviewTab } from "./components/ChangesOverviewModal.js";
import { GuideDock, type GuidePopover } from "./components/GuideDock.js";
import type { FileDiscoveryState } from "./components/CodeViewer.js";
import type { ChatLayoutMode } from "./components/ChatPanel.js";
import { NextStepDirectionBar, ToolResultPanel } from "./components/ToolResultPanel.js";
import { DockWorkspace, type DockPaneDescriptor } from "./components/DockWorkspace.js";
import { IntentPanel } from "./features/intent/IntentPanel.js";
import { buildExplorationGraph, type ExplorationRevealScope } from "./lib/explorationGraph.js";
import { useGraphSteps } from "./lib/graphSession.js";
import { createCodeAttachment, mergeAttachments } from "./lib/chatAttachments.js";
import { lazyWithReload } from "./lib/lazyWithReload.js";
import {
  analyzeStepContractBridge,
  getNextStepDirection,
  type CodeHoverTarget
} from "./lib/stepPresentation.js";
import { hasPane, type WorkbenchPaneId } from "./lib/workbenchLayout.js";
import {
  desktopSyncWindowTheme,
  isDesktopApp,
  resolveDesktopPlatform
} from "./lib/desktopBridge.js";
import { runSharedTransition } from "./lib/sharedTransitions.js";
import { OverlayHost } from "./shell/OverlayHost.js";
import { useOverlayManager } from "./shell/useOverlayManager.js";
import { type AskSelectionPayload, useVsCodeBridge } from "./shell/useVsCodeBridge.js";
import { useWorkbenchLayout } from "./shell/useWorkbenchLayout.js";

const LazyCodeViewer = lazyWithReload(() =>
  import("./components/CodeViewer.js").then((m) => ({ default: m.CodeViewer }))
);
const LazyChatPanel = lazyWithReload(() =>
  import("./components/ChatPanel.js").then((m) => ({ default: m.ChatPanel }))
);
const LazyCodeGraphView = lazyWithReload(() =>
  import("./components/CodeGraphView.js").then((m) => ({ default: m.CodeGraphView }))
);
const LazyChangesOverviewModal = lazyWithReload(() =>
  import("./components/ChangesOverviewModal.js").then((m) => ({ default: m.ChangesOverviewModal }))
);
const LazyForkSessionModal = lazyWithReload(() =>
  import("./components/ForkSessionModal.js").then((m) => ({ default: m.ForkSessionModal }))
);
const LazyFolderBrowserModal = lazyWithReload(() =>
  import("./components/FolderBrowserModal.js").then((m) => ({ default: m.FolderBrowserModal }))
);
const LazyQuickJumpModal = lazyWithReload(() =>
  import("./components/QuickJumpModal.js").then((m) => ({ default: m.QuickJumpModal }))
);
const LazyReviewQueueDrawer = lazyWithReload(() =>
  import("./components/ReviewQueueDrawer.js").then((m) => ({ default: m.ReviewQueueDrawer }))
);

const MAX_STEPS_STORAGE_KEY = "thought-tour:actor-max-steps";

function loadActorMaxSteps(): number {
  try {
    const raw = Number(window.localStorage.getItem(MAX_STEPS_STORAGE_KEY));
    if (raw === 16 || raw === 32 || raw === 60) return raw;
  } catch {
    // Ignore storage access errors.
  }
  return 16;
}

export function App() {
  const embedParams = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const isVsCodeEmbed = params.get("embed") === "vscode";
    const surfaceParam = params.get("surface");
    const isLiquidGlass =
      !isVsCodeEmbed &&
      (surfaceParam === "liquid-glass" ||
        window.__THOUGHT_TOUR_SURFACE__ === "liquid-glass" ||
        document.documentElement.dataset.surface === "liquid-glass");
    const platform = resolveDesktopPlatform(window.location.search);
    const themeParam = params.get("theme");
    const initialTheme: "dark" | "light" =
      themeParam === "light" || themeParam === "dark"
        ? themeParam
        : isLiquidGlass &&
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark";
    return { isVsCodeEmbed, isLiquidGlass, platform, initialTheme };
  }, []);

  const wb = useWorkbench({ isVsCodeEmbed: embedParams.isVsCodeEmbed });
  const sessionSteps = wb.session?.steps;
  const changesSummary = useMemo(() => sessionSteps ? aggregateSessionChanges(sessionSteps) : null, [sessionSteps]);
  const [theme, setTheme] = useState<"dark" | "light">(embedParams.initialTheme);
  const [runMode, setRunMode] = useState<ActorRunMode>("auto");
  const [actorMaxSteps, setActorMaxSteps] = useState<number>(loadActorMaxSteps);
  const [guidePopover, setGuidePopover] = useState<GuidePopover>("none");
  const [pinBlast, setPinBlast] = useState(false);
  const [guideCollapsed, setGuideCollapsed] = useState(false);
  const [graphRevealScope, setGraphRevealScope] = useState<ExplorationRevealScope>("built");

  const [chatMode, setChatMode] = useState<ChatLayoutMode>("tabs");
  const [chatTab, setChatTab] = useState<ChatChannel>("actor");
  const [chatFocusTrigger, setChatFocusTrigger] = useState(0);
  const [actorAttachments, setActorAttachments] = useState<ChatAttachment[]>([]);
  const [narratorAttachments, setNarratorAttachments] = useState<ChatAttachment[]>([]);
  const [hoverTarget, setHoverTarget] = useState<CodeHoverTarget | null>(null);
  const [pinnedTarget, setPinnedTarget] = useState<CodeHoverTarget | null>(null);
  const [forkDraft, setForkDraft] = useState<{ stepIndex: number; defaultGuidance?: string } | null>(null);
  const [changesOverviewTab, setChangesOverviewTab] = useState<ChangesOverviewTab | null>(null);
  const [folderBrowser, setFolderBrowser] = useState<{ initialDir?: string; notice?: string } | null>(null);
  const [quickJumpOpen, setQuickJumpOpen] = useState(false);
  const [reviewQueueOpen, setReviewQueueOpen] = useState(false);
  const [htmlDropActive, setHtmlDropActive] = useState(false);
  const htmlImportInputRef = useRef<HTMLInputElement | null>(null);
  const htmlDragDepthRef = useRef(0);
  const codePaneRef = useRef<HTMLDivElement | null>(null);
  const onPaneDockedRef = useRef<(pane: WorkbenchPaneId) => void>(() => {});

  const layoutCtrl = useWorkbenchLayout({
    isVsCodeEmbed: embedParams.isVsCodeEmbed,
    onPaneDocked: (pane) => onPaneDockedRef.current(pane)
  });

  const overlays = useOverlayManager({
    maximizedPane: layoutCtrl.maximizedPane,
    onClearMaximized: layoutCtrl.clearMaximized
  });
  onPaneDockedRef.current = overlays.handlePaneDocked;

  const inspectRef = useRef(wb.inspectFile);
  inspectRef.current = wb.inspectFile;
  const sendNarratorRef = useRef(wb.sendNarratorMessage);
  sendNarratorRef.current = wb.sendNarratorMessage;
  const activeStepRef = useRef(wb.activeStep);
  activeStepRef.current = wb.activeStep;

  const chatDocked = layoutCtrl.visiblePanes.includes("chat");
  const intentDocked = layoutCtrl.visiblePanes.includes("intent");
  const toolDocked = layoutCtrl.visiblePanes.includes("tool");

  useEffect(() => {
    try {
      window.localStorage.setItem(MAX_STEPS_STORAGE_KEY, String(actorMaxSteps));
    } catch {
      // Ignore storage errors.
    }
  }, [actorMaxSteps]);

  useEffect(() => {
    setHoverTarget(null);
    setPinnedTarget(null);
  }, [wb.activeStep?.id]);

  // Preserve layout & sizes across session/window switches; reset only ephemeral popovers.
  useEffect(() => {
    setGuidePopover("none");
    setPinBlast(false);
    setForkDraft(null);
    setChangesOverviewTab(null);
    setQuickJumpOpen(false);
    setReviewQueueOpen(false);
  }, [wb.session?.id, wb.windowId]);

  // Global Ctrl+K / Cmd+K quick-jump palette shortcut
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setQuickJumpOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    setFolderBrowser(null);
    setActorAttachments([]);
    setNarratorAttachments([]);
    setHoverTarget(null);
    setPinnedTarget(null);
  }, [wb.windowId]);

  useEffect(() => {
    if (embedParams.isVsCodeEmbed) return;
    const repoName = wb.graph?.repoName;
    const sessionTitle = wb.session?.title?.trim();
    if (repoName && sessionTitle) {
      const clipped = sessionTitle.length > 30 ? `${sessionTitle.slice(0, 29)}…` : sessionTitle;
      document.title = `${repoName} · ${clipped} · ThoughtTour`;
    } else if (repoName) {
      document.title = `${repoName} · ThoughtTour`;
    } else {
      document.title = "ThoughtTour";
    }
  }, [embedParams.isVsCodeEmbed, wb.graph?.repoName, wb.session?.title]);

  const intentVisible = intentDocked || overlays.activeDrawer === "intent";
  const fetchSavedRef = useRef(wb.fetchSavedSessions);
  fetchSavedRef.current = wb.fetchSavedSessions;
  useEffect(() => {
    if (intentVisible && wb.session?.id) {
      void fetchSavedRef.current();
    }
  }, [intentVisible, wb.session?.id]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    void desktopSyncWindowTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (embedParams.isLiquidGlass) {
      document.documentElement.setAttribute("data-surface", "liquid-glass");
      if (embedParams.platform !== "other") {
        document.documentElement.setAttribute("data-platform", embedParams.platform);
      } else {
        document.documentElement.removeAttribute("data-platform");
      }
    } else {
      document.documentElement.removeAttribute("data-surface");
      document.documentElement.removeAttribute("data-platform");
    }
  }, [embedParams.isLiquidGlass, embedParams.platform]);

  const openChat = useCallback(
    (tab: ChatChannel) => {
      setChatTab(tab);
      if (hasPane(layoutCtrl.layout, "chat")) {
        layoutCtrl.ensurePaneDocked("chat");
        if (layoutCtrl.maximizedPane && layoutCtrl.maximizedPane !== "chat") {
          layoutCtrl.setMaximizedPane("chat");
        }
      } else {
        overlays.openDrawer("chat");
      }
    },
    [layoutCtrl, overlays]
  );

  const askSelection = useCallback(
    (payload: AskSelectionPayload) => {
      const { relPath, startLine, endLine, selectedText, customPrompt } = payload;
      openChat("narrator");
      setChatFocusTrigger((n) => n + 1);
      if (relPath) {
        inspectRef.current(relPath, startLine);
      }

      const rangeLabel =
        startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}–${endLine} 行`;
      const question =
        customPrompt?.trim() ||
        `请结合当前探索路线，解释 \`${relPath || "当前文件"}\` ${rangeLabel}这段选区代码在架构中的作用与设计意图：\n\`\`\`\n${selectedText.slice(0, 1200)}\n\`\`\``;
      void sendNarratorRef.current(question, {
        stepIndex: activeStepRef.current?.index,
        relPath: relPath || undefined,
        focusLine: startLine
      });
    },
    [openChat]
  );

  const addChatAttachments = useCallback(
    (target: ChatChannel, incoming: readonly ChatAttachment[], shouldOpenChat = false) => {
      if (!incoming.length) return;
      if (target === "actor") {
        setActorAttachments((prev) => mergeAttachments(prev, incoming).next);
      } else {
        setNarratorAttachments((prev) => mergeAttachments(prev, incoming).next);
      }
      if (shouldOpenChat) {
        openChat(target);
        setChatFocusTrigger((n) => n + 1);
      }
    },
    [openChat]
  );

  const removeChatAttachment = useCallback((target: ChatChannel, attachmentId: string) => {
    if (target === "actor") {
      setActorAttachments((prev) => prev.filter((item) => item.id !== attachmentId));
    } else {
      setNarratorAttachments((prev) => prev.filter((item) => item.id !== attachmentId));
    }
  }, []);

  const { focusCodeLocation, openCodeDiff, requestVsCodeLeftContext, requestVsCodePickAttachments } = useVsCodeBridge({
    isVsCodeEmbed: embedParams.isVsCodeEmbed,
    vscodeClients: wb.clients.vscode,
    hoverTarget,
    pinnedTarget,
    codePaneRef,
    inspectFile: wb.inspectFile,
    sendEditorFocus: wb.sendEditorFocus,
    onSetTheme: setTheme,
    onAskSelection: askSelection,
    onAttachFiles: (target, attachments, _prompt, shouldOpenChat) => {
      addChatAttachments(target, attachments, shouldOpenChat !== false);
    },
    onOpenDrawer: overlays.openDrawer
  });

  const knownFiles = useMemo(() => {
    const set = new Set<string>();
    for (const f of wb.workspaceFiles) set.add(f.relPath);
    for (const node of wb.graph?.nodes ?? []) set.add(node.id);
    for (const step of wb.session?.steps ?? []) {
      if (step.primaryFile) set.add(step.primaryFile);
      for (const f of step.targetFiles) set.add(f);
    }
    return set;
  }, [wb.graph?.nodes, wb.session?.steps, wb.workspaceFiles]);

  const fileRoleSteps = useGraphSteps(wb.session, "trail");
  const fileRoleSessionId = wb.session?.id;
  const fileRoleRepoRoot = wb.session?.repoRoot;
  const fileRoleActiveStep = wb.session?.activeStepIndex ?? -1;
  const fileRolePhases = wb.session?.dossier?.phases;
  const fileRolePivots = wb.session?.dossier?.structuredPivots;
  const discoveredRoles = useMemo(() => {
    const map = new Map<string, FileDiscoveryState>();
    const { nodes } = buildExplorationGraph(wb.graph, fileRoleSessionId && fileRoleRepoRoot !== undefined && fileRoleSteps
      ? { repoRoot: fileRoleRepoRoot, activeStepIndex: fileRoleActiveStep, steps: fileRoleSteps,
        dossier: fileRolePhases ? { phases: fileRolePhases, structuredPivots: fileRolePivots } : undefined }
      : null, {
      showBlast: false,
      showCandidates: true
    });
    for (const node of nodes) {
      map.set(node.file, node.active ? "active" : node.kind);
    }
    return map;
  }, [wb.graph, fileRoleSessionId, fileRoleRepoRoot, fileRoleActiveStep, fileRoleSteps, fileRolePhases, fileRolePivots]);

  const hasChatActivity = Boolean(
    (wb.session?.actorMessages?.length ?? 0) > 0 ||
      (wb.session?.narratorMessages?.length ?? 0) > 0 ||
      wb.runningTask ||
      wb.sendingActor ||
      wb.sendingNarrator
  );

  const handleInspectFile = useCallback(
    (relPath: string, line?: number, endLine?: number) => {
      setPinnedTarget(null);
      focusCodeLocation(relPath, line, endLine);
    },
    [focusCodeLocation]
  );

  const handlePinTarget = useCallback(
    (target: CodeHoverTarget) => {
      setPinnedTarget(target);
      focusCodeLocation(target.file, target.line, target.endLine ?? target.line, target.term);
    },
    [focusCodeLocation]
  );

  const handleSendActorFromOutside = async (prompt: string) => {
    openChat("actor");
    await wb.sendActorMessage(prompt, runMode, { maxSteps: actorMaxSteps });
  };

  const handleContinueExplore = useCallback(
    (area: string, suggestedFiles?: string[]) => {
      const filesHint = suggestedFiles?.length
        ? `（可先看 ${suggestedFiles.slice(0, 3).join("、")}）`
        : "";
      const prompt = `继续探索之前尚未覆盖的模块 ${area}${filesHint}，说明它与已读路径之间的调用/数据流连接。`;
      openChat("actor");
      void wb.sendActorMessage(prompt, runMode, { reset: false, maxSteps: actorMaxSteps });
    },
    [actorMaxSteps, openChat, runMode, wb]
  );

  const handleSendActor = useCallback(
    async (question: string, reset?: boolean, attachments?: ChatAttachment[]) => {
      if (attachments?.length) {
        setActorAttachments([]);
      }
      await wb.sendActorMessage(question, runMode, {
        reset,
        maxSteps: actorMaxSteps,
        attachments
      });
    },
    [actorMaxSteps, runMode, wb]
  );

  const handleSendNarrator = useCallback(
    async (question: string, skillId?: string, attachments?: ChatAttachment[]) => {
      openChat("narrator");
      if (attachments?.length) {
        setNarratorAttachments([]);
      }
      await wb.sendNarratorMessage(question, {
        skillId,
        stepIndex: wb.activeStep?.index,
        relPath: wb.activeFileToDisplay ?? undefined,
        focusLine:
          wb.inspectedLine ??
          (wb.activeFileToDisplay === wb.activeStep?.primaryFile
            ? wb.activeStep?.focusRange?.startLine
            : undefined),
        attachments
      });
    },
    [openChat, wb]
  );

  const handleSendLeftToNarrator = useCallback(
    (payload?: { relPath: string; startLine?: number; endLine?: number; text?: string }) => {
      if (payload?.relPath) {
        const attachment = createCodeAttachment({
          relPath: payload.relPath,
          startLine: payload.startLine,
          endLine: payload.endLine,
          textContent: payload.text,
          source: "left-pane"
        });
        addChatAttachments("narrator", [attachment], true);
        return;
      }
      if (embedParams.isVsCodeEmbed && requestVsCodeLeftContext("narrator")) {
        openChat("narrator");
        setChatFocusTrigger((n) => n + 1);
        return;
      }
      if (wb.activeFileToDisplay) {
        const currentText =
          wb.fileContent?.relPath === wb.activeFileToDisplay ? wb.fileContent.content : undefined;
        const attachment = createCodeAttachment({
          relPath: wb.activeFileToDisplay,
          textContent: currentText,
          source: "left-pane"
        });
        addChatAttachments("narrator", [attachment], true);
      }
    },
    [
      addChatAttachments,
      embedParams.isVsCodeEmbed,
      openChat,
      requestVsCodeLeftContext,
      wb.activeFileToDisplay,
      wb.fileContent
    ]
  );

  const handleSendDiffToChat = useCallback(
    (channel: ChatChannel, payload: { label: string; relPath?: string; diffText: string }) => {
      const attachment: ChatAttachment = {
        id: `diff-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        kind: "file",
        name: payload.label,
        mimeType: "text/x-diff",
        size: payload.diffText.length,
        textContent: payload.diffText,
        ...(payload.relPath ? { relPath: payload.relPath } : {}),
        source: "workspace"
      };
      setChangesOverviewTab(null);
      addChatAttachments(channel, [attachment], true);
    },
    [addChatAttachments]
  );

  const handleAskStep = useCallback(() => {
    openChat("narrator");
    setChatFocusTrigger((n) => n + 1);
  }, [openChat]);

  const handleFocusStage = useCallback(
    (phase: SessionPhase) => {
      setGraphRevealScope("phase");
      layoutCtrl.ensurePaneDocked("graph");
      void wb.selectStep(phase.startStep);
    },
    [layoutCtrl, wb]
  );

  const handleAnalyzeStage = useCallback(
    (phase: SessionPhase) => {
      openChat("narrator");
      setChatFocusTrigger((n) => n + 1);
      const rangeText =
        phase.endStep > phase.startStep
          ? `第 #${phase.startStep + 1}–#${phase.endStep + 1} 步`
          : `第 #${phase.startStep + 1} 步`;
      const modHint = phase.dominantModule ? `，核心模块为 ${phase.dominantModule}` : "";
      const fileHint = phase.keyFiles?.length
        ? `，重点文件包括 ${phase.keyFiles.map((f) => `\`${f}\``).join("、")}`
        : "";
      const prompt = `请专题复盘阶段「${phase.title}」（${rangeText}${modHint}${fileHint}）：说明模型在这一阶段想验证或解决什么子问题、中途是否发生思路转折，以及沉淀出的关键代码结论。`;
      void wb.sendNarratorMessage(prompt, {
        stepIndex: phase.startStep,
        relPath: phase.keyFiles?.[0]
      });
    },
    [openChat, wb]
  );

  const handleToggleChat = useCallback(() => {
    if (chatDocked) layoutCtrl.togglePane("chat");
    else overlays.toggleDrawer("chat");
  }, [chatDocked, layoutCtrl, overlays]);

  const handleToggleIntent = useCallback(() => {
    if (intentDocked) layoutCtrl.togglePane("intent");
    else overlays.toggleDrawer("intent");
  }, [intentDocked, layoutCtrl, overlays]);

  const handleOpenIntentOverlay = useCallback(() => {
    if (intentDocked) layoutCtrl.ensurePaneDocked("intent");
    else overlays.openDrawer("intent");
  }, [intentDocked, layoutCtrl, overlays]);

  const handleToggleToolResult = useCallback(() => {
    if (toolDocked) layoutCtrl.togglePane("tool");
    else overlays.toggleDrawer("tool");
  }, [layoutCtrl, overlays, toolDocked]);

  const handleDockFromDrawer = useCallback(
    (pane: WorkbenchPaneId) => {
      runSharedTransition(
        () => {
          overlays.closeDrawer();
          layoutCtrl.ensurePaneDocked(pane);
        },
        { kind: "layout" }
      );
    },
    [layoutCtrl, overlays]
  );

  const handleOpenForkModal = useCallback((stepIndex: number, defaultGuidance?: string) => {
    setGuidePopover("none");
    setForkDraft({ stepIndex, defaultGuidance });
  }, []);

  const handleToggleTheme = useCallback(() => {
    runSharedTransition(
      () => {
        setTheme((t) => (t === "dark" ? "light" : "dark"));
      },
      { kind: "theme" }
    );
  }, []);

  const handleOpenQuickJump = useCallback(() => {
    setQuickJumpOpen(true);
  }, []);

  const handleCloseQuickJump = useCallback(() => {
    setQuickJumpOpen(false);
  }, []);

  const handleOpenReviewQueue = useCallback(() => {
    setReviewQueueOpen(true);
  }, []);

  const handleExportInteractiveHtml = useCallback(
    (targetSession: NonNullable<typeof wb.session>) => wb.exportInteractiveHtml(targetSession, theme),
    [theme, wb.exportInteractiveHtml]
  );

  const handleOpenChangesOverview = useCallback((initialTab?: ChangesOverviewTab) => {
    setChangesOverviewTab(initialTab ?? "git");
  }, []);

  const handleOpenFolderBrowser = useCallback((initialDir?: string, notice?: string) => {
    setFolderBrowser({ initialDir, notice });
  }, []);

  useEffect(() => {
    const onOpenFolder = () => {
      setFolderBrowser({ initialDir: wb.graph?.repoRoot });
    };
    const onImportHtmlPrompt = () => {
      htmlImportInputRef.current?.click();
    };
    window.addEventListener("thought-tour:open-folder-picker", onOpenFolder);
    window.addEventListener("thought-tour:import-html-prompt", onImportHtmlPrompt);
    return () => {
      window.removeEventListener("thought-tour:open-folder-picker", onOpenFolder);
      window.removeEventListener("thought-tour:import-html-prompt", onImportHtmlPrompt);
    };
  }, [wb.graph?.repoRoot]);

  useEffect(() => {
    if (!isDesktopApp() || embedParams.platform !== "windows") return;
    const onDesktopShortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
      );
      if (isEditable) return;
      const key = event.key.toLowerCase();
      if (key === "o" && !event.shiftKey) {
        event.preventDefault();
        void wb.pickRepo(wb.graph?.repoRoot).then((picked) => {
          if (picked.path) {
            void wb.scanRepo(picked.path);
          } else if (picked.fallbackRequired) {
            setFolderBrowser({ initialDir: wb.graph?.repoRoot, notice: picked.reason });
          }
        });
      } else if (key === "o" && event.shiftKey) {
        event.preventDefault();
        htmlImportInputRef.current?.click();
      } else if (key === "n" && event.shiftKey) {
        event.preventDefault();
        void wb.createWindow({ openMode: "popup" });
      }
    };
    window.addEventListener("keydown", onDesktopShortcut);
    return () => window.removeEventListener("keydown", onDesktopShortcut);
  }, [embedParams.platform, wb.createWindow, wb.graph?.repoRoot, wb.pickRepo, wb.scanRepo]);

  const isHtmlFileDrag = useCallback((dt: DataTransfer | null): boolean => {
    if (!dt || !dt.types.includes("Files")) return false;
    if (dt.items && dt.items.length > 0) {
      return Array.from(dt.items).some(
        (item) => item.kind === "file" && (item.type === "text/html" || item.type === "")
      );
    }
    return true;
  }, []);

  const handleOpenHandoffDrawer = useCallback(() => overlays.openDrawer("handoff"), [overlays]);
  const handleOpenDshDrawer = useCallback(() => overlays.openDrawer("dsh"), [overlays]);
  const handleOpenConfigDrawer = useCallback(() => overlays.openDrawer("config"), [overlays]);
  const handleToggleGuideCollapse = useCallback(() => setGuideCollapsed((v) => !v), []);
  const handleTogglePinBlast = useCallback(() => setPinBlast((v) => !v), []);
  const handleCloseChatPane = useCallback(() => layoutCtrl.togglePane("chat"), [layoutCtrl]);
  const handleSelectStepVoid = useCallback(
    (index: number) => {
      void wb.selectStep(index);
    },
    [wb.selectStep]
  );
  const handleCodeSelectStep = useCallback(
    (index: number) => {
      void wb.selectStep(index, wb.activeFileToDisplay ?? undefined);
    },
    [wb.activeFileToDisplay, wb.selectStep]
  );
  const handleSyncSessionVoid = useCallback(
    (action: "sync" | "pause" | "watch") => {
      void wb.syncSession(action);
    },
    [wb.syncSession]
  );
  const handleClearSessionVoid = useCallback(() => {
    void wb.clearSession();
  }, [wb.clearSession]);
  const handleQuickTaskVoid = useCallback(
    (task: string) => {
      void handleSendActorFromOutside(task);
    },
    [handleSendActorFromOutside]
  );
  const handleTopBarSendNarrator = useCallback(
    (q: string) => handleSendNarrator(q),
    [handleSendNarrator]
  );
  const handleSendLeftToNarratorDefault = useCallback(
    () => handleSendLeftToNarrator(),
    [handleSendLeftToNarrator]
  );
  const handleSendToNarratorFromCode = useCallback(
    (payload: { relPath: string; startLine?: number; endLine?: number; text?: string }) =>
      handleSendLeftToNarrator(payload),
    [handleSendLeftToNarrator]
  );
  const handleChatAnalyzeSession = useCallback(
    (skillId?: string, forceLlm?: boolean) => wb.analyzeSession(skillId, forceLlm),
    [wb.analyzeSession]
  );

  const revealChangesCodePane = () => {
    layoutCtrl.ensurePaneDocked("code");
    if (layoutCtrl.maximizedPane && layoutCtrl.maximizedPane !== "code") layoutCtrl.clearMaximized();
  };

  const hasToolResult = Boolean(
    wb.activeStep &&
      (wb.activeStep.actionKind !== "read" ||
        wb.activeStep.toolOutputPreview ||
        wb.activeStep.searchHits?.length ||
        wb.activeStep.targetFiles.length)
  );
  const nextDirection = useMemo(
    () => getNextStepDirection(wb.session, wb.session?.activeStepIndex ?? -1),
    [wb.session]
  );
  const contractBridge = useMemo(
    () => analyzeStepContractBridge(wb.session, wb.activeStep, wb.graph),
    [wb.activeStep, wb.graph, wb.session]
  );
  const isStreaming =
    wb.runningTask || wb.session?.status === "running" || wb.session?.status === "watching";
  const reviewAnnotations = useMemo(
    () => wb.session?.reviewAnnotations ?? [],
    [wb.session?.reviewAnnotations]
  );
  const unresolvedReviewCount = useMemo(
    () => reviewAnnotations.filter((item) => !item.resolved).length,
    [reviewAnnotations]
  );

  const renderPane = useCallback(
    (pane: WorkbenchPaneId): DockPaneDescriptor => {
      switch (pane) {
        case "code":
          return {
            title: "源码视图",
            meta:
              wb.activeFileToDisplay ||
              (wb.graph ? `${wb.workspaceFiles.length} 文件` : "未选择目录"),
            content: (
              <div className="dock-code-stack" ref={codePaneRef}>
                <div className="dock-code-viewer">
                  <Suspense fallback={<div className="dock-empty-pane">正在加载源码模块…</div>}>
                    <LazyCodeViewer
                      graph={wb.graph}
                      workspaceFiles={wb.workspaceFiles}
                      discoveredRoles={discoveredRoles}
                      session={wb.session}
                      activeStep={wb.activeStep}
                      fileContent={wb.fileContent}
                      loadingFile={wb.loadingFile}
                      displayedFile={wb.activeFileToDisplay}
                      inspectedLine={wb.inspectedLine}
                      hoverTarget={hoverTarget}
                      pinnedTarget={pinnedTarget}
                      hasToolResult={hasToolResult}
                      toolResultOpen={toolDocked || overlays.activeDrawer === "tool"}
                      onToggleToolResult={handleToggleToolResult}
                      onSelectFile={handleInspectFile}
                      onResetToStepFile={wb.resetInspectedFile}
                      onSelectStep={handleCodeSelectStep}
                      onAskSelection={askSelection}
                      onSendToNarrator={handleSendToNarratorFromCode}
                      reviewAnnotations={reviewAnnotations}
                      onAddReviewAnnotation={wb.addReviewAnnotation}
                      onOpenReviewQueue={handleOpenReviewQueue}
                    />
                  </Suspense>
                </div>
                {wb.activeStep && (
                  <NextStepDirectionBar
                    session={wb.session}
                    activeStep={wb.activeStep}
                    nextDirection={nextDirection}
                    usedSymbols={contractBridge?.usedInNext.map((s) => s.name)}
                    isStreaming={isStreaming}
                    onSelectStep={handleSelectStepVoid}
                  />
                )}
              </div>
            )
          };

        case "guide":
          return {
            title: "步骤精讲",
            meta: wb.session?.steps.length
              ? `${(wb.readingOrder.positionByStepIndex.get(wb.session.activeStepIndex ?? 0) ?? (wb.session.activeStepIndex ?? 0)) + 1}/${wb.session.steps.length}`
              : undefined,
            content: wb.activeStep ? (
              <GuideDock
                graph={wb.graph}
                knownFiles={knownFiles}
                displayedFile={wb.activeFileToDisplay}
                fileContent={wb.fileContent}
                activeHoverTarget={hoverTarget ?? pinnedTarget}
                session={wb.session}
                activeStep={wb.activeStep}
                stepOrderMode={wb.stepOrderMode}
                readingOrder={wb.readingOrder}
                reorderingReading={wb.reorderingReading}
                onChangeStepOrderMode={wb.setStepOrderMode}
                onReorderSessionForReading={wb.reorderSessionForReading}
                popover={guidePopover}
                pinBlast={pinBlast}
                collapsed={guideCollapsed}
                docked
                isVsCodeEmbed={embedParams.isVsCodeEmbed}
                hasToolResult={hasToolResult}
                toolResultOpen={toolDocked || overlays.activeDrawer === "tool"}
                onToggleCollapse={handleToggleGuideCollapse}
                onToggleToolResult={handleToggleToolResult}
                onOpenIntentOverlay={handleOpenIntentOverlay}
                onPrev={wb.prevStep}
                onNext={wb.nextStep}
                onSelect={handleSelectStepVoid}
                onToggleLiveFollow={wb.toggleLiveFollow}
                onSyncSession={handleSyncSessionVoid}
                onSetPopover={setGuidePopover}
                onTogglePin={handleTogglePinBlast}
                onRenarrate={wb.renarrateStep}
                onNarrateBatch={wb.narrateBatch}
                onCancelNarration={wb.cancelNarrationQueue}
                onRefreshDossier={wb.refreshDossier}
                onUnpinStepNote={wb.unpinStepNote}
                onInspectFile={handleInspectFile}
                onOpenNativeDiff={embedParams.isVsCodeEmbed ? openCodeDiff : undefined}
                onHoverTarget={setHoverTarget}
                onPinTarget={handlePinTarget}
                onAskStep={handleAskStep}
                onForkStep={handleOpenForkModal}
                onFocusStage={handleFocusStage}
                onAnalyzeStage={handleAnalyzeStage}
                onExportInteractiveHtml={handleExportInteractiveHtml}
              />
            ) : (
              <div className="dock-empty-pane">
                输入探索任务或在右上角导入本地 Agent 日志，步骤精讲与思路转折将在此同步呈现。
              </div>
            )
          };

        case "graph":
          return {
            title: "探索图谱",
            meta: wb.graph
              ? `${wb.graph.modules.length} 模块 · ${wb.graph.nodes.length} 节点`
              : undefined,
            content: (
              <Suspense fallback={<div className="dock-empty-pane">正在加载探索图谱…</div>}>
                <LazyCodeGraphView
                  graph={wb.graph}
                  session={wb.session}
                  displayedFile={wb.activeFileToDisplay}
                  lastStepFile={wb.lastStepFile}
                  showBlast={pinBlast || guidePopover === "context"}
                  isVsCodeEmbed={embedParams.isVsCodeEmbed}
                  revealScope={graphRevealScope}
                  onChangeRevealScope={setGraphRevealScope}
                  onSelectFile={handleInspectFile}
                  onSelectStep={handleSelectStepVoid}
                  onNextStep={wb.nextStep}
                  onQuickTask={handleQuickTaskVoid}
                  onStartOnboardingTour={() => {
                    void wb.createOnboardingTour().catch(() => undefined);
                  }}
                  creatingOnboardingTour={wb.creatingOnboardingTour}
                  onClearSession={handleClearSessionVoid}
                />
              </Suspense>
            )
          };

        case "intent":
          return {
            title: "意图与阶段",
            meta: wb.session?.dossier?.phases.length
              ? `${wb.session.dossier.phases.length} 阶段`
              : undefined,
            content: (
              <IntentPanel
                mode="panel"
                session={wb.session}
                analyzingDossier={wb.analyzingDossier}
                trajectoryDiff={wb.trajectoryDiff}
                loadingDiff={wb.loadingDiff}
                savedSessions={wb.savedSessions}
                onSelectStep={(index) => void wb.selectStep(index)}
                onInspectFile={handleInspectFile}
                onAnalyzeSession={(forceLlm) =>
                  void wb.analyzeSession(wb.session?.activeSkillId, forceLlm)
                }
                onContinueExplore={handleContinueExplore}
                onFocusStage={handleFocusStage}
                onAnalyzeStage={handleAnalyzeStage}
                onForkStep={handleOpenForkModal}
                onCompareSession={(compareToId) => {
                  if (wb.session?.id) {
                    void wb.fetchTrajectoryDiff(wb.session.id, compareToId);
                  }
                }}
                onLoadSavedSession={(sessionId) => {
                  void wb.loadSavedSession(sessionId);
                }}
              />
            )
          };

        case "chat":
          return {
            title: "双模型对话",
            meta: isStreaming ? "执行中" : undefined,
            content: (
              <Suspense fallback={<div className="dock-empty-pane">正在加载对话模块…</div>}>
                <LazyChatPanel
                  open
                  docked
                  mode={chatMode}
                  activeTab={chatTab}
                  focusTrigger={chatFocusTrigger}
                  session={wb.session}
                  activeStep={wb.activeStep}
                  displayedFile={wb.activeFileToDisplay}
                  inspectedLine={wb.inspectedLine}
                  knownFiles={knownFiles}
                  workspaceFiles={wb.workspaceFiles}
                  isVsCodeEmbed={embedParams.isVsCodeEmbed}
                  hasGraph={!!wb.graph}
                  actorModelName={wb.config?.actor.effectiveModel || wb.config?.actor.model}
                  narratorModelName={
                    wb.config?.narrator.enabled
                      ? wb.config.narrator.effectiveModel || wb.config.narrator.model
                      : "即时规则解说"
                  }
                  skills={wb.skills}
                  runningTask={wb.runningTask}
                  sendingActor={wb.sendingActor}
                  sendingNarrator={wb.sendingNarrator}
                  pendingNarratorQuestion={wb.pendingNarratorQuestion}
                  analyzingDossier={wb.analyzingDossier}
                  actorAttachments={actorAttachments}
                  narratorAttachments={narratorAttachments}
                  onChangeMode={setChatMode}
                  onChangeTab={setChatTab}
                  onClose={handleCloseChatPane}
                  onSendActor={handleSendActor}
                  onStopActor={wb.stopTask}
                  onSendNarrator={handleSendNarrator}
                  onAnalyzeSession={handleChatAnalyzeSession}
                  onPinStepNote={wb.pinStepNote}
                  onSelectStep={handleSelectStepVoid}
                  onInspectFile={handleInspectFile}
                  onResetSession={wb.clearSession}
                  onOpenHandoffDrawer={handleOpenHandoffDrawer}
                  onAddAttachments={addChatAttachments}
                  onRemoveAttachment={removeChatAttachment}
                  onSendLeftToNarrator={handleSendLeftToNarratorDefault}
                  onRequestVsCodePick={requestVsCodePickAttachments}
                />
              </Suspense>
            )
          };

        case "tool":
          return {
            title: "工具输出",
            meta: wb.activeStep?.toolName || wb.activeStep?.actionKind,
            content: wb.activeStep ? (
              <ToolResultPanel
                graph={wb.graph}
                session={wb.session}
                activeStep={wb.activeStep}
                displayedFile={wb.activeFileToDisplay}
                inspectedLine={wb.inspectedLine}
                layout="expanded"
                hideNextBar
                isStreaming={isStreaming}
                onInspectFile={handleInspectFile}
                onSelectStep={(index) => void wb.selectStep(index)}
                onChangeLayout={(next) => {
                  if (next === "collapsed") {
                    layoutCtrl.removeDockedPane("tool");
                  }
                }}
              />
            ) : (
              <div className="dock-empty-pane">
                选择任意探索步骤后可在此查看工具调用原始输出与检索命中列表。
              </div>
            )
          };
      }
    },
    [
      actorMaxSteps,
      askSelection,
      chatFocusTrigger,
      chatMode,
      chatTab,
      contractBridge?.usedInNext,
      discoveredRoles,
      embedParams.isVsCodeEmbed,
      graphRevealScope,
      guideCollapsed,
      guidePopover,
      handleAnalyzeStage,
      handleAskStep,
      handleContinueExplore,
      handleFocusStage,
      handleInspectFile,
      handleOpenForkModal,
      handleOpenIntentOverlay,
      handlePinTarget,
      handleSendNarrator,
      handleToggleToolResult,
      hasToolResult,
      hoverTarget,
      isStreaming,
      knownFiles,
      layoutCtrl,
      nextDirection,
      openCodeDiff,
      overlays.activeDrawer,
      pinBlast,
      pinnedTarget,
      runMode,
      toolDocked,
      actorAttachments,
      narratorAttachments,
      addChatAttachments,
      removeChatAttachment,
      handleSendActor,
      handleSendLeftToNarratorDefault,
      handleSendToNarratorFromCode,
      handleSelectStepVoid,
      handleCodeSelectStep,
      handleSyncSessionVoid,
      handleClearSessionVoid,
      handleQuickTaskVoid,
      handleToggleGuideCollapse,
      handleTogglePinBlast,
      handleCloseChatPane,
      handleOpenHandoffDrawer,
      handleOpenReviewQueue,
      handleExportInteractiveHtml,
      handleChatAnalyzeSession,
      requestVsCodePickAttachments,
      reviewAnnotations,
      wb
    ]
  );

  return (
    <div
      className={`app-stage${embedParams.isVsCodeEmbed ? " is-vscode-embed" : ""}`}
      onDragEnter={(e) => {
        if ((e.target as HTMLElement | null)?.closest(".chat-panel")) return;
        if (!isHtmlFileDrag(e.dataTransfer)) return;
        htmlDragDepthRef.current += 1;
        setHtmlDropActive(true);
      }}
      onDragOver={(e) => {
        if ((e.target as HTMLElement | null)?.closest(".chat-panel")) return;
        if (!isHtmlFileDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if ((e.target as HTMLElement | null)?.closest(".chat-panel")) return;
        if (!htmlDropActive) return;
        htmlDragDepthRef.current = Math.max(0, htmlDragDepthRef.current - 1);
        if (htmlDragDepthRef.current === 0) setHtmlDropActive(false);
      }}
      onDrop={(e) => {
        htmlDragDepthRef.current = 0;
        setHtmlDropActive(false);
        if ((e.target as HTMLElement | null)?.closest(".chat-panel")) return;
        const files = Array.from(e.dataTransfer?.files ?? []);
        const htmlFile = files.find((f) => /\.html?$/i.test(f.name) || f.type === "text/html");
        if (!htmlFile) return;
        e.preventDefault();
        void htmlFile
          .text()
          .then((html) => wb.importInteractiveHtml(html, htmlFile.name))
          .catch(() => undefined);
      }}
    >
      <input
        ref={htmlImportInputRef}
        type="file"
        accept=".html,.htm,text/html"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          void file
            .text()
            .then((html) => wb.importInteractiveHtml(html, file.name))
            .catch(() => undefined);
        }}
      />
      {htmlDropActive && (
        <div className="html-drop-overlay" aria-live="polite">
          <div className="html-drop-card">
            <strong>松开即可将静态 HTML 导览回导为动态会话</strong>
            <span>自动关联当前本地代码库，恢复迷雾图、完整源码、追问解说与 Review 批注</span>
          </div>
        </div>
      )}
      <TopBar
        windowId={wb.windowId}
        windows={wb.windows}
        onSwitchWindow={wb.switchWindow}
        onFocusWindow={wb.focusOrSwitchWindow}
        onPopoutWindow={wb.openWindowPopup}
        onCreateWindow={wb.createWindow}
        onCloseWindow={wb.closeWindow}
        graph={wb.graph}
        workspaceFileCount={wb.workspaceFiles.length}
        session={wb.session}
        changesSummary={changesSummary}
        onOpenChangesOverview={handleOpenChangesOverview}
        clients={wb.clients}
        scanning={wb.scanning}
        pickingRepo={wb.pickingRepo}
        runningTask={wb.runningTask}
        chatOpen={chatDocked || overlays.activeDrawer === "chat"}
        intentOpen={intentDocked || overlays.activeDrawer === "intent"}
        hasChatActivity={hasChatActivity}
        isVsCodeEmbed={embedParams.isVsCodeEmbed}
        theme={theme}
        presets={layoutCtrl.presets}
        visiblePanes={layoutCtrl.visiblePanes}
        availablePanes={layoutCtrl.availablePanes}
        canUndoLayout={layoutCtrl.canUndoLayout}
        customPresets={layoutCtrl.customPresets}
        onApplyPreset={layoutCtrl.handleApplyPreset}
        onTogglePane={layoutCtrl.togglePane}
        onResetLayout={layoutCtrl.handleResetLayout}
        onUndoLayout={layoutCtrl.handleUndoLayout}
        onSaveCustomPreset={layoutCtrl.handleSaveCustomPreset}
        onApplyCustomPreset={layoutCtrl.handleApplyCustomPreset}
        onDeleteCustomPreset={layoutCtrl.handleDeleteCustomPreset}
        onToggleTheme={handleToggleTheme}
        onPickRepo={wb.pickRepo}
        onOpenFolderBrowser={handleOpenFolderBrowser}
        onScanRepo={wb.scanRepo}
        onSendActor={handleSendActorFromOutside}
        onSendNarrator={handleTopBarSendNarrator}
        onStopTask={wb.stopTask}
        onToggleIntent={handleToggleIntent}
        onToggleChat={handleToggleChat}
        onOpenHandoffDrawer={handleOpenHandoffDrawer}
        onOpenDshDrawer={handleOpenDshDrawer}
        onOpenConfigDrawer={handleOpenConfigDrawer}
        onOpenQuickJump={handleOpenQuickJump}
        unresolvedReviewCount={unresolvedReviewCount}
        totalReviewCount={reviewAnnotations.length}
        onOpenReviewQueue={handleOpenReviewQueue}
        releaseUpdate={wb.releaseUpdate}
        onDismissReleaseUpdate={wb.dismissReleaseUpdate}
      />

      {wb.error && (
        <div className="error-toast" role="alert">
          <span>{wb.error}</span>
          <button
            type="button"
            className="btn-icon"
            onClick={() => wb.setError(null)}
            aria-label="关闭错误提示"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {!wb.error && wb.windowNotice && (
        <div className="info-toast" role="status" aria-live="polite">
          <span>{wb.windowNotice}</span>
          <button
            type="button"
            className="btn-icon"
            onClick={() => wb.setWindowNotice(null)}
            aria-label="关闭窗口提示"
          >
            <X size={13} />
          </button>
        </div>
      )}

      <main className={`workbench-dock-host${embedParams.isVsCodeEmbed ? " is-embed" : ""}`}>
        <DockWorkspace
          layout={layoutCtrl.layout}
          maximizedPane={layoutCtrl.maximizedPane}
          renderPane={renderPane}
          onResizeSplit={layoutCtrl.handleResizeSplit}
          onMovePane={layoutCtrl.handleMovePane}
          onActivateTab={layoutCtrl.handleActivateTab}
          onRemovePane={layoutCtrl.removeDockedPane}
          onToggleMaximize={layoutCtrl.toggleMaximize}
        />
      </main>

      <OverlayHost
        activeDrawer={overlays.activeDrawer}
        wb={wb}
        knownFiles={knownFiles}
        chatMode={chatMode}
        chatTab={chatTab}
        chatFocusTrigger={chatFocusTrigger}
        runMode={runMode}
        actorMaxSteps={actorMaxSteps}
        isStreaming={isStreaming}
        isVsCodeEmbed={embedParams.isVsCodeEmbed}
        theme={theme}
        actorAttachments={actorAttachments}
        narratorAttachments={narratorAttachments}
        onChangeChatMode={setChatMode}
        onChangeChatTab={setChatTab}
        onChangeRunMode={setRunMode}
        onChangeActorMaxSteps={setActorMaxSteps}
        onInspectFile={handleInspectFile}
        onSendActor={handleSendActor}
        onSendNarrator={handleSendNarrator}
        onAddAttachments={addChatAttachments}
        onRemoveAttachment={removeChatAttachment}
        onSendLeftToNarrator={() => handleSendLeftToNarrator()}
        onRequestVsCodePick={requestVsCodePickAttachments}
        onContinueExplore={handleContinueExplore}
        onFocusStage={handleFocusStage}
        onAnalyzeStage={handleAnalyzeStage}
        onForkStep={handleOpenForkModal}
        onDockFromDrawer={handleDockFromDrawer}
        onOpenHandoffDrawer={() => overlays.openDrawer("handoff")}
        onAfterHandoff={() => openChat("actor")}
        onClose={overlays.closeDrawer}
      />

      {changesOverviewTab && (wb.graph?.repoRoot || wb.session?.repoRoot) && (
        <Suspense fallback={null}>
          <LazyChangesOverviewModal
            key={`${wb.graph?.repoRoot ?? wb.session?.repoRoot ?? ""}:${wb.session?.id ?? "none"}:${changesOverviewTab}`}
            initialTab={changesOverviewTab}
            repoRoot={wb.graph?.repoRoot ?? wb.session?.repoRoot ?? ""}
            sessionId={wb.session?.id}
            summary={changesSummary}
            onClose={() => setChangesOverviewTab(null)}
            onSelectStep={(index, file) => {
              revealChangesCodePane();
              void wb.selectStep(index, file);
            }}
            onInspectFile={(file) => {
              revealChangesCodePane();
              handleInspectFile(file);
            }}
            onSendDiffToChat={handleSendDiffToChat}
            onCreateGitWalkthrough={async (payload) => {
              const created = await wb.createGitWalkthrough(payload);
              if (created) {
                setChangesOverviewTab(null);
              }
            }}
            creatingWalkthrough={wb.creatingGitWalkthrough}
          />
        </Suspense>
      )}

      {forkDraft && wb.session && (
        <Suspense fallback={null}>
          <LazyForkSessionModal
            open
            session={wb.session}
            initialStepIndex={forkDraft.stepIndex}
            defaultGuidance={forkDraft.defaultGuidance}
            actorModel={wb.config?.actor.effectiveModel || wb.config?.actor.model}
            defaultRunMode={runMode}
            defaultMaxSteps={actorMaxSteps}
            forking={wb.forking}
            onClose={() => setForkDraft(null)}
            onSubmit={async (options) => {
              try {
                await wb.forkSession(options);
                setForkDraft(null);
              } catch {
                // Error toast handled in useWorkbench
              }
            }}
          />
        </Suspense>
      )}

      {folderBrowser && (
        <Suspense fallback={null}>
          <LazyFolderBrowserModal
            open
            initialDir={folderBrowser.initialDir}
            notice={folderBrowser.notice}
            scanning={wb.scanning}
            onBrowse={wb.browseDirectory}
            onClose={() => setFolderBrowser(null)}
            onSelect={async (path) => {
              await wb.scanRepo(path);
              setFolderBrowser(null);
            }}
          />
        </Suspense>
      )}

      {quickJumpOpen && (
        <Suspense fallback={null}>
          <LazyQuickJumpModal
            open={quickJumpOpen}
            session={wb.session}
            graph={wb.graph}
            workspaceFiles={wb.workspaceFiles}
            onClose={handleCloseQuickJump}
            onSelectStep={handleSelectStepVoid}
            onSelectFile={handleInspectFile}
          />
        </Suspense>
      )}

      {reviewQueueOpen && (
        <Suspense fallback={null}>
          <LazyReviewQueueDrawer
            open={reviewQueueOpen}
            sessionTitle={wb.session?.title}
            annotations={reviewAnnotations}
            onClose={() => setReviewQueueOpen(false)}
            onJumpToLocation={(file, line) => {
              revealChangesCodePane();
              handleInspectFile(file, line);
              setReviewQueueOpen(false);
            }}
            onToggleResolved={wb.toggleReviewAnnotation}
            onDelete={wb.deleteReviewAnnotation}
            onReconcile={wb.graph ? wb.reconcileReviews : undefined}
            onResolveBatch={wb.resolveReviewBatch}
            onSubmitPrPendingReview={wb.graph || wb.session?.repoRoot ? wb.submitPrPendingReview : undefined}
            onDispatchFixPrompt={async (prompt) => {
              setReviewQueueOpen(false);
              openChat("actor");
              await handleSendActor(prompt, false);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
