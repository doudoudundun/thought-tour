import { useEffect, useRef, useState } from "react";
import { Download, FilterX, FoldVertical, Image as ImageIcon, Layers, RotateCcw, SlidersHorizontal, UnfoldVertical } from "lucide-react";
import { runSharedTransition, useSharedPill } from "../../lib/sharedTransitions.js";
import type {
  ExplorationExcludedCandidate,
  ExplorationRevealScope
} from "../../lib/explorationGraph.js";

export interface GraphToolbarProps {
  hasBlueprint: boolean;
  isBlueprintLens: boolean;
  streaming: boolean;
  hasSteps: boolean;
  nodeCount: number;
  spineCount: number;
  domainCount: number;
  blueprintLayerCount: number;
  blueprintModuleCount: number;
  coveredBlueprintCount: number;
  hasHiddenOrShownCandidates: boolean;
  showCandidates: boolean;
  hiddenCandidateCount: number;
  visibleCandidateCount: number;
  showExcluded?: boolean;
  excludedCandidates?: ExplorationExcludedCandidate[];
  revealScope: ExplorationRevealScope;
  effectiveRevealScope: ExplorationRevealScope;
  hasMultiplePhases: boolean;
  hasSession: boolean;
  canClearSession: boolean;
  collapsedModuleCount?: number;
  exportingImage?: boolean;
  onChangeLens: (lens: "trail" | "blueprint") => void;
  onToggleCandidates: () => void;
  onToggleExcluded?: () => void;
  onToggleCollapseAllModules?: () => void;
  onExportSvg?: () => void;
  onExportPng?: () => void;
  onChangeRevealScope: (scope: ExplorationRevealScope) => void;
  onClearSession?: () => void;
}

/**
 * Compact top HUD toolbar for CodeGraphView. Keeps only the primary lens switch
 * and metric visible, consolidating reveal scope, search clues, and reset into
 * an on-demand "视图" options popover.
 */
