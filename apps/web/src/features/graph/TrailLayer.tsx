import { useMemo, type CSSProperties, type PointerEvent } from "react";
import type { CodeGraph } from "@thought-tour/shared";
import {
  describeExplorationEdge,
  type ExplorationDomain,
  type ExplorationEdge,
  type ExplorationNode
} from "../../lib/explorationGraph.js";
import { EdgeLegendGlyph } from "./BlueprintLayer.js";
import {
  ACTION_TAG_LABELS,
  actionTagTone,
  center,
  clipTextByWidth,
  edgeGeometry,
  estimateTextWidth,
  KIND_LABELS,
  pickDisplaySteps,
  satelliteRoleLabel,
  shortFileName,
  type Camera,
  type Size
} from "./graphGeometry.js";

export interface TrailLayerProps {
  markerPrefix: string;
  graph: CodeGraph | null;
  nodes: ExplorationNode[];
  edges: ExplorationEdge[];
  domains: ExplorationDomain[];
  byFile: ReadonlyMap<string, ExplorationNode>;
  displayedFile: string | null;
  activeStepIdx: number;
  streaming: boolean;
  camera: Camera;
  size: Size;
  dragging: boolean;
  hoveredFile: string | null;
  focusedFile: string | null;
  hoveredEdgeId: string | null;
  legendOpen: boolean;
  reducedMotion: boolean;
  arrivalKey: number;
  transitionFx: {
    key: number;
    fromFile: string;
    toFile: string;
    direction: "forward" | "backward";
  } | null;
  onStartPan: (e: PointerEvent<SVGSVGElement>) => void;
  onMovePan: (e: PointerEvent<SVGSVGElement>) => void;
  onEndPan: () => void;
  onHoverFile: (file: string | null) => void;
  onFocusFile: (file: string | null) => void;
  onHoverEdge: (edgeId: string | null) => void;
  onSetManualCamera: (camera: Camera) => void;
  onSelectFile: (relPath: string) => void;
  onSelectStep?: (stepIndex: number) => void;
  onToggleModuleCollapse?: (moduleId: string) => void;
}

/**
 * Renders the emergent vertical Code Exploration Trail SVG canvas, module bands,
 * spine/satellite cards, interactive edge tooltips, hovered file card, and
 * on-demand legend popover.
 */
