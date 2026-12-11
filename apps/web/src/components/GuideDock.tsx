import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  BookOpen,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  Eye,
  FileCode2,
  Flame,
  GitBranch,
  Layers,
  MessageSquare,
  Pause,
  PencilLine,
  Play,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Waypoints,
  X
} from "lucide-react";
import type {
  CodeGraph,
  FileContentResponse,
  SessionPhase,
  StepActionKind,
  TourSession,
  TourStep
} from "@thought-tour/shared";
import { GuidePopovers, type GuidePopover } from "../features/guide/GuidePopovers.js";
import { GuideStepBody } from "../features/guide/GuideStepBody.js";
import { isStepNavigationKey } from "../lib/workbenchNavigation.js";
import {
  buildStageModel,
  cleanStepTitle,
  STEP_RENDER_BATCH,
  type StepFilterKind
} from "../features/guide/guideStageModel.js";
import {
  buildReadingOrder,
  type ReadingOrderModel,
  type StepOrderMode
} from "../lib/readingOrder.js";
import {
  analyzeStepContractBridge,
  buildFallbackNextStepUsage,
  computeImportantFileMap,
  describeStepAction,
  extractExcludedStepFiles,
  extractStepEvidence,
  extractStepPitfalls,
  formatScannablePoints,
  getHighlightedStepFiles,
  getNextStepLink,
  getPriorStepAnchor,
  parseGlobFiles,
  sanitizeDiscardedHypothesis,
  tokenizeRichHighlights,
  type CodeHoverTarget
} from "../lib/stepPresentation.js";

export type { GuidePopover } from "../features/guide/GuidePopovers.js";

const AUTOPLAY_SPEEDS = [
  { label: "2s", ms: 2000 },
  { label: "3.5s", ms: 3500 },
  { label: "5s", ms: 5000 }
] as const;

interface GuideDockProps {
  graph?: CodeGraph | null;
  knownFiles?: Set<string> | string[];
  displayedFile?: string | null;
  fileContent?: FileContentResponse | null;
  activeHoverTarget?: CodeHoverTarget | null;
  session: TourSession | null;
  activeStep: TourStep | null;
  stepOrderMode?: StepOrderMode;
  readingOrder?: ReadingOrderModel;
  reorderingReading?: boolean;
  onChangeStepOrderMode?: (mode: StepOrderMode) => void;
  onReorderSessionForReading?: () => Promise<void> | void;
  popover: GuidePopover;
  pinBlast: boolean;
  collapsed?: boolean;
  docked?: boolean;
  isVsCodeEmbed?: boolean;
  hasToolResult?: boolean;
  toolResultOpen?: boolean;
  customHeightPx?: number | null;
  onToggleCollapse?: () => void;
  onToggleToolResult?: () => void;
  onOpenIntentOverlay?: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (index: number) => void;
  onToggleLiveFollow: (liveFollow: boolean) => void;
  onSyncSession?: (action: "sync" | "watch" | "pause") => void;
  onSetPopover: (popover: GuidePopover) => void;
  onTogglePin: () => void;
  onRenarrate: (stepIndex: number) => Promise<void>;
  onNarrateBatch: (payload: {
    stepIndices?: number[];
    startStep?: number;
    endStep?: number;
    allMissing?: boolean;
  }) => void;
  onCancelNarration?: () => void;
  onRefreshDossier: () => void;
  onUnpinStepNote: (stepIndex: number, noteId: string) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onOpenNativeDiff?: (stepIndex?: number, relPath?: string) => void;
  onHoverTarget?: (target: CodeHoverTarget | null) => void;
  onPinTarget?: (target: CodeHoverTarget) => void;
  onAskStep?: () => void;
  onForkStep?: (stepIndex: number) => void;
  onFocusStage?: (phase: SessionPhase) => void;
  onAnalyzeStage?: (phase: SessionPhase) => void;
  onExportInteractiveHtml?: (session: TourSession) => Promise<void> | void;
}

function renderActionIcon(kind: StepActionKind) {
  switch (kind) {
    case "grep":
    case "glob":
      return <Search size={12} />;
    case "read":
    case "deps":
      return <Eye size={12} />;
    case "edit":
    case "write":
      return <PencilLine size={12} />;
    case "bash":
      return <Terminal size={12} />;
    case "delegate":
      return <Waypoints size={12} />;
    case "summary":
      return <FileCode2 size={12} />;
    default:
      return <Brain size={12} />;
  }
}