export function GraphToolbar({
  hasBlueprint,
  isBlueprintLens,
  streaming,
  hasSteps,
  nodeCount,
  spineCount,
  domainCount,
  blueprintLayerCount,
  blueprintModuleCount,
  coveredBlueprintCount,
  hasHiddenOrShownCandidates,
  showCandidates,
  hiddenCandidateCount,
  visibleCandidateCount,
  showExcluded = false,
  excludedCandidates = [],
  revealScope,
  effectiveRevealScope,
  hasMultiplePhases,
  hasSession,
  canClearSession,
  collapsedModuleCount = 0,
  exportingImage = false,
  onChangeLens,
  onToggleCandidates,
  onToggleExcluded,
  onToggleCollapseAllModules,
  onExportSvg,
  onExportPng,
  onChangeRevealScope,
  onClearSession
}: GraphToolbarProps) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsWrapRef = useRef<HTMLDivElement | null>(null);
  const optionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lensPill = useSharedPill<HTMLDivElement>(isBlueprintLens ? "blueprint" : "trail", [hasBlueprint]);
  const scopePill = useSharedPill<HTMLDivElement>(effectiveRevealScope, [optionsOpen, hasMultiplePhases, isBlueprintLens]);

  useEffect(() => {
    if (!optionsOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (!optionsWrapRef.current?.contains(e.target as Node)) {
        setOptionsOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOptionsOpen(false);
        optionsTriggerRef.current?.focus();
      }
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [optionsOpen]);

  const canExportGraph =
    Boolean(onExportSvg || onExportPng) &&
    (isBlueprintLens ? blueprintModuleCount > 0 : nodeCount > 0);
  const canToggleFold = !isBlueprintLens && domainCount > 1 && Boolean(onToggleCollapseAllModules);
  const allModulesCollapsed = domainCount > 0 && collapsedModuleCount >= domainCount;

  const showOptionsBtn =
    (!isBlueprintLens && (nodeCount > 0 || revealScope !== "built" || hasHiddenOrShownCandidates)) ||
    canExportGraph ||
    canToggleFold ||
    (hasSession && canClearSession);

  const badgeParts: string[] = [];
  if (!isBlueprintLens) {
    if (effectiveRevealScope === "phase") badgeParts.push("本阶段");
    else if (effectiveRevealScope === "active") badgeParts.push("逐帧");
    if (showCandidates && visibleCandidateCount > 0) badgeParts.push("+线索");
  }

  const excludedTooltipList = excludedCandidates
    .slice(0, 6)
    .map((c) => `#${c.stepIndex + 1} ${c.file}`)
    .join(" · ");
  const excludedTooltip = excludedCandidates.length
    ? `${showExcluded ? "点击收起已排噪分支" : "点击展开已排噪分支"}：${excludedTooltipList}${
        excludedCandidates.length > 6 ? ` 等 ${excludedCandidates.length} 处` : ""
      }`
    : undefined;

  return (
    <div className="exploration-toolbar" role="toolbar" aria-label="探索图控制">
      <div className="exploration-hud-left">
        {hasBlueprint && (
          <div className="exploration-scope-toggle lg-shared-track" role="group" aria-label="图谱视角切换" ref={lensPill.containerRef}>
            <span
              className={lensPill.indicatorClassName}
              style={lensPill.indicatorStyle}
              aria-hidden="true"
            />
            <button
              type="button"
              className={!isBlueprintLens ? "active" : ""}
              aria-pressed={!isBlueprintLens}
              data-shared-pill-active={!isBlueprintLens ? "true" : undefined}
              onClick={() => runSharedTransition(() => onChangeLens("trail"), { kind: "lens" })}
              title="查看模型探索足迹与读取轨迹"
            >
              探索链路
            </button>
            <button
              type="button"
              className={isBlueprintLens ? "active" : ""}
              aria-pressed={isBlueprintLens}
              data-shared-pill-active={isBlueprintLens ? "true" : undefined}
              onClick={() => runSharedTransition(() => onChangeLens("blueprint"), { kind: "lens" })}
              title="查看仓库分层架构蓝图与模型覆盖范围"
            >
              项目蓝图
            </button>
          </div>
        )}

        <div className="exploration-status-metric">
          {streaming && !isBlueprintLens && <span className="live-dot" aria-hidden="true" />}
          <span>
            {isBlueprintLens
              ? hasSteps
                ? `${blueprintLayerCount} 层 · 覆盖 ${coveredBlueprintCount}/${blueprintModuleCount} 模块`
                : `${blueprintLayerCount} 架构层 · ${blueprintModuleCount} 模块`
              : streaming
                ? `搭建中 · ${spineCount} 节点`
                : nodeCount > 0
                  ? `${domainCount} 模块域 · ${spineCount} 节点`
                  : "等待探索节点"}
          </span>
        </div>
      </div>

      <div className="exploration-hud-right">
        {canToggleFold && (
          <button
            type="button"
            className={`exploration-toolbar-btn${collapsedModuleCount > 0 ? " active" : ""}`}
            onClick={onToggleCollapseAllModules}
            title={
              allModulesCollapsed
                ? "展开全部模块域（也可点击单个模块标题栏独立折叠/展开）"
                : "一键折叠全部模块域，仅保留模块级拓扑依赖（点击单个模块标题栏可单独展开）"
            }
          >
            {allModulesCollapsed ? <UnfoldVertical size={12} /> : <FoldVertical size={12} />}
            <span className="exploration-btn-label">
              {allModulesCollapsed
                ? "展开模块"
                : collapsedModuleCount > 0
                  ? `已折叠 ${collapsedModuleCount}/${domainCount}`
                  : "折叠模块"}
            </span>
          </button>
        )}

        {!isBlueprintLens && excludedCandidates.length > 0 && onToggleExcluded && (
          <button
            type="button"
            className={`exploration-toolbar-btn exploration-excluded-toggle${
              showExcluded ? " active" : ""
            }`}
            aria-pressed={showExcluded}
            onClick={onToggleExcluded}
            title={excludedTooltip}
          >
            <FilterX size={12} />
            <span>{`已排噪 ${excludedCandidates.length} 处`}</span>
          </button>
        )}

        {showOptionsBtn && (
          <div className="graph-options-wrap" ref={optionsWrapRef}>
            <button
              type="button"
              ref={optionsTriggerRef}
              className={`exploration-toolbar-btn graph-options-trigger${optionsOpen ? " active" : ""}`}
              aria-label="图谱视图选项"
              aria-expanded={optionsOpen}
              aria-haspopup="dialog"
              onClick={() => setOptionsOpen((v) => !v)}
              title="显影范围、搜索线索与画布控制"
            >
              <SlidersHorizontal size={12} />
              <span className="exploration-btn-label">视图</span>
              {badgeParts.length > 0 && (
                <span className="graph-options-badge">{badgeParts.join(" · ")}</span>
              )}
            </button>

            {optionsOpen && (
              <div className="graph-options-popover" role="dialog" aria-label="图谱视图设置">
                {!isBlueprintLens && (nodeCount > 0 || revealScope !== "built") && (
                  <div className="graph-options-section">
                    <span className="graph-options-label">链路显影范围</span>
                    <div className="exploration-scope-toggle lg-shared-track" role="group" aria-label="链路显影范围" ref={scopePill.containerRef}>
                      <span
                        className={scopePill.indicatorClassName}
                        style={scopePill.indicatorStyle}
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        className={effectiveRevealScope === "built" ? "active" : ""}
                        aria-pressed={effectiveRevealScope === "built"}
                        data-shared-pill-active={effectiveRevealScope === "built" ? "true" : undefined}
                        onClick={() => onChangeRevealScope("built")}
                        title="随模型思考实时搭建完整链路，点击步骤高亮聚焦"
                      >
                        全链
                      </button>
                      {hasMultiplePhases && (
                        <button
                          type="button"
                          className={effectiveRevealScope === "phase" ? "active" : ""}
                          aria-pressed={effectiveRevealScope === "phase"}
                          data-shared-pill-active={effectiveRevealScope === "phase" ? "true" : undefined}
                          onClick={() => onChangeRevealScope("phase")}
                          title="仅显影当前阶段探索到的节点与连接"
                        >
                          本阶段
                        </button>
                      )}
                      <button
                        type="button"
                        className={effectiveRevealScope === "active" ? "active" : ""}
                        aria-pressed={effectiveRevealScope === "active"}
                        data-shared-pill-active={effectiveRevealScope === "active" ? "true" : undefined}
                        onClick={() => onChangeRevealScope("active")}
                        title="仅显影至当前步骤，隐藏后续未读节点"
                      >
                        逐帧
                      </button>
                    </div>
                  </div>
                )}

                {(!isBlueprintLens && hasHiddenOrShownCandidates) || canExportGraph || (hasSession && onClearSession) ? (
                  <div className="graph-options-actions">
                    {!isBlueprintLens && hasHiddenOrShownCandidates && (
                      <button
                        type="button"
                        className={`exploration-toolbar-btn exploration-clue-toggle${
                          showCandidates ? " active" : ""
                        }`}
                        onClick={onToggleCandidates}
                        title={
                          showCandidates
                            ? "收起未深入精读的搜索候选线索"
                            : "在探索图中展开全部搜索候选线索"
                        }
                      >
                        <Layers size={11} />
                        <span>
                          {showCandidates
                            ? `收起搜索线索 (${visibleCandidateCount})`
                            : `展开 +${hiddenCandidateCount} 线索`}
                        </span>
                      </button>
                    )}

                    {canExportGraph && onExportSvg && (
                      <button
                        type="button"
                        className="exploration-toolbar-btn"
                        disabled={exportingImage}
                        onClick={() => {
                          setOptionsOpen(false);
                          onExportSvg();
                        }}
                        title="导出高清矢量 SVG 架构图（可直接放入文档、Figma 或 PR 评论）"
                      >
                        <Download size={12} />
                        <span>导出 SVG</span>
                      </button>
                    )}

                    {canExportGraph && onExportPng && (
                      <button
                        type="button"
                        className="exploration-toolbar-btn"
                        disabled={exportingImage}
                        onClick={() => {
                          setOptionsOpen(false);
                          onExportPng();
                        }}
                        title="导出 2x 高清 PNG 架构图"
                      >
                        <ImageIcon size={12} />
                        <span>{exportingImage ? "导出 PNG…" : "导出 PNG"}</span>
                      </button>
                    )}

                    {hasSession && onClearSession && (
                      <button
                        type="button"
                        className="exploration-toolbar-btn"
                        onClick={() => {
                          setOptionsOpen(false);
                          onClearSession();
                        }}
                        title="清空当前探索图，回到空白画布"
                        aria-label="清空当前探索图"
                      >
                        <RotateCcw size={12} />
                        <span>清空探索图</span>
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
