import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent
} from "react";
import { Crosshair, HelpCircle, Layers, Maximize, Minus, Plus, RotateCcw } from "lucide-react";
import type { CodeGraph, TourSession } from "@thought-tour/shared";
import {
  buildExplorationGraph,
  describeExplorationEdge,
  type ExplorationEdge,
  type ExplorationNode,
  type ExplorationNodeKind
} from "../lib/explorationGraph.js";

interface CodeGraphViewProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  displayedFile: string | null;
  lastStepFile: string | null;
  showBlast: boolean;
  onSelectFile: (relPath: string) => void;
  onNextStep?: () => void;
  onQuickTask?: (task: string) => void;
  onClearSession?: () => void;
}

interface Size {
  width: number;
  height: number;
}

interface Camera {
  x: number;
  y: number;
  scale: number;
}

const STARTER_TASKS = [
  "梳理项目入口与主调用链",
  "追踪 API 路由与核心状态流转",
  "分析核心模块间的依赖边界"
];

const KIND_LABELS: Record<ExplorationNodeKind, string> = {
  visited: "已访问",
  edited: "编辑 / 改动目标",
  candidate: "搜索线索",
  dependency: "关联依赖",
  blast: "影响范围"
};

function fit(
  nodes: ExplorationNode[],
  domains: Array<{ x: number; y: number; width: number; height: number }>,
  { width, height }: Size
): Camera {
  if (!nodes.length || width <= 0 || height <= 0) {
    return { x: 24, y: 56, scale: 1 };
  }
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;

  for (const d of domains) {
    left = Math.min(left, d.x);
    right = Math.max(right, d.x + d.width);
    top = Math.min(top, d.y);
    bottom = Math.max(bottom, d.y + d.height);
  }
  for (const node of nodes) {
    left = Math.min(left, node.x);
    right = Math.max(right, node.x + node.width);
    top = Math.min(top, node.y);
    bottom = Math.max(bottom, node.y + node.height);
  }

  const padX = 72;
  const padY = 108;
  const scale = Math.min(
    1,
    Math.max(
      0.26,
      Math.min(
        Math.max(1, width - padX) / Math.max(1, right - left),
        Math.max(1, height - padY) / Math.max(1, bottom - top)
      )
    )
  );
  return {
    x: (width - (left + right) * scale) / 2,
    y: (height - (top + bottom) * scale) / 2,
    scale
  };
}

function center(node: ExplorationNode, size: Size, scale = 0.96): Camera {
  return {
    x: size.width / 2 - (node.x + node.width / 2) * scale,
    y: size.height / 2 - (node.y + node.height / 2) * scale,
    scale
  };
}

function edgeGeometry(
  from: ExplorationNode,
  to: ExplorationNode,
  kind: ExplorationEdge["kind"]
): { d: string; midX: number; midY: number } {
  const offset =
    kind === "dependency" ? 8 : kind === "clue" ? -8 : kind === "blast" ? -12 : 0;

  if (from === to) {
    return {
      d: `M ${from.x + from.width - 22} ${from.y} c 30 -34 42 -22 22 10`,
      midX: from.x + from.width + 8,
      midY: from.y - 16
    };
  }

  // Same module column: bow cleanly out the right gutter so vertical cards aren't crossed
  if (Math.abs(from.x - to.x) < 12) {
    const x1 = from.x + from.width;
    const x2 = to.x + to.width;
    const y1 = from.y + from.height / 2 + offset * 0.5;
    const y2 = to.y + to.height / 2 + offset * 0.5;
    const bow = Math.min(54, 24 + Math.abs(y2 - y1) * 0.14) + Math.abs(offset);
    const ctrlX = Math.max(x1, x2) + bow;
    return {
      d: `M ${x1} ${y1} C ${ctrlX} ${y1}, ${ctrlX} ${y2}, ${x2} ${y2}`,
      midX: Math.max(x1, x2) + bow * 0.72,
      midY: (y1 + y2) / 2
    };
  }

  const forward = to.x > from.x;
  const x1 = forward ? from.x + from.width : from.x;
  const x2 = forward ? to.x : to.x + to.width;
  const y1 = from.y + from.height / 2 + offset * 0.6;
  const y2 = to.y + to.height / 2 + offset * 0.6;
  const bend = (x2 - x1) * 0.46;
  const lift = kind === "trail" && Math.abs(y1 - y2) < 10 ? -16 : 0;
  return {
    d: `M ${x1} ${y1} C ${x1 + bend} ${y1 + lift}, ${x2 - bend} ${y2 + lift}, ${x2} ${y2}`,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2 + lift * 0.75
  };
}

