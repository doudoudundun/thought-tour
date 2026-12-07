import { useMemo, type CSSProperties, type PointerEvent } from "react";
import type { ExplorationEdge } from "../../lib/explorationGraph.js";
import type { BlueprintGraphResult, BlueprintModuleNode } from "../../lib/blueprintGraph.js";
import {
  basename,
  blueprintFlowGeometry,
  clipTextByWidth,
  shortFileName,
  type Camera,
  type Size
} from "./graphGeometry.js";

export function EdgeLegendGlyph({ kind }: { kind: ExplorationEdge["kind"] }) {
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

export interface BlueprintLayerProps {
  markerPrefix: string;
  blueprintGraph: BlueprintGraphResult;
  camera: Camera;
  size: Size;
  dragging: boolean;
  selectedBlueprintModId: string | null;
  hoveredBlueprintFlowId: string | null;
  onStartPan: (e: PointerEvent<SVGSVGElement>) => void;
  onMovePan: (e: PointerEvent<SVGSVGElement>) => void;
  onEndPan: () => void;
  onHoverFlow: (flowId: string | null) => void;
  onToggleSelectModule: (modId: string) => void;
  onSelectFile: (relPath: string) => void;
  onSelectStep?: (stepIndex: number) => void;
}

/**
 * Renders the repository architecture Blueprint Lens SVG canvas, module coverage
 * cards, cross-module import flows, and selected module inspection card.
 */
export function BlueprintLayer({
  markerPrefix,
  blueprintGraph,
  camera,
  size,
  dragging,
  selectedBlueprintModId,
  hoveredBlueprintFlowId,
  onStartPan,
  onMovePan,
  onEndPan,
  onHoverFlow,
  onToggleSelectModule,
  onSelectFile,
  onSelectStep
}: BlueprintLayerProps) {
  const blueprintModById = useMemo(
    () => new Map<string, BlueprintModuleNode>(blueprintGraph.modules.map((m) => [m.id, m])),
    [blueprintGraph.modules]
  );

  const selectedBlueprintModule = blueprintModById.get(selectedBlueprintModId ?? "") ?? null;
  const hoveredBlueprintFlow =
    !dragging && hoveredBlueprintFlowId
      ? blueprintGraph.flows.find((f) => f.id === hoveredBlueprintFlowId) ?? null
      : null;
  const hoveredBpFrom = hoveredBlueprintFlow
    ? blueprintModById.get(hoveredBlueprintFlow.fromModule)
    : undefined;
  const hoveredBpTo = hoveredBlueprintFlow
    ? blueprintModById.get(hoveredBlueprintFlow.toModule)
    : undefined;
  const hoveredBpGeom =
    hoveredBlueprintFlow && hoveredBpFrom && hoveredBpTo
      ? blueprintFlowGeometry(hoveredBpFrom, hoveredBpTo)
      : null;

  return (
    <>
      <svg
        className="exploration-svg"
        aria-label="项目架构分层蓝图"
        onPointerDown={onStartPan}
        onPointerMove={onMovePan}
        onLostPointerCapture={onEndPan}
      >
        <defs>
          <marker
            id={`${markerPrefix}-bp-flow`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path className="edge-arrow dependency" d="M0 0 L8 4 L0 8 Z" />
          </marker>
          <marker
            id={`${markerPrefix}-bp-flow-active`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path className="edge-arrow trail" d="M0 0 L8 4 L0 8 Z" />
          </marker>
        </defs>

        <g
          className="exploration-camera"
          style={{
            transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`
          }}
        >
          <g className="blueprint-layers" aria-hidden="true">
            {blueprintGraph.layers.map((layer) => (
              <g
                key={layer.id}
                className="blueprint-layer-wrap"
                style={{
                  transform: `translate(${layer.x}px, ${layer.y}px)`,
                  "--domain-color": layer.color
                } as CSSProperties}
              >
                <rect
                  className="domain-zone blueprint-layer-band"
                  width={layer.width}
                  height={layer.height}
                  rx={13}
                />
                <circle cx={14} cy={16} r={3.5} fill={layer.color} fillOpacity={0.92} />
                <text x={24} y={16} dominantBaseline="central" className="domain-title">
                  {layer.label}
                </text>
                <text
                  x={layer.width - 12}
                  y={16}
                  textAnchor="end"
                  dominantBaseline="central"
                  className="domain-meta"
                >
                  {`${layer.moduleCount} 模块`}
                </text>
              </g>
            ))}
          </g>

          <g className="blueprint-flows">
            {blueprintGraph.flows.map((flow) => {
              const fromMod = blueprintModById.get(flow.fromModule);
              const toMod = blueprintModById.get(flow.toModule);
              if (!fromMod || !toMod) return null;
              const { d } = blueprintFlowGeometry(fromMod, toMod);
              const isLit =
                hoveredBlueprintFlowId === flow.id ||
                (selectedBlueprintModId !== null &&
                  (flow.fromModule === selectedBlueprintModId ||
                    flow.toModule === selectedBlueprintModId));
              const isDim =
                (hoveredBlueprintFlowId !== null && !isLit) ||
                (selectedBlueprintModId !== null && !hoveredBlueprintFlowId && !isLit);
              return (
                <g key={flow.id}>
                  <path
                    className={`blueprint-flow-edge${flow.active ? " is-active" : flow.visited ? " is-visited" : ""}${isLit ? " is-lit" : ""}${isDim ? " is-dim" : ""}`}
                    d={d}
                    markerEnd={`url(#${markerPrefix}-${flow.active || isLit ? "bp-flow-active" : "bp-flow"})`}
                  />
                  <path
                    className="exploration-edge-hit"
                    d={d}
                    onMouseEnter={() => onHoverFlow(flow.id)}
                    onMouseLeave={() => onHoverFlow(null)}
                  >
                    <title>
                      {`${flow.fromModule} → ${flow.toModule} (${flow.edgeCount} imports)${
                        flow.sampleSymbols.length ? `\n${flow.sampleSymbols.join(" · ")}` : ""
                      }`}
                    </title>
                  </path>
                </g>
              );
            })}
          </g>

          <g className="blueprint-modules">
            {blueprintGraph.modules.map((mod) => {
              const isSelected = selectedBlueprintModId === mod.id;
              const covLabel =
                mod.coverageStatus === "active"
                  ? "当前聚焦"
                  : mod.coverageStatus === "visited"
                    ? `已读 ${mod.visitedFileCount}`
                    : mod.coverageStatus === "gap"
                      ? "未读缺口"
                      : "未探索";
              const titleMaxW = mod.width - 78;
              const footerLeft =
                mod.keyExports.length > 0
                  ? `ƒ ${mod.keyExports.slice(0, 3).join(" · ")}`
                  : mod.entryFiles[0]
                    ? shortFileName(mod.entryFiles[0], mod.width - 80)
                    : mod.layer;
              return (
                <g
                  key={mod.id}
                  className="exploration-node-wrap"
                  style={{ transform: `translate(${mod.x}px, ${mod.y}px)` }}
                >
                  <g
                    data-blueprint-module={mod.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`查看模块 ${mod.id}`}
                    className={`blueprint-module-card is-cov-${mod.coverageStatus}${isSelected ? " is-selected" : ""}`}
                    onClick={() => onToggleSelectModule(mod.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onToggleSelectModule(mod.id);
                      }
                    }}
                  >
                    <rect
                      className="node-halo"
                      x="-3"
                      y="-3"
                      width={mod.width + 6}
                      height={mod.height + 6}
                      rx="12"
                    />
                    <rect className="node-body" width={mod.width} height={mod.height} rx="9" />
                    <rect
                      x="1.5"
                      y="7"
                      width="3"
                      height={mod.height - 14}
                      rx="1.5"
                      fill={mod.color}
                      opacity={mod.coverageStatus === "unvisited" ? 0.48 : 0.94}
                    />
                    <text x="14" y="20" dominantBaseline="central" className="node-name">
                      {clipTextByWidth(mod.name, titleMaxW, 6.8, 11)}
                    </text>
                    <text
                      x={mod.width - 10}
                      y="20"
                      textAnchor="end"
                      dominantBaseline="central"
                      className={`blueprint-cov-tag is-${mod.coverageStatus}`}
                    >
                      {covLabel}
                    </text>
                    <text x="14" y="44" dominantBaseline="central" className="node-summary">
                      {clipTextByWidth(mod.role, mod.width - 24, 6.1, 10.6)}
                    </text>
                    <line
                      x1="12"
                      y1="62"
                      x2={mod.width - 12}
                      y2="62"
                      className="node-footer-divider"
                    />
                    <text x="14" y="75" dominantBaseline="central" className="node-symbol-text">
                      {clipTextByWidth(footerLeft, mod.width - 78, 6.1, 10.4)}
                    </text>
                    <text
                      x={mod.width - 12}
                      y="75"
                      textAnchor="end"
                      dominantBaseline="central"
                      className="node-range-text"
                    >
                      {`${mod.fileCount} 文件`}
                    </text>
                  </g>
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {hoveredBlueprintFlow && hoveredBpGeom && size.width > 0 && (() => {
        const rawX = camera.x + hoveredBpGeom.midX * camera.scale;
        const rawY = camera.y + hoveredBpGeom.midY * camera.scale;
        const cardWidth = Math.min(316, Math.max(220, size.width - 24));
        const left = Math.max(12, Math.min(size.width - cardWidth - 12, rawX - cardWidth / 2));
        const placeBelow = rawY < 160;
        const top = placeBelow
          ? Math.min(Math.max(48, size.height - 96), Math.max(48, rawY + 14))
          : Math.max(120, Math.min(Math.max(120, size.height - 54), rawY - 14));
        return (
          <div
            className={`exploration-edge-tooltip${placeBelow ? "" : " is-above"}`}
            style={{ left: `${left}px`, top: `${top}px`, width: `${cardWidth}px` }}
            role="status"
          >
            <div className="edge-tooltip-header">
              <EdgeLegendGlyph kind={hoveredBlueprintFlow.active ? "trail" : "dependency"} />
              <span className="edge-tooltip-badge is-dependency">
                {`跨模块依赖 · ${hoveredBlueprintFlow.edgeCount} imports`}
              </span>
            </div>
            <div className="edge-tooltip-direction">
              {hoveredBlueprintFlow.fromModule} → {hoveredBlueprintFlow.toModule}
            </div>
            {hoveredBlueprintFlow.sampleSymbols.length > 0 && (
              <div className="edge-tooltip-symbols">
                {`关键符号：${hoveredBlueprintFlow.sampleSymbols.join(" · ")}`}
              </div>
            )}
          </div>
        );
      })()}

      {selectedBlueprintModule && (
        <div className="exploration-file-meta is-blueprint" role="status">
          <span>
            {selectedBlueprintModule.id} · {selectedBlueprintModule.fileCount} 文件
            {selectedBlueprintModule.gapReason ? ` · ${selectedBlueprintModule.gapReason}` : ""}
          </span>
          <small>{selectedBlueprintModule.role}</small>
          <div className="blueprint-detail-actions">
            {[...new Set([...selectedBlueprintModule.entryFiles, ...selectedBlueprintModule.hubFiles])]
              .slice(0, 3)
              .map((file) => (
                <button
                  key={file}
                  type="button"
                  className="intent-link-btn input-mono"
                  onClick={() => onSelectFile(file)}
                  title={`查看 ${file}`}
                >
                  {basename(file)}
                </button>
              ))}
            {selectedBlueprintModule.stepIndices.length > 0 && onSelectStep && (
              <button
                type="button"
                className="intent-link-btn is-step"
                onClick={() => onSelectStep(selectedBlueprintModule.stepIndices[0])}
              >
                跳到 #{selectedBlueprintModule.stepIndices[0] + 1}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
