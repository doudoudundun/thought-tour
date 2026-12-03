import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent
} from "react";
import { Crosshair, HelpCircle, Maximize, Minus, Plus, RotateCcw } from "lucide-react";
import type { CodeGraph, TourSession } from "@thought-tour/shared";
import {
  buildExplorationGraph,
  explorationNodeHeight as nodeHeight,
  explorationNodeWidth as nodeWidth,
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

function fit(nodes: ExplorationNode[], { width, height }: Size): Camera {
  if (!nodes.length || width <= 0 || height <= 0) {
    return { x: 24, y: 56, scale: 1 };
  }
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x);
    right = Math.max(right, node.x + nodeWidth);
    top = Math.min(top, node.y);
    bottom = Math.max(bottom, node.y + nodeHeight);
  }
  const padX = 72;
  const padY = 104;
  const scale = Math.min(
    1,
    Math.max(0.28, Math.min(Math.max(1, width - padX) / (right - left), Math.max(1, height - padY) / (bottom - top)))
  );
  return {
    x: (width - (left + right) * scale) / 2,
    y: (height - (top + bottom) * scale) / 2,
    scale
  };
}

function center(node: ExplorationNode, size: Size, scale = 0.96): Camera {
  return {
    x: size.width / 2 - (node.x + nodeWidth / 2) * scale,
    y: size.height / 2 - (node.y + nodeHeight / 2) * scale,
    scale
  };
}

