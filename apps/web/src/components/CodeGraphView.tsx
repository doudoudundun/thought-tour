import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent
} from "react";
import { Crosshair, HelpCircle, Maximize, Minus, Plus } from "lucide-react";
import type { CodeGraph, TourSession } from "@thought-tour/shared";
import { BlueprintLayer } from "../features/graph/BlueprintLayer.js";
import { GraphToolbar } from "../features/graph/GraphToolbar.js";
import {
  center,
  computeGraphBounds,
  fit,
  STARTER_TASKS,
  type Camera,
  type Size
} from "../features/graph/graphGeometry.js";
import { TrailLayer } from "../features/graph/TrailLayer.js";
import { buildBlueprintGraph } from "../lib/blueprintGraph.js";
import { buildExplorationGraph, type ExplorationRevealScope } from "../lib/explorationGraph.js";
import { downloadGraphPng, downloadGraphSvg } from "../lib/exportGraphImage.js";
import { useGraphSteps } from "../lib/graphSession.js";

const EMPTY_TRAIL = { nodes: [], edges: [], domains: [], hiddenCandidates: [], excludedCandidates: [] };
const EMPTY_BLUEPRINT = { modules: [], layers: [], flows: [], width: 0, height: 0 };
const EMPTY_PHASES: NonNullable<TourSession["dossier"]>["phases"] = [];

interface CodeGraphViewProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  displayedFile: string | null;
  lastStepFile: string | null;
  showBlast: boolean;
  isVsCodeEmbed?: boolean;
  revealScope?: ExplorationRevealScope;
  onChangeRevealScope?: (scope: ExplorationRevealScope) => void;
  onSelectFile: (relPath: string) => void;
  onSelectStep?: (stepIndex: number) => void;
  onNextStep?: () => void;
  onQuickTask?: (task: string) => void;
  onStartOnboardingTour?: () => void;
  creatingOnboardingTour?: boolean;
  onClearSession?: () => void;
}

