import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type WheelEvent
} from "react";
import { Crosshair, FolderGit2, Maximize2, Network, Search, ZoomIn, ZoomOut } from "lucide-react";
import type { CodeGraph, CodeNode, TourSession, TourStep } from "@thought-tour/shared";

interface CodeGraphViewProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  activeStep: TourStep | null;
  inspectedFilePath: string | null;
  showBlast: boolean;
  codeDrawerOpen: boolean;
  scanning: boolean;
  onSelectFile: (relPath: string) => void;
  onScanRepo: (repoRoot: string) => Promise<void>;
}

const NODE_W = 168;
const NODE_H = 38;

export function CodeGraphView({
  graph,
  session,
  activeStep,
  inspectedFilePath,
  showBlast,
  codeDrawerOpen,
  scanning,
  onSelectFile,
  onScanRepo
}: CodeGraphViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [transform, setTransform] = useState({ x: 20, y: 80, scale: 0.78 });
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [hoveredNode, setHoveredNode] = useState<CodeNode | null>(null);
  const [emptyRepoInput, setEmptyRepoInput] = useState("");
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
      minX: minX - 28,
      minY: minY - 28,
      width: Math.max(400, maxX - minX + 56),
      height: Math.max(300, maxY - minY + 56)
    };
  }, [graph]);

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el || !graph) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const topPad = 74;
    const bottomPad = 144;
    const leftPad = 20;
    const rightPad =
      codeDrawerOpen && rect.width >= 1080 ? Math.min(540, rect.width * 0.46) + 32 : 20;

    const availW = Math.max(240, rect.width - leftPad - rightPad);
    const availH = Math.max(200, rect.height - topPad - bottomPad);

    const scaleX = availW / bounds.width;
    const scaleY = availH / bounds.height;
    const scale = Math.max(0.26, Math.min(1.08, Math.min(scaleX, scaleY)));
    const x = leftPad + (availW - bounds.width * scale) / 2 - bounds.minX * scale;
    const y = topPad + (availH - bounds.height * scale) / 2 - bounds.minY * scale;
    setTransform({ x, y, scale });
  }, [bounds, codeDrawerOpen, graph]);

  const centerOnNode = useCallback(
    (nodeId: string) => {
      const el = containerRef.current;
      if (!el || !graph) return;
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const rect = el.getBoundingClientRect();
      const targetX =
        codeDrawerOpen && rect.width >= 1080
          ? (rect.width - Math.min(540, rect.width * 0.46)) / 2
          : rect.width / 2;
      const targetY = rect.height * 0.43;

      setTransform((prev) => {
        const scale = Math.max(prev.scale, 0.82);
        return {
          scale,
          x: targetX - node.x * scale,
          y: targetY - node.y * scale
        };
      });
    },
    [codeDrawerOpen, graph]
  );

  // Initial fit on repo change
  useEffect(() => {
    fitView();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph?.repoRoot, graph?.scannedAt]);

  // Center on active step primary file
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

  const {
    visitedStepByFile,
    trailSegments,
    hitSet,
    blastSet,
    activeFile,
    litModules
  } = useMemo(() => {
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

    const litMods = new Set<string>();
    const addMod = (fileId?: string | null) => {
      if (!fileId) return;
      const n = nodeMap.get(fileId);
      if (n) litMods.add(n.moduleId);
    };
    addMod(activeStep?.primaryFile);
    addMod(inspectedFilePath);
    for (const f of visited.keys()) addMod(f);
    for (const f of hits) addMod(f);
    for (const f of blast) addMod(f);

    return {
      visitedStepByFile: visited,
      trailSegments: segments,
      hitSet: hits,
      blastSet: blast,
      activeFile: activeStep?.primaryFile,
      litModules: litMods
    };
  }, [
    activeStep,
    inspectedFilePath,
    nodeMap,
    session?.activeStepIndex,
    session?.steps,
    showBlast
  ]);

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

  const handleEmptyScan = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = emptyRepoInput.trim();
    if (!trimmed || scanning) return;
    void onScanRepo(trimmed);
  };

  const hasActiveStep = activeStep !== null;

  return (
    <main className="graph-stage" aria-label="代码结构图画布">
      {!graph ? (
        <div className="graph-empty">
          <Network size={30} style={{ color: "var(--accent)", opacity: 0.85 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-strong)" }}>
            扫描本地仓库生成代码结构图
          </div>
          <form className="graph-empty-form" onSubmit={handleEmptyScan}>
            <input
              className="input input-mono"
              value={emptyRepoInput}
              onChange={(e) => setEmptyRepoInput(e.target.value)}
              placeholder="输入本地代码库绝对路径…"
              aria-label="代码库路径"
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={scanning || !emptyRepoInput.trim()}
            >
              <FolderGit2 size={14} />
              {scanning ? "扫描中…" : "生成代码结构图"}
            </button>
          </form>
        </div>
      ) : (
        <div
          ref={containerRef}
          style={{ width: "100%", height: "100%", position: "relative" }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => {
            handleMouseUp();
            setHoveredNode(null);
          }}
          onWheel={handleWheel}
        >
          {/* Subtle Hover Tooltip (bottom-left, visible only on hover) */}
          {hoveredNode && (
            <div className="glass-pill graph-hover-pill">
              {hoveredNode.id} · {hoveredNode.lineCount} 行
            </div>
          )}

          {/* Minimal Bottom-Right Canvas Controls */}
          <div className="glass-pill graph-controls">
            {filterOpen && (
              <input
                className="graph-filter-inline"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    setFilterText("");
                    setFilterOpen(false);
                  }
                }}
                placeholder="筛选文件…"
                autoFocus
                aria-label="过滤节点"
              />
            )}
            <button
              type="button"
              className={`btn-icon ${filterOpen || filterText ? "active" : ""}`}
              onClick={() => {
                if (filterOpen) {
                  setFilterText("");
                  setFilterOpen(false);
                } else {
                  setFilterOpen(true);
                }
              }}
              title="搜索文件节点"
              aria-label="搜索文件节点"
            >
              <Search size={14} />
            </button>
            {activeFile && (
              <button
                type="button"
                className="btn-icon"
                onClick={() => centerOnNode(activeFile)}
                title="居中定位当前焦点"
                aria-label="居中定位当前焦点"
              >
                <Crosshair size={14} />
              </button>
            )}
            <button
              type="button"
              className="btn-icon"
              onClick={() =>
                setTransform((p) => ({ ...p, scale: Math.min(2.2, p.scale * 1.18) }))
              }
              title="放大"
              aria-label="放大"
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              onClick={() =>
                setTransform((p) => ({ ...p, scale: Math.max(0.22, p.scale * 0.85) }))
              }
              title="缩小"
              aria-label="缩小"
            >
              <ZoomOut size={14} />
            </button>
            <button
              type="button"
              className="btn-icon"
              onClick={fitView}
              title="适应全图"
              aria-label="适应全图"
            >
              <Maximize2 size={14} />
            </button>
          </div>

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
                <path d="M0,1 L7,4 L0,7 z" fill="var(--graph-edge)" fillOpacity="0.48" />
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
                <path d="M0,1 L7,4 L0,7 z" fill="var(--accent)" />
              </marker>
            </defs>

            <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
              {/* Quiet Module Zones */}
              {graph.modules.map((mod) => {
                const modOpacity = hasActiveStep
                  ? litModules.has(mod.id)
                    ? 1
                    : 0.45
                  : 0.9;
                return (
                  <g
                    key={mod.id}
                    style={{ opacity: modOpacity, transition: "opacity 0.2s ease" }}
                  >
                    <rect
                      x={mod.x}
                      y={mod.y}
                      width={mod.width}
                      height={mod.height}
                      rx={14}
                      fill={`${mod.color}0a`}
                      stroke={`${mod.color}2e`}
                      strokeWidth={1}
                    />
                    <text
                      x={mod.x + 14}
                      y={mod.y + 21}
                      fill={mod.color}
                      fillOpacity={0.78}
                      fontSize={11}
                      fontWeight={600}
                    >
                      {mod.name}
                    </text>
                  </g>
                );
              })}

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

                const stroke = isBlastEdge
                  ? "var(--amber)"
                  : isDirectEdge
                    ? "var(--accent)"
                    : "var(--graph-edge)";

                const strokeOpacity = hasActiveStep
                  ? isBlastEdge
                    ? 0.85
                    : isDirectEdge
                      ? 0.5
                      : 0.08
                  : 0.22;

                return (
                  <path
                    key={edge.id}
                    d={d}
                    fill="none"
                    stroke={stroke}
                    strokeOpacity={strokeOpacity}
                    strokeWidth={isBlastEdge ? 2 : isDirectEdge ? 1.5 : 1}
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
                const my = (a.y + b.y) / 2 - 26;
                const d = `M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`;
                return (
                  <path
                    key={`${seg.stepIndex}:${seg.from}->${seg.to}`}
                    d={d}
                    className="trail-edge-anim"
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={2.4}
                    strokeDasharray="7 7"
                    markerEnd="url(#tt-arrow-trail)"
                    opacity={0.92}
                  />
                );
              })}

              {/* Clean Single-Line File Nodes */}
              {graph.nodes.map((node) => {
                const isActive = node.id === activeFile;
                const isInspected = !isActive && node.id === inspectedFilePath;
                const isHit = !isActive && hitSet.has(node.id);
                const isBlast = !isActive && blastSet.has(node.id);
                const trailNo = visitedStepByFile.get(node.id);
                const isRelated =
                  isActive ||
                  isInspected ||
                  isHit ||
                  isBlast ||
                  trailNo !== undefined;

                const matchesFilter =
                  !filterLower || node.id.toLowerCase().includes(filterLower);

                let opacity = hasActiveStep ? (isRelated ? 0.92 : 0.24) : 0.9;
                if (isActive) opacity = 1;
                if (isInspected) opacity = 0.95;
                if (filterLower) {
                  opacity = matchesFilter ? 1 : 0.12;
                }

                const x = node.x - NODE_W / 2;
                const y = node.y - NODE_H / 2;

                const stroke = isActive
                  ? "var(--accent)"
                  : isHit
                    ? "var(--teal)"
                    : isBlast
                      ? "var(--amber)"
                      : isInspected
                        ? "var(--violet)"
                        : trailNo !== undefined || (!hasActiveStep && node.isEntryPoint)
                          ? "var(--accent-border)"
                          : "var(--graph-node-border)";

                const tintFill = isActive
                  ? "var(--accent-soft)"
                  : isHit
                    ? "var(--teal-soft)"
                    : isBlast
                      ? "var(--amber-soft)"
                      : null;

                const clippedLabel =
                  node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label;

                return (
                  <g
                    key={node.id}
                    className="graph-node"
                    data-node-id={node.id}
                    style={{ opacity }}
                    onMouseEnter={() => setHoveredNode(node)}
                    onMouseLeave={() =>
                      setHoveredNode((cur) => (cur?.id === node.id ? null : cur))
                    }
                    onClick={() => onSelectFile(node.id)}
                  >
                    {isActive && (
                      <rect
                        x={x - 5}
                        y={y - 5}
                        width={NODE_W + 10}
                        height={NODE_H + 10}
                        rx={12}
                        fill="none"
                        stroke="var(--accent)"
                        className="active-pulse-ring"
                      />
                    )}
                    <rect
                      x={x}
                      y={y}
                      width={NODE_W}
                      height={NODE_H}
                      rx={9}
                      fill="var(--graph-node-bg)"
                      stroke={stroke}
                      strokeWidth={isActive ? 2 : isHit || isBlast || isInspected ? 1.6 : 1}
                    />
                    {tintFill && (
                      <rect
                        x={x}
                        y={y}
                        width={NODE_W}
                        height={NODE_H}
                        rx={9}
                        fill={tintFill}
                        pointerEvents="none"
                      />
                    )}
                    <text
                      x={node.x}
                      y={node.y}
                      dy="0.35em"
                      textAnchor="middle"
                      fill="var(--graph-node-text)"
                      fontFamily="var(--font-mono)"
                      fontSize={12}
                      fontWeight={isActive || node.isEntryPoint ? 600 : 500}
                    >
                      {clippedLabel}
                    </text>
                    {trailNo !== undefined && (
                      <g>
                        <circle cx={x + NODE_W - 4} cy={y + 4} r={9} fill="var(--accent)" />
                        <text
                          x={x + NODE_W - 4}
                          y={y + 4}
                          dy="0.35em"
                          textAnchor="middle"
                          fill="var(--accent-fg)"
                          fontFamily="var(--font-mono)"
                          fontSize={10}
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
    </main>
  );
}