function edgeGeometry(
  from: ExplorationNode,
  to: ExplorationNode,
  kind: ExplorationEdge["kind"]
): { d: string; midX: number; midY: number } {
  const offset =
    kind === "dependency" ? 10 : kind === "clue" ? -10 : kind === "blast" ? -14 : 0;

  if (from === to) {
    return {
      d: `M ${from.x + nodeWidth - 24} ${from.y} c 30 -35 43 -23 24 9`,
      midX: from.x + nodeWidth + 8,
      midY: from.y - 16
    };
  }

  if (Math.abs(from.x - to.x) < 1) {
    const direction = Math.sign(to.y - from.y) || 1;
    const x = from.x + nodeWidth / 2 + (offset + 6) * direction;
    const y1 = from.y + (direction > 0 ? nodeHeight : 0);
    const y2 = to.y + (direction < 0 ? nodeHeight : 0);
    const bend = (y2 - y1) / 2;
    const bow = direction * (20 + Math.abs(offset));
    return {
      d: `M ${x} ${y1} C ${x + bow} ${y1 + bend}, ${x + bow} ${y2 - bend}, ${x} ${y2}`,
      midX: x + bow * 0.75,
      midY: (y1 + y2) / 2
    };
  }

  const direction = Math.sign(to.x - from.x);
  const x1 = from.x + (direction > 0 ? nodeWidth : 0);
  const x2 = to.x + (direction < 0 ? nodeWidth : 0);
  const y1 = from.y + nodeHeight / 2 + offset * 0.65;
  const y2 = to.y + nodeHeight / 2 + offset * 0.65;
  const bend = (x2 - x1) * 0.48;
  const lift = kind === "trail" && Math.abs(y1 - y2) < 6 ? -12 : 0;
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

export function CodeGraphView({
  graph,
  session,
  displayedFile,
  lastStepFile,
  showBlast,
  onSelectFile,
  onQuickTask,
  onClearSession
}: CodeGraphViewProps) {
  const markerPrefix = useId();
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [manualCamera, setManualCamera] = useState<Camera | null>(null);
  const [hoveredFile, setHoveredFile] = useState<string | null>(null);
  const [focusedFile, setFocusedFile] = useState<string | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const drag = useRef<{ x: number; y: number; camera: Camera } | null>(null);
  const [dragging, setDragging] = useState(false);

  const { nodes, edges } = useMemo(
    () => buildExplorationGraph(graph, session, showBlast),
    [graph, session, showBlast]
  );

  const byFile = useMemo(() => new Map(nodes.map((node) => [node.file, node])), [nodes]);
  const metadata = useMemo(() => new Map(graph?.nodes.map((node) => [node.id, node])), [graph]);
  const hoveredNode = byFile.get(hoveredFile ?? focusedFile ?? "");
  const cameraAnchor = (lastStepFile ? byFile.get(lastStepFile) : undefined) ?? nodes[0];
  const fitted = useMemo(() => fit(nodes, size), [nodes, size]);
  const auto =
    fitted.scale < 0.68 && cameraAnchor
      ? center(cameraAnchor, size, 0.85)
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
  }, [session?.id, session?.activeStepIndex, showBlast]);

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

  // Cursor-centered non-passive wheel zoom when graph nodes exist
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
    let deep = 0;
    let clues = 0;
    for (const n of nodes) {
      if (n.kind === "visited" || n.kind === "edited") deep++;
      else if (n.kind === "candidate" || n.kind === "dependency") clues++;
    }
    return { deep, clues };
  }, [nodes]);

  const streaming = session?.status === "running" || session?.status === "watching";
  const hasSteps = !!session?.steps.length;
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

  return (
    <div className={`exploration-canvas${dragging ? " dragging" : ""}`} ref={canvas}>
      {!nodes.length ? (
        <div className="exploration-empty" role="status">
          <div className={`exploration-origin${streaming ? " is-pulsing" : ""}`} aria-hidden="true">
            <i />
          </div>
          <p>
            {streaming
              ? "模型探索中，等待发现首个文件…"
              : hasSteps
                ? "到这一步尚未触及具体代码文件"
                : "图谱随模型探索逐步浮现"}
          </p>
          <span>
            {streaming
              ? "每一步思考、搜索或阅读都会在右侧点亮节点"
              : hasSteps
                ? "点击「下一步」查看模型首次定位到的文件"
                : "开局不暴露全仓蜘蛛网 — 输入任务或回放 DSH 会话即可观察路径长出。"}
          </span>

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
          {/* Minimal Translucent Overlay Status */}
          <div className="exploration-hud-top">
            <div className="exploration-status-pill">
              <span>已探索 {counts.deep} 个文件</span>
              {counts.clues > 0 && <span className="hud-sep">· {counts.clues} 条线索</span>}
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
              <g className="exploration-edges" aria-hidden="true">
                {edges.map((edge) => {
                  const fromNode = byFile.get(edge.from);
                  const toNode = byFile.get(edge.to);
                  if (!fromNode || !toNode) return null;
                  const { d } = edgeGeometry(fromNode, toNode, edge.kind);
                  return (
                    <path
                      key={edge.id}
                      className={`exploration-edge ${edge.kind}${edge.active ? " is-current" : ""}`}
                      d={d}
                      markerEnd={
                        edge.kind === "clue" ? undefined : `url(#${markerPrefix}-${edge.kind})`
                      }
                    >
                      <title>{edge.label || edge.relationship || edge.kind}</title>
                    </path>
                  );
                })}
              </g>

              {activeTrailWithLabel?.label && activeTrailGeom && (
                <g
                  className="edge-transition-pill"
                  transform={`translate(${activeTrailGeom.midX} ${activeTrailGeom.midY})`}
                  aria-hidden="true"
                >
                  {(() => {
                    const text = activeTrailWithLabel.label!;
                    const w = Math.max(48, text.length * 10 + 18);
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

              {nodes.map((entry) => {
                const stepNumber =
                  (entry.active ? session?.activeStepIndex ?? 0 : entry.visitedAt ?? entry.firstStep) +
                  1;
                const showBadge =
                  entry.kind === "visited" || entry.kind === "edited" || entry.active;
                const badge = showBadge ? `#${stepNumber}` : "";
                const badgeWidth = badge.length * 7 + 10;
                const labelWidth = nodeWidth - 28 - (badge ? badgeWidth + 7 : 0);

                return (
                  <g key={entry.file} transform={`translate(${entry.x} ${entry.y})`}>
                    <g
                      data-file={entry.file}
                      role="button"
                      tabIndex={0}
                      aria-label={`打开 ${entry.file}`}
                      aria-current={entry.active ? "step" : undefined}
                      className={`exploration-node ${entry.kind}${entry.active ? " is-current" : ""}${entry.affected ? " is-affected" : ""}${displayedFile === entry.file ? " is-open" : ""}${entry.newlyDiscovered ? " is-new" : ""}`}
                      onMouseEnter={() => setHoveredFile(entry.file)}
                      onMouseLeave={() => setHoveredFile(null)}
                      onFocus={() => {
                        setFocusedFile(entry.file);
                        const left = camera.x + entry.x * camera.scale;
                        const top = camera.y + entry.y * camera.scale;
                        if (
                          left < 0 ||
                          top < 0 ||
                          left + nodeWidth * camera.scale > size.width ||
                          top + nodeHeight * camera.scale > size.height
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
                      <rect
                        className="node-halo"
                        x="-4"
                        y="-4"
                        width={nodeWidth + 8}
                        height={nodeHeight + 8}
                        rx="13"
                      />
                      <rect className="node-body" width={nodeWidth} height={nodeHeight} rx="9" />
                      <circle className="node-indicator" cx="13" cy={nodeHeight / 2} r="2.7" />
                      <svg x="23" y="0" width={labelWidth} height={nodeHeight} overflow="hidden">
                        <text
                          y={entry.displaySublabel ? 14 : 20}
                          dominantBaseline="central"
                          className="node-name"
                        >
                          {shortName(entry.file, labelWidth)}
                        </text>
                        {entry.displaySublabel && (
                          <text y={29} dominantBaseline="central" className="node-sublabel">
                            {clipText(entry.displaySublabel, labelWidth, 5.8)}
                          </text>
                        )}
                      </svg>
                      {badge && (
                        <g className="node-step">
                          <rect
                            x={nodeWidth - badgeWidth - 7}
                            y="11"
                            width={badgeWidth}
                            height="18"
                            rx="4"
                          />
                          <text
                            x={nodeWidth - badgeWidth / 2 - 7}
                            y="20"
                            textAnchor="middle"
                            dominantBaseline="central"
                          >
                            {badge}
                          </text>
                        </g>
                      )}
                    </g>
                  </g>
                );
              })}
            </g>
          </svg>

          {hoveredNode && (
            <div className="exploration-file-meta" role="status" title={hoveredNode.file}>
              <span>{hoveredNode.file}</span>
              <small>
                {[
                  KIND_LABELS[hoveredNode.kind],
                  hoveredNode.reason,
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

          {legendOpen && (
            <div className="exploration-legend-popover" role="dialog" aria-label="探索图图例">
              <div className="legend-row">
                <i className="legend-dot is-visited" /> <span>实线：已读 / 已访问文件</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-candidate" /> <span>虚线：搜索发现的候选线索</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-dependency" /> <span>紫标：分析到的关联依赖</span>
              </div>
              <div className="legend-row">
                <i className="legend-dot is-edited" /> <span>绿标：编辑 / 拟修改文件</span>
              </div>
              <div className="legend-row">
                <i className="legend-line" /> <span>流动虚线为思考轨迹，细实线为真实 import 依赖</span>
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