export const CodeGraphView = memo(function CodeGraphView({
  graph,
  session,
  displayedFile,
  lastStepFile,
  showBlast,
  isVsCodeEmbed = false,
  revealScope: controlledRevealScope,
  onChangeRevealScope,
  onSelectFile,
  onSelectStep,
  onNextStep,
  onQuickTask,
  onStartOnboardingTour,
  creatingOnboardingTour = false,
  onClearSession
}: CodeGraphViewProps) {
  const markerPrefix = useId();
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [manualCamera, setManualCamera] = useState<Camera | null>(null);
  const [hoveredFile, setHoveredFile] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [focusedFile, setFocusedFile] = useState<string | null>(null);
  const [showCandidates, setShowCandidates] = useState(false);
  const [showExcluded, setShowExcluded] = useState(false);
  const [collapsedModules, setCollapsedModules] = useState<Set<string>>(() => new Set());
  const [exportingImage, setExportingImage] = useState(false);
  const [internalRevealScope, setInternalRevealScope] = useState<ExplorationRevealScope>("built");
  const revealScope = controlledRevealScope ?? internalRevealScope;
  const setRevealScope = (next: ExplorationRevealScope) => {
    setInternalRevealScope(next);
    onChangeRevealScope?.(next);
  };
  const hasMultiplePhases = (session?.dossier?.phases.length ?? 0) > 1;
  const effectiveRevealScope: ExplorationRevealScope =
    revealScope === "phase" && !hasMultiplePhases ? "built" : revealScope;
  const [graphLens, setGraphLens] = useState<"trail" | "blueprint">("trail");
  const [selectedBlueprintModId, setSelectedBlueprintModId] = useState<string | null>(null);
  const [hoveredBlueprintFlowId, setHoveredBlueprintFlowId] = useState<string | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const drag = useRef<{ x: number; y: number; camera: Camera } | null>(null);
  const [dragging, setDragging] = useState(false);
  const prevStepRef = useRef<{
    sessionId?: string;
    stepIndex?: number;
    primaryFile?: string;
  }>({});
  const fxSeqRef = useRef(0);
  const [transitionFx, setTransitionFx] = useState<{
    key: number;
    fromFile: string;
    toFile: string;
    direction: "forward" | "backward";
  } | null>(null);
  const [arrivalKey, setArrivalKey] = useState(0);
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const hasBlueprint = Boolean(graph?.blueprint?.modules.length);
  const isBlueprintLens = graphLens === "blueprint" && hasBlueprint;
  const trailSteps = useGraphSteps(session, "trail", !isBlueprintLens);
  const blueprintSteps = useGraphSteps(session, "blueprint", isBlueprintLens);
  const sessionId = session?.id;
  const repoRoot = session?.repoRoot;
  const activeStepIndex = session?.activeStepIndex ?? -1;
  const phases = session?.dossier?.phases ?? EMPTY_PHASES;
  const structuredPivots = session?.dossier?.structuredPivots;
  const coverageGaps = session?.dossier?.coverageGaps;
  const subGoals = session?.dossier?.subGoals;
  const { nodes, edges, domains, hiddenCandidates, excludedCandidates } = useMemo(
    () => isBlueprintLens ? EMPTY_TRAIL : buildExplorationGraph(graph,
      sessionId && repoRoot !== undefined && trailSteps
        ? { repoRoot, activeStepIndex, steps: trailSteps, dossier: { phases, structuredPivots } }
        : null, {
        showBlast,
        showCandidates,
        showExcluded,
        revealScope: effectiveRevealScope,
        collapsedModules: collapsedModules.size > 0 ? collapsedModules : undefined
      }),
    [activeStepIndex, collapsedModules, effectiveRevealScope, graph, isBlueprintLens, phases, repoRoot, sessionId,
      showBlast, showCandidates, showExcluded, structuredPivots, trailSteps]
  );
  const blueprintGraph = useMemo(
    () => isBlueprintLens ? buildBlueprintGraph(graph, sessionId && blueprintSteps
      ? { activeStepIndex, steps: blueprintSteps, dossier: { coverageGaps, subGoals } }
      : null) : EMPTY_BLUEPRINT,
    [activeStepIndex, blueprintSteps, coverageGaps, graph, isBlueprintLens, sessionId, subGoals]
  );
  const activeLensHasItems = isBlueprintLens ? blueprintGraph.modules.length > 0 : nodes.length > 0;

  const byFile = useMemo(() => new Map(nodes.map((node) => [node.file, node])), [nodes]);
  const activePrimaryNode = nodes.find((n) => n.active);
  const activeRelatedNode = nodes.find((n) => n.activeRelated);
  const cameraAnchor =
    activePrimaryNode ??
    activeRelatedNode ??
    (lastStepFile ? byFile.get(lastStepFile) : undefined) ??
    nodes[0];

  const bottomPad = isVsCodeEmbed ? 42 : 48;
  const graphBounds = useMemo(
    () =>
      isBlueprintLens
        ? computeGraphBounds(blueprintGraph.modules, blueprintGraph.layers)
        : computeGraphBounds(nodes, domains),
    [blueprintGraph.layers, blueprintGraph.modules, domains, isBlueprintLens, nodes]
  );
  const fitted = useMemo(
    () =>
      isBlueprintLens
        ? fit(blueprintGraph.modules, blueprintGraph.layers, size, bottomPad)
        : fit(nodes, domains, size, bottomPad),
    [blueprintGraph.layers, blueprintGraph.modules, bottomPad, domains, isBlueprintLens, nodes, size]
  );
  const graphContentWidth = useMemo(() => {
    if (isBlueprintLens) return Math.max(360, blueprintGraph.width);
    if (!domains.length) return 360;
    const minX = Math.min(...domains.map((d) => d.x));
    const maxX = Math.max(...domains.map((d) => d.x + d.width));
    return Math.max(360, maxX - minX);
  }, [blueprintGraph.width, domains, isBlueprintLens]);

  const auto = useMemo(() => {
    if (isBlueprintLens) return fitted;
    if (fitted.scale >= 0.72 || !cameraAnchor || size.width <= 0 || size.height <= 0) {
      return fitted;
    }
    const topPad = 20;
    const availH = Math.max(1, size.height - topPad - bottomPad);
    const focusScale = Math.min(
      1,
      Math.max(0.78, (size.width - 56) / Math.max(360, graphContentWidth))
    );

    const incomingTrail = edges.find(
      (edge) =>
        edge.kind === "trail" &&
        edge.active &&
        edge.to === cameraAnchor.file &&
        edge.from !== cameraAnchor.file
    );
    let prevNode = incomingTrail ? byFile.get(incomingTrail.from) : undefined;
    if (!prevNode) {
      const spine = nodes.filter((n) => n.lane === "spine").sort((a, b) => a.y - b.y);
      const pos = spine.findIndex((n) => n.file === cameraAnchor.file);
      if (pos > 0) prevNode = spine[pos - 1];
    }

    let focusY = cameraAnchor.y + cameraAnchor.height / 2;
    let focusX = cameraAnchor.x + cameraAnchor.width / 2;
    if (prevNode && prevNode.file !== cameraAnchor.file) {
      const pairTop = Math.min(prevNode.y, cameraAnchor.y);
      const pairBottom = Math.max(
        prevNode.y + prevNode.height,
        cameraAnchor.y + cameraAnchor.height
      );
      if ((pairBottom - pairTop + 28) * focusScale <= availH) {
        focusY = (pairTop + pairBottom) / 2;
        const pairLeft = Math.min(prevNode.x, cameraAnchor.x);
        const pairRight = Math.max(
          prevNode.x + prevNode.width,
          cameraAnchor.x + cameraAnchor.width
        );
        if ((pairRight - pairLeft + 32) * focusScale <= size.width) {
          focusX = (pairLeft + pairRight) / 2;
        }
      }
    }

    const rawY = topPad + availH / 2 - focusY * focusScale;
    const spanY = (graphBounds.bottom - graphBounds.top) * focusScale;
    let y: number;
    if (spanY > availH) {
      const minY = size.height - bottomPad - graphBounds.bottom * focusScale;
      const maxY = topPad - graphBounds.top * focusScale;
      y = Math.max(minY, Math.min(maxY, rawY));
    } else {
      y = topPad + (availH - (graphBounds.top + graphBounds.bottom) * focusScale) / 2;
    }

    return {
      x: size.width / 2 - focusX * focusScale,
      y,
      scale: focusScale
    };
  }, [bottomPad, byFile, cameraAnchor, edges, fitted, graphBounds, graphContentWidth, isBlueprintLens, nodes, size]);

  const camera = manualCamera ?? auto;
  const cameraRef = useRef(camera);
  cameraRef.current = camera;

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize({ width, height });
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setCollapsedModules(new Set());
  }, [session?.id]);

  useEffect(() => {
    setManualCamera(null);
    setHoveredFile(null);
    setHoveredEdgeId(null);
    setHoveredBlueprintFlowId(null);
  }, [session?.id, session?.activeStepIndex, showBlast, showCandidates, revealScope, graphLens]);

  const handleToggleModuleCollapse = useCallback((moduleId: string) => {
    setCollapsedModules((prev) => {
      const next = new Set(prev);
      if (next.has(moduleId)) next.delete(moduleId);
      else next.add(moduleId);
      return next;
    });
  }, []);

  const handleToggleCollapseAllModules = useCallback(() => {
    setCollapsedModules((prev) => {
      const allIds = domains.map((d) => d.id);
      if (!allIds.length) return new Set();
      const allCollapsed = allIds.every((id) => prev.has(id));
      return allCollapsed ? new Set() : new Set(allIds);
    });
  }, [domains]);

  const resolveExportTheme = (): "dark" | "light" =>
    typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light"
      ? "light"
      : "dark";

  const exportDiagramTitle =
    session?.title || graph?.repoName || (isBlueprintLens ? "project-blueprint" : "thought-tour-graph");

  const handleExportSvg = useCallback(() => {
    const svg = canvas.current?.querySelector("svg");
    if (!svg) return;
    downloadGraphSvg(svg, {
      bounds: graphBounds,
      title: exportDiagramTitle,
      theme: resolveExportTheme()
    });
  }, [exportDiagramTitle, graphBounds]);

  const handleExportPng = useCallback(() => {
    const svg = canvas.current?.querySelector("svg");
    if (!svg) return;
    setExportingImage(true);
    void downloadGraphPng(svg, {
      bounds: graphBounds,
      title: exportDiagramTitle,
      theme: resolveExportTheme(),
      scale: 2
    })
      .catch(() => undefined)
      .finally(() => setExportingImage(false));
  }, [exportDiagramTitle, graphBounds]);

  useEffect(() => {
    const sessionId = session?.id;
    const stepIndex = session?.activeStepIndex;
    const currentPrimary =
      (stepIndex !== undefined && stepIndex >= 0
        ? session?.steps[stepIndex]?.primaryFile
        : undefined) ??
      lastStepFile ??
      undefined;

    const prev = prevStepRef.current;
    if (!sessionId || stepIndex === undefined || stepIndex < 0) {
      prevStepRef.current = { sessionId, stepIndex, primaryFile: currentPrimary };
      setTransitionFx(null);
      return;
    }

    if (
      prev.sessionId === sessionId &&
      prev.stepIndex !== undefined &&
      prev.stepIndex !== stepIndex
    ) {
      const direction = stepIndex > prev.stepIndex ? "forward" : "backward";
      let fromFile =
        prev.primaryFile && prev.primaryFile !== currentPrimary
          ? prev.primaryFile
          : undefined;
      if (!prev.primaryFile && !fromFile && direction === "forward" && currentPrimary) {
        const activeTrail = edges.find(
          (edge) =>
            edge.kind === "trail" &&
            edge.active &&
            edge.to === currentPrimary
        );
        fromFile = activeTrail?.from;
      }

      const nextKey = ++fxSeqRef.current;
      setArrivalKey(nextKey);
      if (fromFile && currentPrimary && fromFile !== currentPrimary) {
        setTransitionFx({
          key: nextKey,
          fromFile,
          toFile: currentPrimary,
          direction
        });
      } else {
        setTransitionFx(null);
      }
    } else if (prev.sessionId !== sessionId) {
      setTransitionFx(null);
    }

    prevStepRef.current = { sessionId, stepIndex, primaryFile: currentPrimary };
  }, [edges, lastStepFile, session]);

  useEffect(() => {
    if (!legendOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLegendOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [legendOpen]);

  useEffect(() => {
    const target = canvas.current;
    if (!target || !activeLensHasItems) return;
    function onWheel(event: WheelEvent) {
      event.preventDefault();
      if (!target) return;
      const cur = cameraRef.current;
      if (event.ctrlKey || event.metaKey) {
        const rect = target.getBoundingClientRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        const factor = event.deltaY < 0 ? 1.09 : 0.92;
        const minScale = Math.min(0.24, fitted.scale);
        const nextScale = Math.max(minScale, Math.min(2.1, cur.scale * factor));
        const ratio = nextScale / cur.scale;
        setManualCamera({
          x: mx - (mx - cur.x) * ratio,
          y: my - (my - cur.y) * ratio,
          scale: nextScale
        });
      } else {
        setManualCamera({
          x: cur.x - event.deltaX,
          y: cur.y - event.deltaY,
          scale: cur.scale
        });
      }
    }
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => target.removeEventListener("wheel", onWheel);
  }, [activeLensHasItems, fitted.scale]);

  const zoomBy = useCallback(
    (factor: number) => {
      const cur = cameraRef.current;
      const scale = Math.max(Math.min(0.24, fitted.scale), Math.min(2.1, cur.scale * factor));
      const ratio = scale / cur.scale;
      const x = size.width / 2;
      const y = size.height / 2;
      setManualCamera({ x: x - (x - cur.x) * ratio, y: y - (y - cur.y) * ratio, scale });
    },
    [fitted.scale, size.height, size.width]
  );

  function startPan(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || (event.target as Element).closest("[data-file], [data-blueprint-module], [data-domain-toggle]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setHoveredEdgeId(null);
    setHoveredBlueprintFlowId(null);
    drag.current = { x: event.clientX, y: event.clientY, camera };
    setDragging(true);
  }

  function movePan(event: PointerEvent<SVGSVGElement>) {
    const start = drag.current;
    if (!start) return;
    setManualCamera({
      x: start.camera.x + event.clientX - start.x,
      y: start.camera.y + event.clientY - start.y,
      scale: start.camera.scale
    });
  }

  function endPan() {
    drag.current = null;
    setDragging(false);
  }

  const counts = useMemo(() => {
    let spine = 0;
    let visibleCandidates = 0;
    for (const n of nodes) {
      if (n.lane === "spine") spine++;
      else if (n.kind === "candidate" && !n.excluded) visibleCandidates++;
    }
    return { spine, visibleCandidates };
  }, [nodes]);

  const streaming = session?.status === "running" || session?.status === "watching";
  const hasSteps = !!session?.steps.length;
  const activeStepIdx = session && session.activeStepIndex >= 0 ? session.activeStepIndex : 0;
  const pendingSteps =
    session && session.activeStepIndex >= 0
      ? Math.max(0, session.steps.length - 1 - session.activeStepIndex)
      : 0;
  const hasHiddenOrShownCandidates =
    hiddenCandidates.length > 0 || (showCandidates && counts.visibleCandidates > 0);
  const coveredBpCount = useMemo(
    () =>
      blueprintGraph.modules.filter(
        (m) => m.coverageStatus === "active" || m.coverageStatus === "visited"
      ).length,
    [blueprintGraph.modules]
  );

  return (
    <div className={`exploration-canvas${dragging ? " dragging" : ""}`}>
      {(nodes.length > 0 || hasBlueprint || excludedCandidates.length > 0) && (
        <GraphToolbar
          hasBlueprint={hasBlueprint}
          isBlueprintLens={isBlueprintLens}
          streaming={streaming}
          hasSteps={hasSteps}
          nodeCount={nodes.length}
          spineCount={counts.spine}
          domainCount={domains.length}
          blueprintLayerCount={blueprintGraph.layers.length}
          blueprintModuleCount={blueprintGraph.modules.length}
          coveredBlueprintCount={coveredBpCount}
          hasHiddenOrShownCandidates={hasHiddenOrShownCandidates}
          showCandidates={showCandidates}
          hiddenCandidateCount={hiddenCandidates.length}
          visibleCandidateCount={counts.visibleCandidates}
          showExcluded={showExcluded}
          excludedCandidates={excludedCandidates}
          revealScope={revealScope}
          effectiveRevealScope={effectiveRevealScope}
          hasMultiplePhases={hasMultiplePhases}
          hasSession={Boolean(session)}
          canClearSession={Boolean(onClearSession)}
          collapsedModuleCount={domains.filter((d) => d.collapsed).length}
          exportingImage={exportingImage}
          onChangeLens={setGraphLens}
          onToggleCandidates={() => setShowCandidates((v) => !v)}
          onToggleExcluded={() => setShowExcluded((v) => !v)}
          onToggleCollapseAllModules={handleToggleCollapseAllModules}
          onExportSvg={handleExportSvg}
          onExportPng={handleExportPng}
          onChangeRevealScope={setRevealScope}
          onClearSession={onClearSession}
        />
      )}

      <div className="exploration-stage" ref={canvas}>
        {isBlueprintLens ? (
          <BlueprintLayer
            markerPrefix={markerPrefix}
            blueprintGraph={blueprintGraph}
            camera={camera}
            size={size}
            dragging={dragging}
            selectedBlueprintModId={selectedBlueprintModId}
            hoveredBlueprintFlowId={hoveredBlueprintFlowId}
            onStartPan={startPan}
            onMovePan={movePan}
            onEndPan={endPan}
            onHoverFlow={setHoveredBlueprintFlowId}
            onToggleSelectModule={(modId) =>
              setSelectedBlueprintModId((cur) => (cur === modId ? null : modId))
            }
            onSelectFile={onSelectFile}
            onSelectStep={onSelectStep}
          />
        ) : !nodes.length ? (
          <div className="exploration-empty" role="status">
            <div className={`exploration-origin${streaming ? " is-pulsing" : ""}`} aria-hidden="true">
              <i />
            </div>
            <p>
              {hasSteps
                ? "到这一步尚未触及具体代码文件"
                : streaming
                  ? "模型思考中，代码链路将随探索逐步搭建…"
                  : "链路图随模型思考逐步搭建"}
            </p>
            <span>
              {hasSteps
                ? pendingSteps > 0
                  ? `后面已有 ${pendingSteps} 步已就绪，点击「下一步」高亮定位节点与路径`
                  : "点击步骤可高亮定位对应节点与路径"
                : streaming
                  ? "竖向模块域、源码符号与调用路径将随阅读实时浮现"
                  : "不展开全仓蜘蛛网，随着模型阅读推进逐步搭建竖向代码链路，点击步骤即可高亮对应节点与路径。"}
            </span>

            {hasSteps && pendingSteps > 0 && onNextStep && (
              <button
                type="button"
                className="btn btn-primary exploration-next-btn"
                onClick={onNextStep}
              >
                查看下一步 (+{pendingSteps})
              </button>
            )}

            {graph && !hasSteps && !streaming && (onQuickTask || onStartOnboardingTour || hasBlueprint) && (
              <div className="starter-chips" aria-label="快捷示例任务">
                {onStartOnboardingTour && (
                  <button
                    type="button"
                    className="starter-chip is-blueprint"
                    disabled={creatingOnboardingTour}
                    onClick={onStartOnboardingTour}
                    title="无需 API Key，按入口 → 契约 → 核心主干 → 界面集成一键生成全景架构导览"
                  >
                    {creatingOnboardingTour ? "正在生成入门导览…" : "一键生成仓库入门导览"}
                  </button>
                )}
                {hasBlueprint && (
                  <button
                    type="button"
                    className="starter-chip is-blueprint"
                    onClick={() => setGraphLens("blueprint")}
                  >
                    查看项目架构蓝图
                  </button>
                )}
                {onQuickTask &&
                  STARTER_TASKS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="starter-chip"
                      onClick={() => onQuickTask(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
              </div>
            )}
          </div>
        ) : (
          <TrailLayer
            markerPrefix={markerPrefix}
            graph={graph}
            nodes={nodes}
            edges={edges}
            domains={domains}
            byFile={byFile}
            displayedFile={displayedFile}
            activeStepIdx={activeStepIdx}
            streaming={streaming}
            camera={camera}
            size={size}
            dragging={dragging}
            hoveredFile={hoveredFile}
            focusedFile={focusedFile}
            hoveredEdgeId={hoveredEdgeId}
            legendOpen={legendOpen}
            reducedMotion={reducedMotion}
            arrivalKey={arrivalKey}
            transitionFx={transitionFx}
            onStartPan={startPan}
            onMovePan={movePan}
            onEndPan={endPan}
            onHoverFile={setHoveredFile}
            onFocusFile={setFocusedFile}
            onHoverEdge={setHoveredEdgeId}
            onSetManualCamera={setManualCamera}
            onSelectFile={onSelectFile}
            onSelectStep={onSelectStep}
            onToggleModuleCollapse={handleToggleModuleCollapse}
          />
        )}

        {activeLensHasItems && (
          <div className="exploration-controls" role="group" aria-label={isBlueprintLens ? "架构蓝图视图" : "探索图视图"}>
            {!isBlueprintLens && (
              <button
                type="button"
                className="btn-icon"
                title="居中当前步骤节点"
                aria-label="居中当前步骤节点"
                disabled={!cameraAnchor}
                onClick={() => cameraAnchor && setManualCamera(center(cameraAnchor, size))}
              >
                <Crosshair size={14} />
              </button>
            )}
            <button
              type="button"
              className="btn-icon"
              title={isBlueprintLens ? "适应整张项目蓝图" : "适应整条链路图"}
              aria-label={isBlueprintLens ? "适应整张项目蓝图" : "适应整条链路图"}
              onClick={() => setManualCamera(fitted)}
            >
              <Maximize size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              title="缩小 (⌘/Ctrl+滚轮)"
              aria-label="缩小"
              onClick={() => zoomBy(0.82)}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              title="放大 (⌘/Ctrl+滚轮)"
              aria-label="放大"
              onClick={() => zoomBy(1.22)}
            >
              <Plus size={14} />
            </button>
            {!isBlueprintLens && (
              <button
                type="button"
                className={`btn-icon${legendOpen ? " active" : ""}`}
                title="按需查看图例说明"
                aria-label="图例说明"
                aria-expanded={legendOpen}
                onClick={() => setLegendOpen((v) => !v)}
              >
                <HelpCircle size={14} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