export const GuideDock = memo(function GuideDock({
  graph = null,
  knownFiles,
  displayedFile = null,
  fileContent = null,
  activeHoverTarget = null,
  session,
  activeStep,
  stepOrderMode = "execution",
  readingOrder: readingOrderProp,
  reorderingReading = false,
  onChangeStepOrderMode,
  onReorderSessionForReading,
  popover,
  pinBlast,
  collapsed = false,
  docked = false,
  isVsCodeEmbed = false,
  hasToolResult = false,
  toolResultOpen = false,
  customHeightPx = null,
  onToggleCollapse,
  onToggleToolResult,
  onOpenIntentOverlay,
  onPrev,
  onNext,
  onSelect,
  onToggleLiveFollow,
  onSyncSession,
  onSetPopover,
  onTogglePin,
  onRenarrate,
  onNarrateBatch,
  onCancelNarration,
  onRefreshDossier,
  onUnpinStepNote,
  onInspectFile,
  onOpenNativeDiff,
  onHoverTarget,
  onPinTarget,
  onAskStep,
  onForkStep,
  onFocusStage,
  onAnalyzeStage,
  onExportInteractiveHtml
}: GuideDockProps) {
  const [renarrating, setRenarrating] = useState(false);
  const [copiedStep, setCopiedStep] = useState<string | null>(null);
  const [autoPlaying, setAutoPlaying] = useState(false);
  const [speedIndex, setSpeedIndex] = useState(1);
  const [whyExpanded, setWhyExpanded] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [groundingOpen, setGroundingOpen] = useState(false);
  const [stepsFilter, setStepsFilter] = useState<StepFilterKind>("all");
  const [stepsQuery, setStepsQuery] = useState("");
  const [phaseExpandOverride, setPhaseExpandOverride] = useState<Record<number, boolean>>({});
  const [expandedLimitByPhase, setExpandedLimitByPhase] = useState<Record<number, number>>({});
  const [flatLimit, setFlatLimit] = useState(STEP_RENDER_BATCH);

  const steps = session?.steps ?? [];
  const llmProgress = useMemo(() => {
    let llmCount = 0;
    let pendingCount = 0;
    for (const s of steps) {
      if (s.narrator.source === "llm") llmCount++;
      if (s.narrator.status === "pending") pendingCount++;
    }
    return {
      total: steps.length,
      llmCount,
      pendingCount,
      heuristicCount: Math.max(0, steps.length - llmCount)
    };
  }, [steps]);
  const showLlmTourBar =
    !collapsed &&
    steps.length > 0 &&
    (llmProgress.pendingCount > 0 ||
      llmProgress.heuristicCount > 0 ||
      session?.sourceKind === "git-diff" ||
      session?.sourceKind === "onboarding-tour");
  const activeIndex = session?.activeStepIndex ?? 0;
  const readingOrder = useMemo(
    () => readingOrderProp ?? buildReadingOrder(session, stepOrderMode, graph ?? null),
    [graph, readingOrderProp, session, stepOrderMode]
  );
  const activeDisplayPos = readingOrder.positionByStepIndex.get(activeIndex) ?? activeIndex;
  const remainingSteps = Math.max(0, steps.length - 1 - activeDisplayPos);
  const isStreaming = session?.status === "running" || session?.status === "watching";
  const speed = AUTOPLAY_SPEEDS[speedIndex] ?? AUTOPLAY_SPEEDS[1];
  const prevPosRef = useRef<number>(activeDisplayPos);
  const stepDirection: "forward" | "backward" =
    activeDisplayPos < prevPosRef.current ? "backward" : "forward";
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;
  const hoverTimerRef = useRef<number | null>(null);
  const onHoverTargetRef = useRef(onHoverTarget);
  onHoverTargetRef.current = onHoverTarget;

  useEffect(() => {
    prevPosRef.current = activeDisplayPos;
  }, [activeDisplayPos]);

  useEffect(() => {
    setAutoPlaying(false);
    setStepsFilter("all");
    setStepsQuery("");
    setPhaseExpandOverride({});
    setExpandedLimitByPhase({});
    setFlatLimit(STEP_RENDER_BATCH);
  }, [session?.id]);

  useEffect(() => {
    setExpandedLimitByPhase({});
    setFlatLimit(STEP_RENDER_BATCH);
  }, [stepsFilter, stepsQuery]);

  const stageModel = useMemo(
    () => buildStageModel(session, activeIndex, readingOrder.orderedStepIndices),
    [activeIndex, readingOrder.orderedStepIndices, session]
  );

  useEffect(() => {
    setWhyExpanded(false);
    setRawOpen(false);
    setGroundingOpen(false);
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    onHoverTargetRef.current?.(null);
  }, [activeStep?.id]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      onHoverTargetRef.current?.(null);
    };
  }, []);

  const scheduleHover = useCallback((target: CodeHoverTarget) => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      onHoverTargetRef.current?.(target);
    }, 55);
  }, []);

  const clearHover = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    onHoverTargetRef.current?.(null);
  }, []);

  useEffect(() => {
    if (!autoPlaying) return;
    if (steps.length <= 1 || popover !== "none" || activeDisplayPos >= steps.length - 1) {
      setAutoPlaying(false);
      return;
    }
    const timer = setTimeout(() => {
      onNextRef.current();
    }, speed.ms);
    return () => clearTimeout(timer);
  }, [activeDisplayPos, autoPlaying, popover, speed.ms, steps.length]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (isStepNavigationKey(e)) {
        setAutoPlaying(false);
        return;
      }
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) {
        return;
      }
      if (e.code === "Space" && steps.length > 1) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.tagName === "BUTTON" ||
            target.tagName === "A" ||
            target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        setAutoPlaying((playing) => {
          if (playing) return false;
          if (activeDisplayPos >= steps.length - 1) onSelect(readingOrder.orderedStepIndices[0] ?? 0);
          return true;
        });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeDisplayPos, onSelect, readingOrder.orderedStepIndices, steps.length]);

  useEffect(() => {
    if (popover === "none") return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        onSetPopover("none");
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onSetPopover, popover]);

  const togglePopover = (next: Exclude<GuidePopover, "none">) => {
    setAutoPlaying(false);
    onSetPopover(popover === next ? "none" : next);
  };
  const closePopover = () => onSetPopover("none");

  const handleToggleAutoPlay = () => {
    if (steps.length <= 1) return;
    if (autoPlaying) {
      setAutoPlaying(false);
      return;
    }
    if (popover !== "none") onSetPopover("none");
    if (activeDisplayPos >= steps.length - 1) onSelect(readingOrder.orderedStepIndices[0] ?? 0);
    setAutoPlaying(true);
  };

  const handleRenarrate = async () => {
    if (!activeStep || renarrating) return;
    setRenarrating(true);
    try {
      await onRenarrate(activeStep.index);
    } finally {
      setRenarrating(false);
    }
  };

  const handleCopyCot = async () => {
    const text = activeStep?.rawReasoning || activeStep?.toolOutputPreview;
    if (!activeStep || !text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedStep(activeStep.id);
    } catch {
      // Ignore clipboard permission failure
    }
  };

  const evidence = useMemo(
    () => (activeStep ? extractStepEvidence(activeStep) : null),
    [activeStep]
  );
  const action = useMemo(() => activeStep ? describeStepAction(activeStep) : null, [activeStep]);

  const globFileList = useMemo(() => {
    if (!activeStep || activeStep.actionKind !== "glob") return [];
    const parsed = parseGlobFiles(activeStep.toolOutputPreview, activeStep.toolName);
    return parsed.length > 0 ? parsed : [...new Set(activeStep.targetFiles.filter(Boolean))];
  }, [activeStep]);

  const candidateFiles = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (path?: string) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      out.push(path);
    };
    if (knownFiles) {
      for (const path of knownFiles) add(path);
    }
    for (const node of graph?.nodes ?? []) add(node.id);
    for (const path of globFileList) add(path);
    if (activeStep) {
      add(activeStep.primaryFile);
      add(action?.targetFile);
      for (const file of activeStep.editDiff?.files ?? []) {
        add(file.filePath);
        add(file.oldFilePath);
      }
      for (const path of activeStep.targetFiles) add(path);
      for (const hit of activeStep.searchHits ?? []) add(hit.file);
      for (const sig of activeStep.discoveredFiles ?? []) add(sig.file);
    }
    return out;
  }, [action?.targetFile, activeStep, globFileList, graph?.nodes, knownFiles]);

  const importantMap = useMemo(
    () => computeImportantFileMap(session, activeStep, graph ?? null, candidateFiles),
    [activeStep, candidateFiles, graph, session]
  );

  const excludedStepFiles = useMemo(
    () => extractExcludedStepFiles(activeStep, candidateFiles),
    [activeStep, candidateFiles]
  );

  const strongHighlightFiles = useMemo(
    () =>
      getHighlightedStepFiles(session, activeStep, graph ?? null, candidateFiles, 12)
        .filter((item) => item.tier !== "entry")
        .slice(0, 4),
    [activeStep, candidateFiles, graph, session]
  );

  const richTargetFile = activeStep?.primaryFile ?? (action?.diffStats ? action.targetFile : undefined) ?? displayedFile ?? null;
  const richFileContent =
    richTargetFile && richTargetFile === displayedFile ? fileContent?.content ?? null : null;

  const richOptions = useMemo(
    () => ({
      candidateFiles,
      targetFile: richTargetFile,
      graph: graph ?? null,
      fileContent: richFileContent,
      focusRange: activeStep?.focusRange
    }),
    [activeStep?.focusRange, candidateFiles, graph, richFileContent, richTargetFile]
  );

  const resultBlocks = useMemo(
    () => (evidence ? formatScannablePoints(evidence.resultText) : { points: [] }),
    [evidence]
  );

  const contractBridge = useMemo(
    () => analyzeStepContractBridge(session, activeStep, graph ?? null),
    [activeStep, graph, session]
  );

  const handoffText = useMemo(() => {
    if (!activeStep) return undefined;
    return (
      activeStep.narrator.nextStepUsage?.trim() ||
      buildFallbackNextStepUsage(contractBridge, activeStep)
    );
  }, [activeStep, contractBridge]);

  const handoffBlocks = useMemo(
    () => (handoffText ? formatScannablePoints(handoffText) : { points: [] }),
    [handoffText]
  );

  const pitfalls = useMemo(
    () => (activeStep ? extractStepPitfalls(activeStep, graph ?? null, contractBridge) : []),
    [activeStep, contractBridge, graph]
  );

  const isHoveredTarget = useCallback(
    (target?: CodeHoverTarget) =>
      Boolean(
        activeHoverTarget &&
          target &&
          activeHoverTarget.file === target.file &&
          activeHoverTarget.line === target.line &&
          (activeHoverTarget.endLine ?? activeHoverTarget.line) ===
            (target.endLine ?? target.line) &&
          activeHoverTarget.term === target.term
      ),
    [activeHoverTarget]
  );

  const renderRichText = useCallback(
    (text: string, keyPrefix: string) => {
      const segments = tokenizeRichHighlights(text, richOptions);
      const isChangeExplanation = Boolean(action?.diffStats) && keyPrefix.startsWith("explain-");
      const pinTarget = (target: CodeHoverTarget) => {
        if (onPinTarget) onPinTarget(isChangeExplanation ? { ...target, preferDiff: true } : target);
        else onInspectFile(target.file, target.line);
      };
      return segments.map((seg, segIdx) => {
        const hover = isChangeExplanation && seg.hoverTarget ? {
          onMouseEnter: () => scheduleHover(seg.hoverTarget!),
          onMouseLeave: clearHover
        } : {};
        if (seg.file) {
          const isExcludedFile = excludedStepFiles.has(seg.file);
          return (
            <button
              key={`${keyPrefix}:${segIdx}:${seg.file}`}
              type="button"
              {...hover}
              className={`guide-inline-file${isExcludedFile ? " is-excluded" : ""}`}
              onClick={() => {
                clearHover();
                if (seg.hoverTarget) pinTarget(seg.hoverTarget);
                else onInspectFile(seg.file!);
              }}
              title={
                seg.gloss ||
                `${isExcludedFile ? "已排除/外围文件 · " : ""}在代码区打开 ${seg.file}`
              }
            >
              {seg.text}
            </button>
          );
        }
        if (seg.hoverTarget) {
          const target = seg.hoverTarget;
          const hovered = isHoveredTarget(target);
          return (
            <button
              key={`${keyPrefix}:${segIdx}:${target.term}:${target.line}`}
              type="button"
              {...hover}
              className={`guide-inline-token is-${seg.kind ?? "field"}${
                hovered ? " is-hovered" : ""
              }`}
              onClick={() => {
                clearHover();
                pinTarget(target);
              }}
              title={
                seg.gloss ||
                `点击跳转到 ${target.file}:${target.line}（${target.term}）并高亮`
              }
            >
              {seg.text}
            </button>
          );
        }
        return <span key={`${keyPrefix}:${segIdx}`}>{seg.text}</span>;
      });
    },
    [action?.diffStats, clearHover, excludedStepFiles, isHoveredTarget, onInspectFile, onPinTarget, richOptions, scheduleHover]
  );

  if (!activeStep || !evidence || !action) return null;

  const blastCount = activeStep.blastRadiusFiles.length;
  const hitCount = activeStep.searchHits?.length ?? 0;
  const copiedCot = copiedStep === activeStep.id;
  const grounding = activeStep.narrator.grounding;
  const priorAnchor = getPriorStepAnchor(session, activeIndex, readingOrder.orderedStepIndices);
  const nextStepLink = getNextStepLink(session, activeIndex, readingOrder.orderedStepIndices);
  const fileSegmentGroup = readingOrder.fileSegmentsByStepIndex.get(activeIndex) ?? null;
  const activeOrderNote =
    stepOrderMode === "reading" && readingOrder.hasReordering
      ? (readingOrder.stepNoteByIndex.get(activeIndex) ?? null)
      : null;
  const discardedText = sanitizeDiscardedHypothesis(activeStep.narrator.discardedHypothesis);
  const whyText = activeStep.narrator.why.trim();
  const isContinuationWhy = activeIndex > 0 && whyText.length > 220;
  const isBucketedGlob = activeStep.actionKind === "glob" && globFileList.length > 6;
  const hideSinglePrimaryChip =
    activeStep.actionKind === "read" &&
    evidence.overflowCount === 0 &&
    evidence.chips.length === 1 &&
    evidence.chips[0]?.file === activeStep.primaryFile;
  const showEvidenceChips =
    !hideSinglePrimaryChip &&
    ((isBucketedGlob && strongHighlightFiles.length > 0) || evidence.chips.length > 0);
  const hasContextCard =
    hitCount > 0 ||
    Boolean(activeStep.narrator.architectureNote) ||
    blastCount > 0 ||
    Boolean(discardedText) ||
    Boolean(activeStep.narrator.socraticQuestion);
  const contextCount = hitCount + blastCount;

  const activeStage =
    stageModel.activePhaseIdx >= 0 ? stageModel.phases[stageModel.activePhaseIdx] : undefined;
  const activeStageHasPivot = (activeStage?.pivotStepIndices?.length ?? 0) > 0;

  return (
    <div className={`guide-dock-wrap${docked ? " is-docked" : ""}`} aria-label="步骤解说引导">
      <section
        className={`guide-card${collapsed ? " is-collapsed" : ""}${
          docked ? " is-docked" : ""
        }${customHeightPx && !collapsed && !docked ? " has-custom-height" : ""}`}
        style={
          customHeightPx && !collapsed && !docked
            ? ({ "--guide-height": `${customHeightPx}px` } as CSSProperties)
            : undefined
        }
        aria-label="当前步骤精讲卡片"
      >
        {stageModel.scrubberItems.length > 0 && (
          <div className="guide-progress-strip" aria-label="步骤进度条">
            {stageModel.scrubberItems.map((seg) => {
              const isActiveSeg = activeDisplayPos >= seg.start && activeDisplayPos <= seg.end;
              const isVisitedSeg = activeDisplayPos > seg.end;
              const isAutoSeg = autoPlaying && isActiveSeg && activeDisplayPos < steps.length - 1;
              const repStep = steps[seg.targetIdx];
              const tip =
                seg.end > seg.start
                  ? `第 ${seg.start + 1}–${seg.end + 1} 步 · #${seg.targetIdx + 1} ${repStep?.narrator?.title || repStep?.toolSummary || ""}`
                  : `#${seg.targetIdx + 1} ${repStep?.narrator?.title || repStep?.toolSummary || ""}`;
              return (
                <button
                  key={isAutoSeg ? `${seg.id}-auto-${speed.ms}` : seg.id}
                  type="button"
                  style={
                    isAutoSeg
                      ? ({ "--autoplay-ms": `${speed.ms}ms` } as CSSProperties)
                      : undefined
                  }
                  className={`guide-progress-seg${
                    isActiveSeg ? " active" : isVisitedSeg ? " visited" : ""
                  }${isAutoSeg ? " is-autoplay" : ""}${
                    seg.phaseBoundary ? " is-phase-boundary" : ""
                  }${seg.turnBoundary ? " is-turn-boundary" : ""}${seg.hasPivot ? " has-pivot" : ""}`}
                  onClick={() => {
                    setAutoPlaying(false);
                    onSelect(seg.targetIdx);
                  }}
                  title={tip}
                  aria-label={`跳转到第 ${seg.targetIdx + 1} 步`}
                  aria-current={isActiveSeg ? "step" : undefined}
                  tabIndex={-1}
                />
              );
            })}
          </div>
        )}

        <div className="guide-card-head">
          <div className="guide-header">
            <div className="guide-header-meta">
              {(isStreaming || activeStep.narrator.status === "pending") && (
                <span
                  className="live-dot"
                  title={isStreaming ? "思考推进中…" : "插件解说精讲中…"}
                />
              )}
              <span className="guide-step-badge">#{activeIndex + 1}</span>
              {activeStep.narrator.status === "pending" && (
                <span className="guide-pending-badge" role="status" title="解说模型正在生成本步精讲">
                  <RefreshCw size={10} className="spin" />
                  <span>精讲中</span>
                </span>
              )}
              {stageModel.turnCount > 1 && (
                <button
                  type="button"
                  className="guide-turn-badge"
                  onClick={() => togglePopover("steps")}
                  title={`当前处于第 ${stageModel.activeTurnIndex} 轮对话（共 ${stageModel.turnCount} 轮），点击查看各轮分割`}
                >
                  第 {stageModel.activeTurnIndex}/{stageModel.turnCount} 轮
                </button>
              )}
              {stageModel.phases.length > 1 && (
                <button
                  type="button"
                  className={`guide-stage-trigger${popover === "stages" ? " open" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={popover === "stages"}
                  onClick={() => togglePopover("stages")}
                  title={
                    activeStage
                      ? `阶段 ${stageModel.activePhaseIdx + 1}/${stageModel.phases.length} · ${activeStage.title}（点击切换阶段或专题复盘）`
                      : "查看长任务阶段拆分"
                  }
                >
                  <span>{`S${Math.max(1, stageModel.activePhaseIdx + 1)}/${stageModel.phases.length}`}</span>
                  {activeStageHasPivot && <span className="guide-stage-dot" aria-hidden="true" />}
                  <ChevronDown size={10} />
                </button>
              )}
              {readingOrder.hasReordering && onChangeStepOrderMode && (
                <button
                  type="button"
                  className={`guide-order-toggle${stepOrderMode === "reading" ? " is-reading" : ""}`}
                  aria-pressed={stepOrderMode === "reading"}
                  onClick={() =>
                    onChangeStepOrderMode(stepOrderMode === "reading" ? "execution" : "reading")
                  }
                  title={
                    stepOrderMode === "reading"
                      ? readingOrder.physicallyReordered && !readingOrder.needsPhysicalReorder
                        ? `阅读序：已将 ${readingOrder.reorderedCount} 处同文件续读正式编排为连续步骤号，点击可回看原始执行时间序`
                        : `阅读序：已自动将 ${readingOrder.reorderedCount} 处被并行调用打断的同文件续读聚拢到一起，点击切回原始执行时间序`
                      : `执行序：按模型原始调用时间线展示；点击切回同文件阅读序`
                  }
                >
                  {stepOrderMode === "reading" ? <BookOpen size={11} /> : <Layers size={11} />}
                  <span>{stepOrderMode === "reading" ? "阅读序" : "执行序"}</span>
                </button>
              )}
              {readingOrder.needsPhysicalReorder &&
                onReorderSessionForReading &&
                !isStreaming && (
                  <button
                    type="button"
                    className="guide-reorder-commit-btn"
                    disabled={reorderingReading}
                    onClick={() => void onReorderSessionForReading()}
                    title={`将 ${readingOrder.reorderedCount} 处同文件续读正式重编为连续步骤号（如原 #10 变为真正 #9），并仅对受影响的相邻步骤重新精讲`}
                  >
                    <RefreshCw size={10} className={reorderingReading ? "spin" : undefined} />
                    <span>{reorderingReading ? "重编中…" : "重编真序号"}</span>
                  </button>
                )}
              {activeOrderNote && (
                <span
                  className={`guide-order-pill is-${activeOrderNote.kind}`}
                  title={activeOrderNote.tooltip}
                >
                  {activeOrderNote.label}
                </span>
              )}
            </div>

            <div
              key={`${activeStep.id}-title`}
              className={`guide-title guide-step-enter is-${stepDirection}`}
              title={cleanStepTitle(activeStep)}
            >
              {cleanStepTitle(activeStep)}
            </div>

            <div className="guide-stepper">
              {steps.length > 1 && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm guide-autoplay-btn${autoPlaying ? " active" : ""}`}
                    onClick={handleToggleAutoPlay}
                    aria-pressed={autoPlaying}
                    title={autoPlaying ? "暂停自动导览 (Space)" : "自动播放导览步骤 (Space)"}
                    aria-label={autoPlaying ? "暂停自动播放" : "开始自动播放"}
                  >
                    {autoPlaying ? <Pause size={13} /> : <Play size={13} />}
                  </button>
                  {autoPlaying && (
                    <button
                      type="button"
                      className="btn btn-sm guide-speed-btn"
                      onClick={() => setSpeedIndex((i) => (i + 1) % AUTOPLAY_SPEEDS.length)}
                      title="切换自动播放间隔"
                    >
                      {speed.label}
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={activeDisplayPos <= 0}
                onClick={() => {
                  setAutoPlaying(false);
                  onPrev();
                }}
                title="上一步 (←)"
                aria-label="上一步"
              >
                <ChevronLeft size={14} />
              </button>

              <button
                type="button"
                className={`step-count-btn ${popover === "steps" ? "open" : ""}`}
                onClick={() => togglePopover("steps")}
                title={
                  activeDisplayPos !== activeIndex
                    ? `阅读序第 ${activeDisplayPos + 1} / ${steps.length} 步（原执行序 #${activeIndex + 1}）· 点击查看全部步骤`
                    : "查看全部步骤"
                }
                aria-haspopup="dialog"
                aria-expanded={popover === "steps"}
              >
                {activeDisplayPos + 1} / {steps.length}
              </button>

              <button
                type="button"
                className={`btn btn-sm btn-primary guide-next-btn${remainingSteps > 0 ? " has-more" : ""}`}
                disabled={activeDisplayPos >= steps.length - 1}
                onClick={() => {
                  setAutoPlaying(false);
                  onNext();
                }}
                title="下一步 (→)"
                aria-label="下一步"
              >
                {remainingSteps > 0 && (
                  <>
                    <span className="guide-next-label">下一步</span>
                    <span className="guide-next-count">+{remainingSteps}</span>
                  </>
                )}
                <ChevronRight size={14} />
              </button>

              {onToggleCollapse && (
                <button
                  type="button"
                  className="btn btn-sm guide-collapse-btn"
                  onClick={onToggleCollapse}
                  aria-expanded={!collapsed}
                  title={collapsed ? "展开步骤精讲内容" : "收起精讲内容，查看更大的探索图"}
                  aria-label={collapsed ? "展开精讲卡片" : "收起精讲卡片"}
                >
                  {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                </button>
              )}
            </div>
          </div>
        </div>

        {!collapsed && (
          <>
            {showLlmTourBar && session && (
              <div className="guide-llm-bar">
                <div className="guide-llm-bar-status">
                  <Sparkles size={12} className={llmProgress.pendingCount > 0 ? "spin" : undefined} />
                  <span>
                    {llmProgress.pendingCount > 0
                      ? `深度精讲中 ${llmProgress.llmCount}/${llmProgress.total}（排队 ${llmProgress.pendingCount} 步）`
                      : llmProgress.heuristicCount === 0
                        ? `已完成全量 LLM 深度精讲（${llmProgress.total}/${llmProgress.total}）`
                        : `LLM 精讲覆盖 ${llmProgress.llmCount}/${llmProgress.total}`}
                  </span>
                  <div className="guide-llm-track" aria-hidden="true">
                    <div
                      className="guide-llm-fill"
                      style={{
                        width: `${Math.round((llmProgress.llmCount / Math.max(1, llmProgress.total)) * 100)}%`
                      }}
                    />
                  </div>
                </div>
                <div className="guide-llm-bar-actions">
                  {llmProgress.pendingCount > 0 && onCancelNarration ? (
                    <button
                      type="button"
                      className="guide-llm-btn is-cancel"
                      onClick={onCancelNarration}
                      title="取消剩余精讲队列（保留已完成步骤）"
                    >
                      <X size={11} />
                      <span>取消</span>
                    </button>
                  ) : llmProgress.heuristicCount > 0 ? (
                    <button
                      type="button"
                      className="guide-llm-btn is-primary"
                      onClick={() => onNarrateBatch({ allMissing: true })}
                      title="调用已配置的解说模型将所有语义解析步骤升级为 LLM 深度精讲，并同步升级全局 Dossier"
                    >
                      <Sparkles size={11} />
                      <span>一键全量精讲 ({llmProgress.heuristicCount})</span>
                    </button>
                  ) : null}
                  {onExportInteractiveHtml && (
                    <button
                      type="button"
                      className="guide-llm-btn"
                      onClick={() => void onExportInteractiveHtml(session)}
                      title="导出包含当前全部精讲、Diff、探索图与批注的单文件离线 HTML"
                    >
                      <Download size={11} />
                      <span>导出 HTML</span>
                    </button>
                  )}
                </div>
              </div>
            )}
            <GuideStepBody
              activeStep={activeStep}
              session={session}
              stepDirection={stepDirection}
              isVsCodeEmbed={isVsCodeEmbed}
              action={action}
              renderActionIcon={renderActionIcon}
              priorAnchor={priorAnchor}
              nextStepLink={nextStepLink}
              fileSegmentGroup={fileSegmentGroup}
              readingOrderNote={activeOrderNote}
              discardedText={discardedText}
              whyText={whyText}
              isContinuationWhy={isContinuationWhy}
              whyExpanded={whyExpanded}
              onToggleWhyExpanded={() => setWhyExpanded((v) => !v)}
              evidence={evidence}
              resultBlocks={resultBlocks}
              rawOpen={rawOpen}
              onToggleRaw={() => setRawOpen((v) => !v)}
              onOpenRaw={() => setRawOpen(true)}
              showEvidenceChips={showEvidenceChips}
              isBucketedGlob={isBucketedGlob}
              strongHighlightFiles={strongHighlightFiles}
              importantMap={importantMap}
              hitCount={hitCount}
              handoffText={handoffText}
              handoffBlocks={handoffBlocks}
              contractBridge={contractBridge}
              pitfalls={pitfalls}
              renderRichText={renderRichText}
              isHoveredTarget={isHoveredTarget}
              scheduleHover={scheduleHover}
              clearHover={clearHover}
              onSelect={onSelect}
              onPauseAutoPlay={() => setAutoPlaying(false)}
              onInspectFile={onInspectFile}
              onOpenNativeDiff={onOpenNativeDiff}
              onPinTarget={onPinTarget}
              onUnpinNote={(noteId) => onUnpinStepNote(activeStep.index, noteId)}
              onOpenContextPopover={() => togglePopover("context")}
            />

            {grounding?.status === "flagged" && groundingOpen && (
              <div className="guide-grounding-popover" role="region" aria-label="未核验引用详情">
                {grounding.issues.slice(0, 5).map((issue, idx) => (
                  <div key={idx} className="guide-grounding-issue">
                    <code>{issue.token}</code>
                    <span>{issue.detail}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="guide-footer">
              <div className="guide-actions">
                <button
                  type="button"
                  className={`guide-chip-btn ${popover === "context" ? "active" : ""}`}
                  onClick={() => togglePopover("context")}
                  aria-haspopup="dialog"
                  aria-expanded={popover === "context"}
                  title="按需查看本步搜索命中与下游影响面"
                >
                  <Flame size={13} />
                  <span>线索与影响</span>
                  {contextCount > 0 && (
                    <span className="guide-chip-count">{contextCount}</span>
                  )}
                  {pinBlast && <span className="pinned-dot" title="影响范围已固定" />}
                </button>

                <button
                  type="button"
                  className={`guide-chip-btn ${popover === "cot" ? "active" : ""}`}
                  onClick={() => togglePopover("cot")}
                  aria-haspopup="dialog"
                  aria-expanded={popover === "cot"}
                  title="按需查看原始开放思维链与重新精讲"
                >
                  <Brain size={13} />
                  <span>原始思考</span>
                </button>

                <button
                  type="button"
                  className={`guide-chip-btn${activeStep.narrator.source === "heuristic" ? " is-accent" : ""}`}
                  disabled={renarrating}
                  onClick={() => void handleRenarrate()}
                  title={
                    activeStep.narrator.source === "heuristic"
                      ? "当前为快速本地摘要，点击立即用解说模型精讲这一步的因果与局部实现"
                      : "用解说模型重新精讲这一步的因果与局部实现"
                  }
                >
                  <RefreshCw size={12} className={renarrating ? "spin" : undefined} />
                  <span>
                    {renarrating
                      ? "精讲中…"
                      : activeStep.narrator.source === "heuristic"
                        ? "AI 精讲"
                        : "重新精讲"}
                  </span>
                </button>

                {onAskStep && (
                  <button
                    type="button"
                    className="guide-chip-btn"
                    onClick={onAskStep}
                    title="打开拆解对话并针对这一步继续追问"
                  >
                    <MessageSquare size={13} />
                    <span>追问这一步</span>
                  </button>
                )}

                {onForkStep && (
                  <button
                    type="button"
                    className="guide-chip-btn"
                    disabled={isStreaming}
                    onClick={() => {
                      setAutoPlaying(false);
                      onForkStep(activeStep.index);
                    }}
                    title="冻结此前步骤上下文并从当前步分叉重跑，对比双轨迹差异"
                  >
                    <GitBranch size={12} />
                    <span>分叉重跑</span>
                  </button>
                )}

                {hasToolResult && onToggleToolResult && (
                  <button
                    type="button"
                    className={`guide-chip-btn${toolResultOpen ? " active" : ""}`}
                    aria-pressed={toolResultOpen}
                    onClick={onToggleToolResult}
                    title={toolResultOpen ? "收起工具结果浮层" : "按需查看当前步骤工具调用原始结果"}
                  >
                    <Terminal size={13} />
                    <span>工具结果</span>
                  </button>
                )}
              </div>

              <div className="guide-footer-meta">
                {activeStep.narrator.status !== "pending" && grounding?.status === "flagged" && (
                  <button
                    type="button"
                    className="guide-grounding-pill is-flagged"
                    onClick={() => setGroundingOpen((v) => !v)}
                    aria-expanded={groundingOpen}
                    title={`引用核验分数 ${Math.round(grounding.score * 100)}%，点击查看待核验详情`}
                  >
                    <ShieldAlert size={11} />
                    <span>待核验 {grounding.issues.length}</span>
                  </button>
                )}

                {activeStep.narrator.status !== "pending" &&
                  grounding &&
                  grounding.status !== "flagged" && (
                  <span
                    className="guide-verify-meta"
                    title={
                      grounding.status === "repaired"
                        ? `检测到偏差引用后已自动校正（核验率 ${Math.round(grounding.score * 100)}%）`
                        : `文件路径与 AST 符号引用核验通过（${grounding.verifiedClaims}/${grounding.checkedClaims}）`
                    }
                  >
                    <ShieldCheck size={11} />
                    <span>已核验</span>
                  </span>
                )}

                {activeStep.narrator.status !== "pending" &&
                  !grounding &&
                  activeStep.narrator.source === "heuristic" && (
                  <span
                    className="guide-verify-meta"
                    title="当前展示即时本地规则摘要，后台精讲完成后将自动更新，也可点击左侧「AI 精讲」立即刷新"
                  >
                    <span>快速摘要</span>
                  </span>
                )}

                {Boolean(session?.filteredNoiseCount) && (
                  <button
                    type="button"
                    className={`guide-noise-badge${popover === "noise" ? " active" : ""}`}
                    onClick={() => togglePopover("noise")}
                    aria-haspopup="dialog"
                    aria-expanded={popover === "noise"}
                    title={(() => {
                      const b = session?.filteredNoiseBreakdown;
                      const parts: string[] = [];
                      if (b?.["loop-repeat"]) parts.push(`重复打转 ${b["loop-repeat"]}`);
                      if (b?.hallucination) parts.push(`幻觉报错 ${b.hallucination}`);
                      if (b?.["empty-spin"]) parts.push(`无效空转 ${b["empty-spin"]}`);
                      if (b?.["history-context"]) parts.push(`读取历史对话 ${b["history-context"]}`);
                      return `已自动精简 ${session?.filteredNoiseCount} 步无关步骤${parts.length ? `（${parts.join(" · ")}）` : ""}，正常探索与排除错误答案的步骤均已保留。点击查看明细`;
                    })()}
                  >
                    已精简 {session?.filteredNoiseCount} 步无关项
                  </button>
                )}

                {session?.dshLogPath && onSyncSession && (
                  <button
                    type="button"
                    className={`guide-chip-btn ${session.status === "watching" ? "active" : ""}`}
                    onClick={() => onSyncSession(session.status === "watching" ? "pause" : "watch")}
                    aria-pressed={session.status === "watching"}
                    title={
                      session.status === "watching"
                        ? "正在自动同步外部干活模型的新对话，点击暂停同步"
                        : "点击同步外部日志新进展并恢复实时监听"
                    }
                  >
                    <RefreshCw size={11} className={session.status === "watching" ? "spin-slow" : undefined} />
                    <span>{session.status === "watching" ? "自动同步中" : "同步新进展"}</span>
                  </button>
                )}

                {isStreaming && (
                  <button
                    type="button"
                    className={`guide-chip-btn ${session?.liveFollow ? "active" : ""}`}
                    onClick={() => onToggleLiveFollow(!(session?.liveFollow ?? true))}
                    aria-pressed={session?.liveFollow ?? false}
                    title="开启后将自动跳到最新一步"
                  >
                    <Radio size={11} />
                    <span>Live</span>
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </section>

      <GuidePopovers
        popover={popover}
        session={session}
        activeStep={activeStep}
        activeIndex={activeIndex}
        steps={steps}
        stageModel={stageModel}
        stepOrderMode={stepOrderMode}
        readingOrder={readingOrder}
        reorderingReading={reorderingReading}
        onChangeStepOrderMode={onChangeStepOrderMode}
        onReorderSessionForReading={onReorderSessionForReading}
        evidence={evidence}
        pinBlast={pinBlast}
        hitCount={hitCount}
        blastCount={blastCount}
        hasContextCard={hasContextCard}
        renarrating={renarrating}
        copiedCot={copiedCot}
        stepsFilter={stepsFilter}
        stepsQuery={stepsQuery}
        phaseExpandOverride={phaseExpandOverride}
        expandedLimitByPhase={expandedLimitByPhase}
        flatLimit={flatLimit}
        renderActionIcon={renderActionIcon}
        onChangeStepsFilter={setStepsFilter}
        onChangeStepsQuery={setStepsQuery}
        onTogglePhaseGroup={(pIdx, nextExpanded) =>
          setPhaseExpandOverride((prev) => ({ ...prev, [pIdx]: nextExpanded }))
        }
        onExpandPhaseRows={(pIdx, count) =>
          setExpandedLimitByPhase((prev) => ({ ...prev, [pIdx]: count }))
        }
        onShowMoreFlat={() => setFlatLimit((prev) => prev + STEP_RENDER_BATCH)}
        onPauseAutoPlay={() => setAutoPlaying(false)}
        onSelect={onSelect}
        onInspectFile={onInspectFile}
        onTogglePin={onTogglePin}
        onRenarrate={() => void handleRenarrate()}
        onNarrateBatch={onNarrateBatch}
        onRefreshDossier={onRefreshDossier}
        onCopyCot={() => void handleCopyCot()}
        onFocusStage={onFocusStage}
        onAnalyzeStage={onAnalyzeStage}
        onOpenIntentOverlay={onOpenIntentOverlay}
        onExportInteractiveHtml={onExportInteractiveHtml}
        onClose={closePopover}
      />
    </div>
  );
});