export function TrailLayer({
  markerPrefix,
  graph,
  nodes,
  edges,
  domains,
  byFile,
  displayedFile,
  activeStepIdx,
  streaming,
  camera,
  size,
  dragging,
  hoveredFile,
  focusedFile,
  hoveredEdgeId,
  legendOpen,
  reducedMotion,
  arrivalKey,
  transitionFx,
  onStartPan,
  onMovePan,
  onEndPan,
  onHoverFile,
  onFocusFile,
  onHoverEdge,
  onSetManualCamera,
  onSelectFile,
  onSelectStep,
  onToggleModuleCollapse
}: TrailLayerProps) {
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
      ? edgeGeometry(hoveredEdgeFrom, hoveredEdgeTo, hoveredEdge.kind, nodes)
      : null;
  const hoveredEdgeInfo = useMemo(
    () => (hoveredEdge ? describeExplorationEdge(hoveredEdge, graph) : null),
    [graph, hoveredEdge]
  );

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
          "trail",
          nodes
        )
      : null;

  return (
    <>
      <svg
        className="exploration-svg"
        aria-label="已探索的代码链路图"
        onPointerDown={onStartPan}
        onPointerMove={onMovePan}
        onLostPointerCapture={onEndPan}
      >
        <defs>
          {(["dependency", "clue", "trail", "parallel", "blast"] as const).map((kind) => (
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
          <g className="exploration-domains">
            {domains.map((domain) => {
              const metaText = `${domain.fileCount} 文件${domain.stepCount ? ` · ${domain.stepCount} 步` : ""}`;
              const metaWidth = Math.ceil(estimateTextWidth(metaText, 6.2, 10.2)) + 16;
              const titleAvailW = Math.max(80, domain.width - 52 - metaWidth);
              const chevron = domain.collapsed ? "▸" : "▾";
              return (
                <g
                  key={domain.id}
                  className={`exploration-domain-wrap${domain.active ? " is-active" : ""}${domain.upcoming ? " is-upcoming" : ""}${domain.collapsed ? " is-collapsed" : ""}`}
                  style={{
                    transform: `translate(${domain.x}px, ${domain.y}px)`,
                    "--domain-color": domain.color
                  } as CSSProperties}
                >
                  <rect
                    className="domain-zone"
                    width={domain.width}
                    height={domain.height}
                    rx={13}
                  />
                  <g
                    className="domain-header-toggle"
                    data-domain-toggle={domain.id}
                    role={onToggleModuleCollapse ? "button" : undefined}
                    tabIndex={onToggleModuleCollapse ? 0 : undefined}
                    aria-label={
                      domain.collapsed
                        ? `展开模块 ${domain.name}（${domain.fileCount} 个文件）`
                        : `折叠模块 ${domain.name}（${domain.fileCount} 个文件）`
                    }
                    aria-expanded={!domain.collapsed}
                    onClick={() => onToggleModuleCollapse?.(domain.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onToggleModuleCollapse?.(domain.id);
                      }
                    }}
                  >
                    <title>
                      {domain.collapsed
                        ? `点击展开模块 ${domain.name}`
                        : `点击折叠模块 ${domain.name}`}
                    </title>
                    <rect
                      x={2}
                      y={2}
                      width={Math.max(40, domain.width - 4)}
                      height={26}
                      rx={10}
                      fill="transparent"
                    />
                    <text
                      x={12}
                      y={15}
                      dominantBaseline="central"
                      className="domain-chevron"
                    >
                      {chevron}
                    </text>
                    <circle cx={26} cy={15} r={3.5} fill={domain.color} fillOpacity={0.9} />
                    <text
                      x={36}
                      y={15}
                      dominantBaseline="central"
                      className="domain-title"
                    >
                      {clipTextByWidth(domain.name, titleAvailW, 6.8, 11)}
                    </text>
                    <text
                      x={domain.width - 12}
                      y={15}
                      textAnchor="end"
                      dominantBaseline="central"
                      className="domain-meta"
                    >
                      {metaText}
                    </text>
                  </g>
                </g>
              );
            })}
          </g>

          <g className="exploration-edges">
            {edges.map((edge) => {
              const fromNode = byFile.get(edge.from);
              const toNode = byFile.get(edge.to);
              if (!fromNode || !toNode) return null;
              const { d } = edgeGeometry(fromNode, toNode, edge.kind, nodes);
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
              const stateClass = `${edge.active ? " is-current" : ""}${edge.activeRelated ? " is-active-dep" : ""}${edge.upcoming ? " is-upcoming" : ""}${edge.reached ? " is-reached" : ""}${edge.isPivot ? " is-pivot" : ""}${edge.isParallel ? " is-parallel" : ""}${edge.isNewTurn ? " is-new-turn" : ""}`;
              const desc = describeExplorationEdge(edge, graph);
              const markerKind = edge.isNewTurn
                ? "blast"
                : edge.isPivot
                  ? "blast"
                  : edge.isParallel
                    ? "parallel"
                    : edge.kind;
              return (
                <g key={edge.id} className="exploration-edge-group">
                  <path
                    className={`exploration-edge ${edge.kind}${stateClass}${hoverClass}`}
                    d={d}
                    markerEnd={
                      edge.kind === "clue" ? undefined : `url(#${markerPrefix}-${markerKind})`
                    }
                  />
                  <path
                    className="exploration-edge-hit"
                    d={d}
                    aria-label={`${desc.badge}：${desc.direction} · ${desc.detail}`}
                    onMouseEnter={() => {
                      onHoverFile(null);
                      onHoverEdge(edge.id);
                    }}
                    onMouseLeave={() => onHoverEdge(null)}
                  >
                    <title>{`${desc.badge} · ${desc.direction}\n${desc.detail}`}</title>
                  </path>
                </g>
              );
            })}
          </g>

          {!reducedMotion &&
            transitionFx &&
            byFile.get(transitionFx.fromFile) &&
            byFile.get(transitionFx.toFile) &&
            (() => {
              const fromNode = byFile.get(transitionFx.fromFile)!;
              const toNode = byFile.get(transitionFx.toFile)!;
              const { d } = edgeGeometry(fromNode, toNode, "trail", nodes);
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

          {activeTrailWithLabel?.label && activeTrailGeom && (() => {
            const text = activeTrailWithLabel.label!;
            const w = Math.max(52, Math.ceil(estimateTextWidth(text, 6.2, 10.5)) + 18);
            const px = activeTrailGeom.isVerticalShort
              ? activeTrailGeom.midX + w / 2 + 22
              : activeTrailGeom.midX;
            const py = activeTrailGeom.midY;
            return (
              <g
                className={`edge-transition-pill${activeTrailWithLabel.isParallel ? " is-parallel" : ""}${activeTrailWithLabel.isNewTurn ? " is-new-turn" : ""}`}
                transform={`translate(${px} ${py})`}
                aria-hidden="true"
              >
                <rect x={-w / 2} y={-10} width={w} height={20} rx={10} />
                <text x={0} y={0} textAnchor="middle" dominantBaseline="central">
                  {text}
                </text>
              </g>
            );
          })()}

          {nodes.map((entry) => {
            const isEdgeEndpoint =
              hoveredEdge !== null &&
              (hoveredEdge.from === entry.file || hoveredEdge.to === entry.file);
            const isEdgeDim = hoveredEdge !== null && !isEdgeEndpoint;
            const baseNodeClass = `exploration-node ${entry.kind} is-${entry.lane}${entry.isCollapsedCluster ? " is-collapsed-cluster" : ""}${entry.excluded ? " is-excluded" : ""}${entry.active ? " is-current" : ""}${entry.activeRelated ? " is-step-related" : ""}${entry.upcoming ? " is-upcoming" : ""}${entry.affected ? " is-affected" : ""}${displayedFile === entry.file ? " is-open" : ""}${entry.newlyDiscovered ? " is-new" : ""}${entry.hasPivot ? " has-pivot" : ""}${isEdgeEndpoint ? " is-edge-endpoint" : ""}${isEdgeDim ? " is-edge-dim" : ""}`;

            if (entry.isCollapsedCluster) {
              const fileCount = entry.collapsedFileCount ?? entry.collapsedFiles?.length ?? 0;
              const badgeText = `展开 ${fileCount} 文件`;
              const badgeW = Math.max(66, Math.ceil(estimateTextWidth(badgeText, 6.2, 10.2)) + 16);
              const titleAvail = Math.max(80, entry.width - 28 - badgeW - 8);
              const clusterTitle =
                domains.find((d) => d.id === entry.moduleId)?.name ?? entry.moduleId;
              return (
                <g
                  key={entry.file}
                  className="exploration-node-wrap"
                  style={{ transform: `translate(${entry.x}px, ${entry.y}px)` }}
                >
                  <g
                    data-file={entry.file}
                    data-domain-toggle={entry.moduleId}
                    role="button"
                    tabIndex={0}
                    aria-label={`展开已折叠模块 ${clusterTitle}（${fileCount} 个文件）`}
                    className={baseNodeClass}
                    onMouseEnter={() => {
                      onHoverEdge(null);
                      onHoverFile(entry.file);
                    }}
                    onMouseLeave={() => onHoverFile(null)}
                    onClick={() => onToggleModuleCollapse?.(entry.moduleId)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onToggleModuleCollapse?.(entry.moduleId);
                      }
                    }}
                  >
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
                    <rect
                      x="1.5"
                      y="7"
                      width="3.5"
                      height={entry.height - 14}
                      rx="1.75"
                      fill={entry.moduleColor}
                      opacity={0.95}
                    />
                    <circle className="node-indicator" cx="15" cy="18" r="3" />
                    <svg x="23" y="5" width={titleAvail} height="24" overflow="hidden">
                      <text y="13" dominantBaseline="central" className="node-name">
                        {clipTextByWidth(clusterTitle, titleAvail, 7.0, 11.4)}
                      </text>
                    </svg>
                    <g className="node-action-tag is-deps">
                      <rect x={entry.width - badgeW - 10} y="10" width={badgeW} height="16" rx="4" />
                      <text
                        x={entry.width - badgeW / 2 - 10}
                        y="18"
                        textAnchor="middle"
                        dominantBaseline="central"
                      >
                        {badgeText}
                      </text>
                    </g>
                    <svg x="14" y="33" width={entry.width - 24} height="18" overflow="hidden">
                      <text y="9" dominantBaseline="central" className="node-sublabel">
                        {clipTextByWidth(entry.summary || `${fileCount} 个文件已折叠`, entry.width - 26, 6.0, 10.2)}
                      </text>
                    </svg>
                  </g>
                </g>
              );
            }

            if (entry.lane === "satellite") {
              const roleTag = entry.excluded ? "已排噪" : satelliteRoleLabel(entry);
              const tagW = entry.excluded ? 40 : 30;
              const titleW = entry.width - 28 - tagW - 6;
              const subText = entry.reason || entry.displaySublabel || entry.moduleId;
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
                    className={baseNodeClass}
                    onMouseEnter={() => {
                      onHoverEdge(null);
                      onHoverFile(entry.file);
                    }}
                    onMouseLeave={() => onHoverFile(null)}
                    onFocus={() => {
                      onFocusFile(entry.file);
                      const left = camera.x + entry.x * camera.scale;
                      const top = camera.y + entry.y * camera.scale;
                      if (
                        left < 0 ||
                        top < 0 ||
                        left + entry.width * camera.scale > size.width ||
                        top + entry.height * camera.scale > size.height
                      ) {
                        onSetManualCamera(center(entry, size, camera.scale));
                      }
                    }}
                    onBlur={() => onFocusFile(null)}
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
                      width={entry.width + 8}
                      height={entry.height + 8}
                      rx="12"
                    />
                    <rect
                      className="node-body"
                      width={entry.width}
                      height={entry.height}
                      rx="8"
                    />
                    <rect
                      x="1.5"
                      y="6"
                      width="3"
                      height={entry.height - 12}
                      rx="1.5"
                      fill={entry.moduleColor}
                      opacity={entry.excluded ? 0.36 : entry.kind === "candidate" ? 0.55 : 0.9}
                    />
                    <circle className="node-indicator" cx="13" cy="16" r="2.5" />
                    <svg x="21" y="4" width={titleW} height="22" overflow="hidden">
                      <text y="12" dominantBaseline="central" className="node-name is-satellite">
                        {shortFileName(entry.file, titleW, 6.4, 10.6)}
                      </text>
                    </svg>
                    <g
                      className={`node-action-tag ${entry.excluded ? "is-excluded" : entry.affected || entry.kind === "blast" ? "is-blast" : entry.kind === "dependency" ? "is-deps" : "is-search"}`}
                    >
                      <rect x={entry.width - tagW - 8} y="8" width={tagW} height="15" rx="4" />
                      <text
                        x={entry.width - tagW / 2 - 8}
                        y="15.5"
                        textAnchor="middle"
                        dominantBaseline="central"
                      >
                        {roleTag}
                      </text>
                    </g>
                    <svg x="12" y="25" width={entry.width - 20} height="16" overflow="hidden">
                      <text y="8" dominantBaseline="central" className="node-sublabel">
                        {clipTextByWidth(subText, entry.width - 22, 5.7, 9.6)}
                      </text>
                    </svg>
                  </g>
                </g>
              );
            }

            const displaySteps = pickDisplaySteps(entry, activeStepIdx);
            const pillBoxes: Array<{ stepIdx: number; label: string; x: number; w: number }> = [];
            let cursorX = entry.width - 10;
            for (let i = displaySteps.length - 1; i >= 0; i--) {
              const sIdx = displaySteps[i];
              const label = `#${sIdx + 1}`;
              const w = Math.max(24, label.length * 6.5 + 10);
              cursorX -= w;
              pillBoxes.unshift({ stepIdx: sIdx, label, x: cursorX, w });
              cursorX -= 4;
            }

            const actionLabel = entry.actionKind ? ACTION_TAG_LABELS[entry.actionKind] : undefined;
            const actionTagW = actionLabel ? 30 : 0;
            const actionTagX = actionLabel ? cursorX - actionTagW - 1 : cursorX;
            const leftHeaderEnd = actionLabel ? actionTagX - 5 : cursorX;
            const nameAvailW = Math.max(64, leftHeaderEnd - 24);

            const summaryText =
              entry.summary || entry.reason || entry.displaySublabel || entry.file;
            const metricsText = [
              entry.focusRangeLabel,
              entry.isEntryPoint ? "入口" : null,
              entry.inDegree > 0 || entry.outDegree > 0
                ? `←${entry.inDegree} →${entry.outDegree}`
                : null
            ]
              .filter(Boolean)
              .join(" · ");
            const metricsW = metricsText
              ? Math.ceil(estimateTextWidth(metricsText, 6.1, 10.2)) + 10
              : 0;
            const leftFooterW = Math.max(60, entry.width - 24 - metricsW);

            const handleCardActivate = () => {
              if (entry.primarySteps.length > 0 && onSelectStep && !entry.active) {
                const targetStep =
                  entry.primarySteps.find((s) => s >= activeStepIdx) ??
                  entry.primarySteps[entry.primarySteps.length - 1];
                onSelectStep(targetStep);
              } else {
                onSelectFile(entry.file);
              }
            };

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
                  className={baseNodeClass}
                  onMouseEnter={() => {
                    onHoverEdge(null);
                    onHoverFile(entry.file);
                  }}
                  onMouseLeave={() => onHoverFile(null)}
                  onFocus={() => {
                    onFocusFile(entry.file);
                    const left = camera.x + entry.x * camera.scale;
                    const top = camera.y + entry.y * camera.scale;
                    if (
                      left < 0 ||
                      top < 0 ||
                      left + entry.width * camera.scale > size.width ||
                      top + entry.height * camera.scale > size.height
                    ) {
                      onSetManualCamera(center(entry, size, camera.scale));
                    }
                  }}
                  onBlur={() => onFocusFile(null)}
                  onClick={handleCardActivate}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      handleCardActivate();
                    }
                  }}
                >
                  {entry.active && !reducedMotion && arrivalKey > 0 && (
                    <rect
                      key={`ripple-${arrivalKey}`}
                      className={`node-arrival-ripple${transitionFx ? "" : " is-immediate"}`}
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
                  <rect
                    x="1.5"
                    y="7"
                    width="3"
                    height={entry.height - 14}
                    rx="1.5"
                    fill={entry.moduleColor}
                    opacity={entry.upcoming ? 0.58 : 0.94}
                  />

                  <circle className="node-indicator" cx="15" cy="17" r="3" />
                  <svg x="23" y="4" width={nameAvailW} height="24" overflow="hidden">
                    <text y="13" dominantBaseline="central" className="node-name">
                      {shortFileName(entry.file, nameAvailW, 7.1, 11.4)}
                    </text>
                  </svg>

                  {actionLabel && (
                    <g className={`node-action-tag ${actionTagTone(entry.actionKind)}`}>
                      <rect x={actionTagX} y="9" width={actionTagW} height="16" rx="4" />
                      <text
                        x={actionTagX + actionTagW / 2}
                        y="17"
                        textAnchor="middle"
                        dominantBaseline="central"
                      >
                        {actionLabel}
                      </text>
                    </g>
                  )}

                  {pillBoxes.map((pill) => {
                    const isActiveStepPill = pill.stepIdx === activeStepIdx;
                    const isUpcomingStepPill = pill.stepIdx > activeStepIdx;
                    return (
                      <g
                        key={pill.stepIdx}
                        className={`node-step-pill${isActiveStepPill ? " is-active-step" : isUpcomingStepPill ? " is-upcoming-step" : ""}`}
                        role="button"
                        tabIndex={0}
                        aria-label={`跳转到第 ${pill.stepIdx + 1} 步`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectStep?.(pill.stepIdx);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            onSelectStep?.(pill.stepIdx);
                          }
                        }}
                      >
                        <title>{`跳转到第 ${pill.stepIdx + 1} 步`}</title>
                        <rect x={pill.x} y="8.5" width={pill.w} height="17" rx="4" />
                        <text
                          x={pill.x + pill.w / 2}
                          y="17"
                          textAnchor="middle"
                          dominantBaseline="central"
                        >
                          {pill.label}
                        </text>
                      </g>
                    );
                  })}

                  <svg x="13" y="27" width={entry.width - 24} height="22" overflow="hidden">
                    <text y="11" dominantBaseline="central" className="node-summary">
                      {clipTextByWidth(summaryText, entry.width - 26, 6.3, 11.4)}
                    </text>
                  </svg>

                  <line
                    x1="12"
                    y1="51"
                    x2={entry.width - 12}
                    y2="51"
                    className="node-footer-divider"
                  />
                  <text
                    x="12"
                    y="64"
                    dominantBaseline="central"
                    className={entry.focusedSymbols.length > 0 ? "node-symbol-text" : "node-sublabel"}
                  >
                    {entry.focusedSymbols.length > 0
                      ? clipTextByWidth(
                          `ƒ ${entry.focusedSymbols.join(" · ")}`,
                          leftFooterW,
                          6.4,
                          11.0
                        )
                      : clipTextByWidth(
                          entry.displaySublabel || entry.moduleId,
                          leftFooterW,
                          6.2,
                          10.8
                        )}
                  </text>
                  {metricsText && (
                    <text
                      x={entry.width - 12}
                      y="64"
                      textAnchor="end"
                      dominantBaseline="central"
                      className="node-range-text"
                    >
                      {metricsText}
                    </text>
                  )}

                  {streaming && entry.isFrontier && (
                    <g
                      className="node-frontier-pill"
                      transform={`translate(${entry.width - 66}, -9)`}
                      aria-hidden="true"
                    >
                      <rect width="60" height="17" rx="8.5" />
                      <circle cx="9" cy="8.5" r="2.6" />
                      <text x="15" y="8.5" dominantBaseline="central">
                        思考至此
                      </text>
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
              <span
                className={`edge-tooltip-badge is-${hoveredEdge.kind}${hoveredEdge.isParallel ? " is-parallel" : ""}`}
              >
                {hoveredEdgeInfo.badge}
              </span>
              {hoveredEdge.isParallel && (
                <span className="edge-tooltip-parallel-tag">并行</span>
              )}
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
              hoveredNode.excluded ? "已排噪分支" : KIND_LABELS[hoveredNode.kind],
              hoveredNode.summary || hoveredNode.reason,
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

      {legendOpen && (
        <div className="exploration-legend-popover" role="dialog" aria-label="探索图图例">
          <div className="legend-section-title">连线箭头（悬停箭头看详情）</div>
          <div className="legend-row">
            <EdgeLegendGlyph kind="dependency" />
            <span>静态依赖（import / export / require）</span>
          </div>
          <div className="legend-row">
            <EdgeLegendGlyph kind="trail" />
            <span>模型探索轨迹（点击 #步骤 高亮）</span>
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
            <i className="legend-dot is-candidate" /> <span>虚线：搜索候选线索（右侧辅道展开）</span>
          </div>
          <div className="legend-row">
            <i className="legend-dot is-dependency" /> <span>紫标：关联依赖文件</span>
          </div>
          <div className="legend-row">
            <i className="legend-dot is-edited" /> <span>绿标：编辑 / 拟修改文件</span>
          </div>
        </div>
      )}
    </>
  );
}
