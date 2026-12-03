import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type WheelEvent
} from "react";
import { Crosshair, Flame, Maximize2, Network, ZoomIn, ZoomOut } from "lucide-react";
import type { CodeGraph, CodeNode, TourSession, TourStep } from "@thought-tour/shared";

interface CodeGraphViewProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  activeStep: TourStep | null;
  inspectedFilePath: string | null;
  onSelectFile: (relPath: string) => void;
  onSelectStep: (stepIndex: number) => void;
}

const NODE_W = 188;
const NODE_H = 54;

export function CodeGraphView({
  graph,
  session,
  activeStep,
  inspectedFilePath,
  onSelectFile,
  onSelectStep
}: CodeGraphViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [transform, setTransform] = useState({ x: 20, y: 20, scale: 0.72 });
  const [showBlast, setShowBlast] = useState(true);
  const [filterText, setFilterText] = useState("");
  const draggingRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );

  const bounds = useMemo(() => {
    if (!graph || graph.modules.length === 0) {
      return { minX: 0, minY: 0, width: 900, height: 600 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const m of graph.modules) {
      minX = Math.min(minX, m.x);
      minY = Math.min(minY, m.y);
      maxX = Math.max(maxX, m.x + m.width);
      maxY = Math.max(maxY, m.y + m.height);
    }
    return {
      minX: minX - 24,
      minY: minY - 24,
      width: Math.max(400, maxX - minX + 48),
      height: Math.max(300, maxY - minY + 48)
    };
  }, [graph]);

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el || !graph) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = (rect.width - 24) / bounds.width;
    const scaleY = (rect.height - 24) / bounds.height;
    const scale = Math.max(0.28, Math.min(1.1, Math.min(scaleX, scaleY)));
    const x = (rect.width - bounds.width * scale) / 2 - bounds.minX * scale;
    const y = (rect.height - bounds.height * scale) / 2 - bounds.minY * scale;
    setTransform({ x, y, scale });
  }, [bounds, graph]);

  const centerOnNode = useCallback(
    (nodeId: string) => {
      const el = containerRef.current;
      if (!el || !graph) return;
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const rect = el.getBoundingClientRect();
      setTransform((prev) => {
        const scale = Math.max(prev.scale, 0.78);
        return {
          scale,
          x: rect.width / 2 - node.x * scale,
          y: rect.height / 2 - node.y * scale
        };
      });
    },
    [graph]
  );

  useEffect(() => {
    fitView();
  }, [fitView]);

  useEffect(() => {
    if (activeStep?.primaryFile) {
      centerOnNode(activeStep.primaryFile);
    }
  }, [activeStep?.id, activeStep?.primaryFile, centerOnNode]);

  const nodeMap = useMemo(() => {
    const m = new Map<string, CodeNode>();
    for (const n of graph?.nodes ?? []) {
      m.set(n.id, n);
    }
    return m;
  }, [graph]);

  const { visitedStepByFile, trailSegments, hitSet, blastSet, activeFile } = useMemo(() => {
    const steps = session?.steps ?? [];
    const activeIdx = session?.activeStepIndex ?? 0;
    const visited = new Map<string, number>();
    const segments: Array<{ from: string; to: string; stepIndex: number }> = [];
    let prevFile: string | undefined;

    for (let i = 0; i <= Math.min(activeIdx, steps.length - 1); i++) {
      const file = steps[i].primaryFile;
      if (file && nodeMap.has(file)) {
        visited.set(file, i + 1);
        if (prevFile && prevFile !== file) {
          segments.push({ from: prevFile, to: file, stepIndex: i });
        }
        prevFile = file;
      }
    }

    const hits = new Set<string>();
    for (const f of activeStep?.targetFiles ?? []) {
      if (nodeMap.has(f)) hits.add(f);
    }
    for (const h of activeStep?.searchHits ?? []) {
      if (nodeMap.has(h.file)) hits.add(h.file);
    }

    const blast = new Set<string>();
    if (showBlast && activeStep?.blastRadiusFiles) {
      for (const f of activeStep.blastRadiusFiles) {
        if (nodeMap.has(f)) blast.add(f);
      }
    }

    return {
      visitedStepByFile: visited,
      trailSegments: segments,
      hitSet: hits,
      blastSet: blast,
      activeFile: activeStep?.primaryFile
    };
  }, [activeStep, nodeMap, session?.activeStepIndex, session?.steps, showBlast]);

  const filterLower = filterText.trim().toLowerCase();

  const handleMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-node-id]")) return;
    draggingRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: transform.x,
      origY: transform.y
    };
  };

  const handleMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    const drag = draggingRef.current;
    if (!drag) return;
    setTransform((prev) => ({
      ...prev,
      x: drag.origX + (e.clientX - drag.startX),
      y: drag.origY + (e.clientY - drag.startY)
    }));
  };

  const handleMouseUp = () => {
    draggingRef.current = null;
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.91;

    setTransform((prev) => {
      const nextScale = Math.max(0.22, Math.min(2.2, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        x: mx - (mx - prev.x) * ratio,
        y: my - (my - prev.y) * ratio
      };
    });
  };

  const inspectedSteps = useMemo(() => {
    if (!inspectedFilePath || !session) return [];
    return session.steps
      .map((s, idx) => ({ s, idx }))
      .filter(({ s }) => s.primaryFile === inspectedFilePath || s.targetFiles.includes(inspectedFilePath));
  }, [inspectedFilePath, session]);

  return (
    <section className="panel column-panel" aria-label="代码结构图">
      <div className="column-header">
        <div className="column-title">
          <Network size={15} style={{ color: "var(--accent)" }} />
          <span>代码结构图 · 思考轨迹</span>
        </div>

        <div className="graph-legend">
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "var(--accent)" }} />
            当前焦点
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "var(--teal)" }} />
            搜索命中
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "var(--amber)" }} />
            影响面
          </span>
        </div>
      </div>

      {!graph ? (
        <div className="empty-state">
          <Network size={28} style={{ color: "var(--text-dim)" }} />
          <div>输入本地代码库路径并点击「生成代码结构图」，即可在此查看模块结构、PageRank 核心入口与 AI 思维路线。</div>
        </div>
      ) : (
        <div
          ref={containerRef}
          className="graph-canvas-wrap"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onWheel={handleWheel}
        >
          <div className="graph-filter-bar">
            <input
              className="input input-mono"
              style={{ padding: "4px 8px", fontSize: 11.5 }}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="过滤文件节点…"
            />
          </div>

          <div className="graph-toolbar">
            <button
              type="button"
              className={`btn btn-sm ${showBlast ? "btn-primary" : ""}`}
              onClick={() => setShowBlast((v) => !v)}
              title="切换下游影响面（Blast Radius）高亮"
            >
              <Flame size={13} />
              影响面
            </button>
            {activeFile && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => centerOnNode(activeFile)}
                title="居中定位当前焦点文件"
              >
                <Crosshair size={13} />
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                setTransform((p) => ({ ...p, scale: Math.min(2.2, p.scale * 1.18) }))
              }
              title="放大"
            >
              <ZoomIn size={13} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                setTransform((p) => ({ ...p, scale: Math.max(0.22, p.scale * 0.85) }))
              }
              title="缩小"
            >
              <ZoomOut size={13} />
            </button>
            <button type="button" className="btn btn-sm" onClick={fitView} title="适应全图">
              <Maximize2 size={13} />
            </button>
          </div>

          {inspectedFilePath && inspectedSteps.length > 0 && (
            <div
              style={{
                position: "absolute",
                bottom: 10,
                left: 10,
                right: 10,
                zIndex: 5,
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                padding: "6px 10px",
                borderRadius: 8,
                background: "var(--bg-panel)",
                border: "1px solid var(--border-strong)",
                fontSize: 11.5
              }}
            >
              <span style={{ color: "var(--text-muted)" }}>
                触及 <strong className="input-mono">{inspectedFilePath}</strong> 的步骤：
              </span>
              {inspectedSteps.slice(0, 6).map(({ s, idx }) => (
                <button
                  key={s.id}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onSelectStep(idx)}
                >
                  跳到步骤 #{idx + 1}
                </button>
              ))}
            </div>
          )}

          <svg width="100%" height="100%" style={{ display: "block", cursor: "grab" }}>
            <defs>
              <marker
                id="tt-arrow"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5"
                markerHeight="5"
                orient="auto"
              >
                <path d="M0,1 L7,4 L0,7 z" fill="rgba(148,163,184,0.45)" />
              </marker>
              <marker
                id="tt-arrow-trail"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="6"
                markerHeight="6"
                orient="auto"
              >
                <path d="M0,1 L7,4 L0,7 z" fill="#38bdf8" />
              </marker>
            </defs>

            <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
              {/* Module Zones */}
              {graph.modules.map((mod) => (
                <g key={mod.id}>
                  <rect
                    x={mod.x}
                    y={mod.y}
                    width={mod.width}
                    height={mod.height}
                    rx={12}
                    fill={`${mod.color}11`}
                    stroke={`${mod.color}44`}
                    strokeWidth={1.2}
                  />
                  <text
                    x={mod.x + 14}
                    y={mod.y + 24}
                    fill={mod.color}
                    fontSize={13}
                    fontWeight={700}
                  >
                    {mod.name} ({mod.fileCount})
                  </text>
                </g>
              ))}

              {/* Static Dependency Edges */}
              {graph.edges.map((edge) => {
                const src = nodeMap.get(edge.source);
                const tgt = nodeMap.get(edge.target);
                if (!src || !tgt) return null;

                const isBlastEdge =
                  showBlast &&
                  Boolean(activeFile) &&
                  ((edge.target === activeFile && blastSet.has(edge.source)) ||
                    (blastSet.has(edge.source) && blastSet.has(edge.target)));
                const isDirectEdge =
                  Boolean(activeFile) &&
                  (edge.source === activeFile || edge.target === activeFile);

                const dx = (tgt.x - src.x) * 0.35;
                const d = `M ${src.x} ${src.y} C ${src.x + dx} ${src.y}, ${tgt.x - dx} ${tgt.y}, ${tgt.x} ${tgt.y}`;

                return (
                  <path
                    key={edge.id}
                    d={d}
                    fill="none"
                    stroke={
                      isBlastEdge
                        ? "#fbbf24"
                        : isDirectEdge
                          ? "rgba(56, 189, 248, 0.55)"
                          : "rgba(148, 163, 184, 0.22)"
                    }
                    strokeWidth={isBlastEdge ? 2.1 : isDirectEdge ? 1.6 : 1}
                    markerEnd="url(#tt-arrow)"
                  />
                );
              })}

              {/* Animated Numbered Thinking Trail */}
              {trailSegments.map((seg) => {
                const a = nodeMap.get(seg.from);
                const b = nodeMap.get(seg.to);
                if (!a || !b) return null;
                const mx = (a.x + b.x) / 2;
                const my = (a.y + b.y) / 2 - 28;
                const d = `M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`;
                return (
                  <path
                    key={`${seg.stepIndex}:${seg.from}->${seg.to}`}
                    d={d}
                    className="trail-edge-anim"
                    fill="none"
                    stroke="#38bdf8"
                    strokeWidth={2.5}
                    strokeDasharray="7 7"
                    markerEnd="url(#tt-arrow-trail)"
                    opacity={0.92}
                  />
                );
              })}

              {/* Code File Nodes */}
              {graph.nodes.map((node) => {
                const isActive = node.id === activeFile;
                const isInspected = node.id === inspectedFilePath;
                const isHit = !isActive && hitSet.has(node.id);
                const isBlast = !isActive && blastSet.has(node.id);
                const trailNo = visitedStepByFile.get(node.id);
                const matchesFilter =
                  !filterLower || node.id.toLowerCase().includes(filterLower);

                const x = node.x - NODE_W / 2;
                const y = node.y - NODE_H / 2;

                const stroke = isActive
                  ? "#38bdf8"
                  : isHit
                    ? "#2dd4bf"
                    : isBlast
                      ? "#fbbf24"
                      : isInspected
                        ? "#a78bfa"
                        : "rgba(148, 163, 184, 0.28)";

                const fill = isActive
                  ? "rgba(56, 189, 248, 0.2)"
                  : isHit
                    ? "rgba(45, 212, 191, 0.14)"
                    : isBlast
                      ? "rgba(251, 191, 36, 0.14)"
                      : "rgba(19, 23, 34, 0.94)";

                const subtitle = isActive
                  ? "● 当前聚焦"
                  : isHit
                    ? "🔍 搜索命中"
                    : isBlast
                      ? "▲ 下游影响面"
                      : node.isEntryPoint
                        ? `★ 入口 · PR ${(node.pageRank * 100).toFixed(0)}%`
                        : `${node.lineCount} 行 · 被引 ${node.inDegree}`;

                const clippedLabel =
                  node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label;

                return (
                  <g
                    key={node.id}
                    data-node-id={node.id}
                    style={{
                      cursor: "pointer",
                      opacity: matchesFilter ? 1 : 0.2
                    }}
                    onClick={() => onSelectFile(node.id)}
                  >
                    <title>{`${node.id} (${node.lineCount} lines, in=${node.inDegree}, out=${node.outDegree})`}</title>
                    {isActive && (
                      <rect
                        x={x - 5}
                        y={y - 5}
                        width={NODE_W + 10}
                        height={NODE_H + 10}
                        rx={12}
                        fill="none"
                        stroke="#38bdf8"
                        className="active-pulse-ring"
                      />
                    )}
                    <rect
                      x={x}
                      y={y}
                      width={NODE_W}
                      height={NODE_H}
                      rx={9}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={isActive ? 2.2 : isHit || isBlast ? 1.8 : 1.1}
                    />
                    <text
                      x={node.x}
                      y={node.y - 4}
                      textAnchor="middle"
                      fill="#f8fafc"
                      fontFamily="var(--font-mono)"
                      fontSize={12.5}
                      fontWeight={isActive || node.isEntryPoint ? 700 : 500}
                    >
                      {clippedLabel}
                    </text>
                    <text
                      x={node.x}
                      y={node.y + 14}
                      textAnchor="middle"
                      fill={
                        isActive
                          ? "#7dd3fc"
                          : isHit
                            ? "#5eead4"
                            : isBlast
                              ? "#fcd34d"
                              : "#94a3b8"
                      }
                      fontSize={10.5}
                    >
                      {subtitle}
                    </text>
                    {trailNo !== undefined && (
                      <g>
                        <circle cx={x + NODE_W - 4} cy={y + 4} r={10} fill="#38bdf8" />
                        <text
                          x={x + NODE_W - 4}
                          y={y + 8}
                          textAnchor="middle"
                          fill="#081220"
                          fontFamily="var(--font-mono)"
                          fontSize={10.5}
                          fontWeight={700}
                        >
                          {trailNo}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      )}
    </section>
  );
}