const basename = (path: string) => path.split("/").at(-1) ?? path;

function clipText(text: string, width: number, charPx = 6.9) {
  const chars = Array.from(text);
  const max = Math.max(8, Math.floor(width / charPx));
  return chars.length > max
    ? `${chars.slice(0, max - 7).join("")}…${chars.slice(-6).join("")}`
    : chars.join("");
}

function shortName(file: string, width: number) {
  return clipText(basename(file), width, 6.9);
}

function EdgeLegendGlyph({ kind }: { kind: ExplorationEdge["kind"] }) {
  return (
    <svg
      width="24"
      height="10"
      viewBox="0 0 24 10"
      className={`legend-swatch-svg is-${kind}`}
      aria-hidden="true"
    >
      <line x1="1" y1="5" x2={kind === "clue" ? "23" : "18"} y2="5" />
      {kind !== "clue" && <path d="M 16 1.5 L 23 5 L 16 8.5 Z" className="legend-swatch-arrow" />}
    </svg>
  );
}

export function CodeGraphView({
  graph,
  session,
  displayedFile,
  lastStepFile,
  showBlast,
  onSelectFile,
  onNextStep,
  onQuickTask,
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

  const { nodes, edges, domains, hiddenCandidates } = useMemo(
    () => buildExplorationGraph(graph, session, { showBlast, showCandidates }),
    [graph, session, showBlast, showCandidates]
  );

  const byFile = useMemo(() => new Map(nodes.map((node) => [node.file, node])), [nodes]);
  const metadata = useMemo(() => new Map(graph?.nodes.map((node) => [node.id, node])), [graph]);
  const inspectKey = hoveredFile ?? focusedFile;
  const hoveredNode = hoveredEdgeId ? undefined : byFile.get(inspectKey ?? "");
  const hoveredEdge =
    !dragging && hoveredEdgeId
      ? edges.find((edge) => edge.id === hoveredEdgeId) ?? null
      : null;
  const hoveredEdgeFrom = hoveredEdge ? byFile.get(hoveredEdge.from) : undefined;
  const hoveredEdgeTo = hoveredEdge ? byFile.get(hoveredEdge.to) : undefined;
  const hoveredEdgeGeom =
    hoveredEdge && hoveredEdgeFrom && hoveredEdgeTo
      ? edgeGeometry(hoveredEdgeFrom, hoveredEdgeTo, hoveredEdge.kind)
      : null;
  const hoveredEdgeInfo = useMemo(
    () => (hoveredEdge ? describeExplorationEdge(hoveredEdge, graph) : null),
    [graph, hoveredEdge]
  );
  const hasClueEdges = useMemo(() => edges.some((edge) => edge.kind === "clue"), [edges]);
  const hasBlastEdges = useMemo(() => edges.some((edge) => edge.kind === "blast"), [edges]);
  const cameraAnchor = (lastStepFile ? byFile.get(lastStepFile) : undefined) ?? nodes[0];
  const fitted = useMemo(() => fit(nodes, domains, size), [domains, nodes, size]);
  const auto =
    fitted.scale < 0.65 && cameraAnchor
      ? center(cameraAnchor, size, 0.86)
      : fitted;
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
    setManualCamera(null);
    setHoveredFile(null);
    setHoveredEdgeId(null);
  }, [session?.id, session?.activeStepIndex, showBlast, showCandidates]);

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
      if (!fromFile && direction === "forward" && currentPrimary) {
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

  // Cursor-centered non-passive wheel zoom
  useEffect(() => {
    const target = canvas.current;
    if (!target || !nodes.length) return;
    function onWheel(event: WheelEvent) {
      event.preventDefault();
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const cur = cameraRef.current;
      const factor = event.deltaY < 0 ? 1.09 : 0.92;
      const minScale = Math.min(0.24, fitted.scale);
      const nextScale = Math.max(minScale, Math.min(2.1, cur.scale * factor));
      const ratio = nextScale / cur.scale;
      setManualCamera({
        x: mx - (mx - cur.x) * ratio,
        y: my - (my - cur.y) * ratio,
        scale: nextScale
      });
    }
    target.addEventListener("wheel", onWheel, { passive: false });
    return () => target.removeEventListener("wheel", onWheel);
  }, [fitted.scale, nodes.length]);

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
    if (event.button !== 0 || (event.target as Element).closest("[data-file]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setHoveredEdgeId(null);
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
      if (n.kind === "visited" || n.kind === "edited" || n.kind === "dependency") spine++;
      else if (n.kind === "candidate") visibleCandidates++;
    }
    return { spine, visibleCandidates };
  }, [nodes]);

  const streaming = session?.status === "running" || session?.status === "watching";
  const hasSteps = !!session?.steps.length;
  const pendingSteps =
    session && session.activeStepIndex >= 0
      ? Math.max(0, session.steps.length - 1 - session.activeStepIndex)
      : 0;
  const activeTrailWithLabel = edges.find(
    (edge) => edge.kind === "trail" && edge.active && edge.label
  );
  const activeTrailGeom =
    activeTrailWithLabel &&
    byFile.get(activeTrailWithLabel.from) &&
    byFile.get(activeTrailWithLabel.to)
      ? edgeGeometry(
          byFile.get(activeTrailWithLabel.from)!,
          byFile.get(activeTrailWithLabel.to)!,
          "trail"
        )
      : null;

  const hasHiddenOrShownCandidates = hiddenCandidates.length > 0 || (showCandidates && counts.visibleCandidates > 0);

  return (
    <div className={`exploration-canvas${dragging ? " dragging" : ""}`} ref={canvas}>
      {!nodes.length ? (
        <div className="exploration-empty" role="status">
          <div className={`exploration-origin${streaming ? " is-pulsing" : ""}`} aria-hidden="true">
            <i />
          </div>
          <p>
            {hasSteps
              ? "到这一步尚未触及具体代码文件"
              : streaming
                ? "模型探索中，等待发现首个文件…"
                : "图谱随模型探索逐步浮现"}
          </p>
          <span>
            {hasSteps
              ? pendingSteps > 0
                ? `后面已有 ${pendingSteps} 步已就绪，点击「下一步」逐步展开`
                : "点击「下一步」查看模型首次定位到的文件"
              : streaming
                ? "模块域与函数焦点会随模型的阅读轨迹依次浮现"
                : "开局不暴露全仓蜘蛛网 — 探索到的模块域、依赖边与焦点符号会逐步显影。"}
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

          {graph && !hasSteps && !streaming && onQuickTask && (
            <div className="starter-chips" aria-label="快捷示例任务">
              {STARTER_TASKS.map((prompt) => (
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
        <>
          <div className="exploration-hud-top">
            <div className="exploration-hud-left">
              <div className="exploration-status-pill">
                <span>{domains.length} 模块域 · {counts.spine} 核心节点</span>
              </div>
              {hasHiddenOrShownCandidates && (
                <button
                  type="button"
                  className={`exploration-clue-toggle${showCandidates ? " active" : ""}`}
                  onClick={() => setShowCandidates((v) => !v)}
                  title={
                    showCandidates
                      ? "收起未深入精读的搜索候选线索"
                      : "在探索图中展开全部搜索候选线索"
                  }
                >
                  <Layers size={11} />
                  <span>
                    {showCandidates
                      ? `收起候选 (${counts.visibleCandidates})`
                      : `+${hiddenCandidates.length} 候选线索`}
                  </span>
                </button>
              )}
            </div>

            {session && onClearSession && (
              <button
                type="button"
                className="exploration-clear-btn"
                onClick={onClearSession}
                title="清空当前探索图，回到空白画布"
                aria-label="清空当前探索图"
              >
                <RotateCcw size={12} />
                <span>清空</span>
              </button>
            )}
          </div>

          <svg
            className="exploration-svg"
            aria-label="已探索的代码文件"
            onPointerDown={startPan}
            onPointerMove={movePan}
            onLostPointerCapture={endPan}
          >
            <defs>
              {(["dependency", "clue", "trail", "blast"] as const).map((kind) => (
                <marker
                  key={kind}
                  id={`${markerPrefix}-${kind}`}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path className={`edge-arrow ${kind}`} d="M0 0 L8 4 L0 8 Z" />
                </marker>
              ))}
            </defs>

            <g
              className="exploration-camera"
              style={{
                transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`
              }}
            >
              {/* Emergent Module Domains */}
              <g className="exploration-domains" aria-hidden="true">
                {domains.map((domain) => (
                  <g
                    key={domain.id}
                    className="exploration-domain-wrap"
                    style={{ transform: `translate(${domain.x}px, ${domain.y}px)` }}
                  >
                    <rect
                      className="domain-zone"
                      width={domain.width}
                      height={domain.height}
                      rx={14}
                      fill={`${domain.color}0a`}
                      stroke={`${domain.color}42`}
                    />
                    <circle cx={15} cy={19} r={3.5} fill={domain.color} fillOpacity={0.9} />
                    <text
                      x={25}
                      y={19}
                      dominantBaseline="central"
                      className="domain-title"
                      fill={domain.color}
                    >
                      {clipText(domain.name, domain.width - 42, 6.8)}
                    </text>
                  </g>
                ))}
              </g>

              {/* Edges with Hover Illumination & Arrow Hit Targets */}
              <g className="exploration-edges">
                {edges.map((edge) => {
                  const fromNode = byFile.get(edge.from);
                  const toNode = byFile.get(edge.to);
                  if (!fromNode || !toNode) return null;
                  const { d } = edgeGeometry(fromNode, toNode, edge.kind);
                  const isHoveredEdge = hoveredEdge?.id === edge.id;
                  const relatedNodeHover =
                    !hoveredEdge &&
                    inspectKey !== null &&
                    (edge.from === inspectKey || edge.to === inspectKey);
                  const hoverClass = hoveredEdge
                    ? isHoveredEdge
                      ? " is-lit"
                      : " is-dim"
                    : inspectKey
                      ? relatedNodeHover
                        ? " is-lit"
                        : " is-dim"
                      : "";
                  const desc = describeExplorationEdge(edge, graph);
                  return (
                    <g key={edge.id} className="exploration-edge-group">
                      <path
                        className={`exploration-edge ${edge.kind}${edge.active ? " is-current" : ""}${hoverClass}`}
                        d={d}
                        markerEnd={
                          edge.kind === "clue" ? undefined : `url(#${markerPrefix}-${edge.kind})`
                        }
                      />
                      <path
                        className="exploration-edge-hit"
                        d={d}
                        aria-label={`${desc.badge}：${desc.direction} — ${desc.detail}`}
                        onMouseEnter={() => {
                          setHoveredFile(null);
                          setHoveredEdgeId(edge.id);
                        }}
                        onMouseLeave={() =>
                          setHoveredEdgeId((current) => (current === edge.id ? null : current))
                        }
                      >
                        <title>{`${desc.badge} · ${desc.direction}\n${desc.detail}`}</title>
                      </path>
                    </g>
                  );
                })}
              </g>

              {/* Step-to-Step Trail Beam & Comet */}
              {!reducedMotion &&
                transitionFx &&
                byFile.get(transitionFx.fromFile) &&
                byFile.get(transitionFx.toFile) &&
                (() => {
                  const fromNode = byFile.get(transitionFx.fromFile)!;
                  const toNode = byFile.get(transitionFx.toFile)!;
                  const { d } = edgeGeometry(fromNode, toNode, "trail");
                  return (
                    <g
                      key={`fx-${transitionFx.key}`}
                      className="step-transition-fx"
                      aria-hidden="true"
                    >
                      <path
                        d={d}
                        pathLength={1}
                        className={`trail-draw-beam is-${transitionFx.direction}`}
                      />
                      <circle r="9" className="trail-comet-glow">
                        <animateMotion
                          dur="0.52s"
                          repeatCount="1"
                          fill="freeze"
                          calcMode="spline"
                          keyTimes="0;1"
                          keySplines="0.22 1 0.36 1"
                          path={d}
                        />
                      </circle>
                      <circle r="4" className="trail-comet">
                        <animateMotion
                          dur="0.52s"
                          repeatCount="1"
                          fill="freeze"
                          calcMode="spline"
                          keyTimes="0;1"
                          keySplines="0.22 1 0.36 1"
                          path={d}
                        />
                      </circle>
                    </g>
                  );
                })()}

              {/* Active Trail Micro Label */}
              {activeTrailWithLabel?.label && activeTrailGeom && (
                <g
                  className="edge-transition-pill"
                  transform={`translate(${activeTrailGeom.midX} ${activeTrailGeom.midY})`}
                  aria-hidden="true"
                >
                  {(() => {
                    const text = activeTrailWithLabel.label!;
                    const w = Math.max(52, text.length * 10 + 18);
                    return (
                      <>
                        <rect x={-w / 2} y={-10} width={w} height={20} rx={10} />
                        <text x={0} y={0} textAnchor="middle" dominantBaseline="central">
                          {text}
                        </text>
                      </>
                    );
                  })()}
                </g>
              )}

              {/* Architectural File & Active Symbol Cards */}
              {nodes.map((entry) => {
                const stepNumber =
                  (entry.active ? session?.activeStepIndex ?? 0 : entry.visitedAt ?? entry.firstStep) +
                  1;
                const showBadge =
                  entry.kind === "visited" || entry.kind === "edited" || entry.active;
                const badge = showBadge ? `#${stepNumber}` : "";
                const badgeWidth = badge.length * 7 + 10;
                const labelWidth = entry.width - 30 - (badge ? badgeWidth + 8 : 0);
                const showSymbolRow =
                  entry.active &&
                  (entry.focusedSymbols.length > 0 || Boolean(entry.focusRangeLabel));
                const isEdgeEndpoint =
                  hoveredEdge !== null &&
                  (hoveredEdge.from === entry.file || hoveredEdge.to === entry.file);
                const isEdgeDim = hoveredEdge !== null && !isEdgeEndpoint;

                return (
                  <g
                    key={entry.file}
                    className="exploration-node-wrap"
                    style={{ transform: `translate(${entry.x}px, ${entry.y}px)` }}
                  >
                    <g
                      data-file={entry.file}
                      role="button"
                      tabIndex={0}
                      aria-label={`打开 ${entry.file}`}
                      aria-current={entry.active ? "step" : undefined}
                      className={`exploration-node ${entry.kind}${entry.active ? " is-current" : ""}${entry.affected ? " is-affected" : ""}${displayedFile === entry.file ? " is-open" : ""}${entry.newlyDiscovered ? " is-new" : ""}${isEdgeEndpoint ? " is-edge-endpoint" : ""}${isEdgeDim ? " is-edge-dim" : ""}`}
                      onMouseEnter={() => {
                        setHoveredEdgeId(null);
                        setHoveredFile(entry.file);
                      }}
                      onMouseLeave={() => setHoveredFile(null)}
                      onFocus={() => {
                        setFocusedFile(entry.file);
                        const left = camera.x + entry.x * camera.scale;
                        const top = camera.y + entry.y * camera.scale;
                        if (
                          left < 0 ||
                          top < 0 ||
                          left + entry.width * camera.scale > size.width ||
                          top + entry.height * camera.scale > size.height
                        ) {
                          setManualCamera(center(entry, size, camera.scale));
                        }
                      }}
                      onBlur={() => setFocusedFile(null)}
                      onClick={() => onSelectFile(entry.file)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelectFile(entry.file);
                        }
                      }}
                    >
                      {entry.active && !reducedMotion && arrivalKey > 0 && (
                        <rect
                          key={`ripple-${arrivalKey}`}
                          className="node-arrival-ripple"
                          x="-5"
                          y="-5"
                          width={entry.width + 10}
                          height={entry.height + 10}
                          rx="14"
                        />
                      )}
                      <rect
                        className="node-halo"
                        x="-4"
                        y="-4"
                        width={entry.width + 8}
                        height={entry.height + 8}
                        rx="13"
                      />
                      <rect
                        className="node-body"
                        width={entry.width}
                        height={entry.height}
                        rx="9"
                      />
                      {/* Left Module Accent Strip */}
                      <rect
                        x="1.5"
                        y="7"
                        width="3"
                        height={entry.height - 14}
                        rx="1.5"
                        fill={entry.moduleColor}
                        opacity={entry.kind === "candidate" ? 0.55 : 0.92}
                      />
                      <circle className="node-indicator" cx="14" cy={20} r="2.7" />
                      <svg x="23" y="0" width={labelWidth} height={42} overflow="hidden">
                        <text
                          y={entry.displaySublabel ? 15 : 21}
                          dominantBaseline="central"
                          className="node-name"
                        >
                          {shortName(entry.file, labelWidth)}
                        </text>
                        {entry.displaySublabel && (
                          <text y={30} dominantBaseline="central" className="node-sublabel">
                            {clipText(entry.displaySublabel, labelWidth, 5.8)}
                          </text>
                        )}
                      </svg>
                      {badge && (
                        <g className="node-step">
                          <rect
                            x={entry.width - badgeWidth - 8}
                            y="12"
                            width={badgeWidth}
                            height="18"
                            rx="4"
                          />
                          <text
                            x={entry.width - badgeWidth / 2 - 8}
                            y="21"
                            textAnchor="middle"
                            dominantBaseline="central"
                          >
                            {badge}
                          </text>
                        </g>
                      )}

                      {showSymbolRow && (
                        <g className="node-symbol-bar" transform="translate(10, 42)">
                          <line
                            x1="0"
                            y1="0"
                            x2={entry.width - 20}
                            y2="0"
                            className="node-symbol-divider"
                          />
                          <text x="0" y="13" dominantBaseline="central" className="node-symbol-text">
                            {entry.focusedSymbols.length > 0
                              ? `ƒ ${clipText(entry.focusedSymbols.join(" · "), entry.width - 74, 5.8)}`
                              : "当前聚焦片段"}
                          </text>
                          {entry.focusRangeLabel && (
                            <text
                              x={entry.width - 20}
                              y="13"
                              textAnchor="end"
                              dominantBaseline="central"
                              className="node-range-text"
                            >
                              {entry.focusRangeLabel}
                            </text>
                          )}
                        </g>
                      )}
                    </g>
                  </g>
                );
              })}
            </g>
          </svg>

          {hoveredEdge && hoveredEdgeInfo && hoveredEdgeGeom && size.width > 0 && (() => {
            const rawX = camera.x + hoveredEdgeGeom.midX * camera.scale;
            const rawY = camera.y + hoveredEdgeGeom.midY * camera.scale;
            const cardWidth = Math.min(316, Math.max(220, size.width - 24));
            const left = Math.max(12, Math.min(size.width - cardWidth - 12, rawX - cardWidth / 2));
            const placeBelow = rawY < 160;
            const top = placeBelow
              ? Math.min(Math.max(48, size.height - 96), Math.max(48, rawY + 14))
              : Math.max(120, Math.min(Math.max(120, size.height - 54), rawY - 14));
            const showFullPaths =
              hoveredEdge.from.includes("/") || hoveredEdge.to.includes("/");
            return (
              <div
                className={`exploration-edge-tooltip${placeBelow ? "" : " is-above"}`}
                style={{ left: `${left}px`, top: `${top}px`, width: `${cardWidth}px` }}
                role="status"
              >
                <div className="edge-tooltip-header">
                  <EdgeLegendGlyph kind={hoveredEdge.kind} />
                  <span className={`edge-tooltip-badge is-${hoveredEdge.kind}`}>
                    {hoveredEdgeInfo.badge}
                  </span>
                </div>
                <div className="edge-tooltip-direction">{hoveredEdgeInfo.direction}</div>
                {showFullPaths && (
                  <div className="edge-tooltip-paths">
                    {hoveredEdge.from} → {hoveredEdge.to}
                  </div>
                )}
                <p className="edge-tooltip-detail">{hoveredEdgeInfo.detail}</p>
                {hoveredEdgeInfo.symbolsHint && (
                  <div className="edge-tooltip-symbols">{hoveredEdgeInfo.symbolsHint}</div>
                )}
              </div>
            );
          })()}

          {hoveredNode && (
            <div className="exploration-file-meta" role="status" title={hoveredNode.file}>
              <span>{hoveredNode.file}</span>
              <small>
                {[
                  hoveredNode.moduleId,
                  KIND_LABELS[hoveredNode.kind],
                  hoveredNode.reason,
                  hoveredNode.focusedSymbols.length
                    ? `ƒ ${hoveredNode.focusedSymbols.join(", ")}`
                    : null,
                  metadata.get(hoveredNode.file)?.language,
                  hoveredNode.steps.length
                    ? hoveredNode.steps.map((index) => `#${index + 1}`).join(" · ")
                    : null
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </div>
          )}

          <div className="exploration-legend-bar" aria-label="连线图例摘要">
            <span className="legend-bar-item" title="import / export / require 静态代码依赖">
              <EdgeLegendGlyph kind="dependency" />
              <span>代码依赖</span>
            </span>
            <span className="legend-bar-item" title="模型阅读或编辑的先后跳转路径">
              <EdgeLegendGlyph kind="trail" />
              <span>探索轨迹</span>
            </span>
            {hasClueEdges && (
              <span className="legend-bar-item" title="探索过程中搜到的候选线索">
                <EdgeLegendGlyph kind="clue" />
                <span>搜索线索</span>
              </span>
            )}
            {hasBlastEdges && (
              <span className="legend-bar-item" title="改动当前文件可能波及的上游文件">
                <EdgeLegendGlyph kind="blast" />
                <span>影响范围</span>
              </span>
            )}
            <button
              type="button"
              className={`legend-bar-btn${legendOpen ? " active" : ""}`}
              onClick={() => setLegendOpen((v) => !v)}
              aria-expanded={legendOpen}
              title="展开或收起完整图例（节点与箭头）"
            >
              图例
            </button>
          </div>

          {legendOpen && (
            <div className="exploration-legend-popover" role="dialog" aria-label="探索图图例">
              <div className="legend-section-title">连线箭头（悬停箭头看详情）</div>
              <div className="legend-row">
                <EdgeLegendGlyph kind="dependency" />
                <span>静态依赖（import / export / require）</span>
              </div>
              <div className="legend-row">
                <EdgeLegendGlyph kind="trail" />
                <span>模型探索轨迹（按步骤跳转）</span>
              </div>
              <div className="legend-row">
                <EdgeLegendGlyph kind="clue" />
                <span>搜索发现线索（无直接静态依赖）</span>
              </div>
              <div className="legend-row">
                <EdgeLegendGlyph kind="blast" />
                <span>改动影响范围（开启「线索与影响」）</span>
              </div>
              <div className="legend-divider" />
              <div className="legend-section-title">文件节点</div>
              <div className="legend-row">
                <i className="legend-dot is-visited" /> <span>实线：已读核心节点（左侧彩条标识模块）</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-candidate" /> <span>虚线：搜索候选线索（默认折叠）</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-dependency" /> <span>紫标：关联依赖文件</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-edited" /> <span>绿标：编辑 / 拟修改文件</span>
              </div>
            </div>
          )}

          <div className="exploration-controls" role="group" aria-label="探索图视图">
            <button
              type="button"
              className="btn-icon"
              title="居中当前文件"
              aria-label="居中当前文件"
              disabled={!cameraAnchor}
              onClick={() => cameraAnchor && setManualCamera(center(cameraAnchor, size))}
            >
              <Crosshair size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              title="适应已探索图"
              aria-label="适应已探索图"
              onClick={() => setManualCamera(fitted)}
            >
              <Maximize size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              title="缩小"
              aria-label="缩小"
              onClick={() => zoomBy(0.82)}
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              title="放大"
              aria-label="放大"
              onClick={() => zoomBy(1.22)}
            >
              <Plus size={14} />
            </button>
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
          </div>
        </>
      )}
    </div>
  );
}
