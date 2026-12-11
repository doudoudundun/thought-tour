import { useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  Download,
  FileCode2,
  Flame,
  HelpCircle,
  Search,
  Sparkles,
  Waypoints,
  X
} from "lucide-react";
import type { SessionPhase, SessionStageKind, StepActionKind, SubagentRunSummary, TourSession, TourStep } from "@thought-tour/shared";
import { SubagentRunCard } from "../../components/SubagentRunCard.js";
import { DiffCounts } from "../../components/UnifiedDiff.js";
import { downloadStageMarkdown, downloadTourMarkdown } from "../../lib/exportTour.js";
import { downloadInteractiveTourHtml } from "../../lib/exportInteractiveHtml.js";
import type { ReadingOrderModel, StepOrderMode } from "../../lib/readingOrder.js";
import { SUBAGENT_STATUS_LABELS, type StepEvidenceResult } from "../../lib/stepPresentation.js";
import {
  cleanStepTitle,
  detectStageBottleneck,
  formatStageDuration,
  getStepListBadge,
  isSubagentRunAtStep,
  matchesStepFilter,
  STEP_RENDER_BATCH,
  type StageModel,
  type StepFilterKind
} from "./guideStageModel.js";

function OrphanSubagentRuns({ sessionId, runs, onInspectFile }: {
  sessionId: string;
  runs: SubagentRunSummary[];
  onInspectFile: (file: string, line?: number) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="subagent-orphans" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>未挂接子任务（{runs.length}）</summary>
      {open && (
        <div className="subagent-card-list">
          {runs.map((run) => (
            <SubagentRunCard key={run.id} sessionId={sessionId} run={run} onInspectFile={onInspectFile} />
          ))}
        </div>
      )}
    </details>
  );
}

export type GuidePopover = "none" | "stages" | "steps" | "context" | "cot" | "noise";

const STAGE_KIND_BADGES: Record<SessionStageKind, string> = {
  discover: "探索",
  implement: "改动",
  verify: "验证",
  plan: "收敛"
};

const NOISE_REASON_LABELS = {
  "loop-repeat": "重复打转",
  hallucination: "幻觉路径",
  "empty-spin": "空转思考",
  "history-context": "读取历史对话"
} as const;

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export interface GuidePopoversProps {
  popover: GuidePopover;
  session: TourSession | null;
  activeStep: TourStep;
  activeIndex: number;
  steps: TourStep[];
  stageModel: StageModel;
  stepOrderMode?: StepOrderMode;
  readingOrder?: ReadingOrderModel;
  reorderingReading?: boolean;
  onChangeStepOrderMode?: (mode: StepOrderMode) => void;
  onReorderSessionForReading?: () => Promise<void> | void;
  evidence: StepEvidenceResult;
  pinBlast: boolean;
  hitCount: number;
  blastCount: number;
  hasContextCard: boolean;
  renarrating: boolean;
  copiedCot: boolean;
  stepsFilter: StepFilterKind;
  stepsQuery: string;
  phaseExpandOverride: Record<number, boolean>;
  expandedLimitByPhase: Record<number, number>;
  flatLimit: number;
  renderActionIcon: (kind: StepActionKind) => ReactNode;
  onChangeStepsFilter: (next: StepFilterKind) => void;
  onChangeStepsQuery: (next: string) => void;
  onTogglePhaseGroup: (pIdx: number, nextExpanded: boolean) => void;
  onExpandPhaseRows: (pIdx: number, count: number) => void;
  onShowMoreFlat: () => void;
  onPauseAutoPlay: () => void;
  onSelect: (index: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onTogglePin: () => void;
  onRenarrate: () => void;
  onNarrateBatch: (payload: {
    stepIndices?: number[];
    startStep?: number;
    endStep?: number;
    allMissing?: boolean;
  }) => void;
  onRefreshDossier?: () => void;
  onCopyCot: () => void;
  onFocusStage?: (phase: SessionPhase) => void;
  onAnalyzeStage?: (phase: SessionPhase) => void;
  onOpenIntentOverlay?: () => void;
  onExportInteractiveHtml?: (session: TourSession) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Renders on-demand popovers anchored to GuideDock:
 * - `"stages"`: macro-stage switcher & stage-level graph/review/export shortcuts
 * - `"steps"`: searchable & phase-collapsible full step timeline with 60-step pagination
 * - `"context"`: search hits, downstream blast radius, discarded hypothesis, Socratic hint
 * - `"cot"`: raw open-CoT reasoning & re-narration trigger
 * - `"noise"`: filtered spinning-step audit trail
 */
export function GuidePopovers({
  popover,
  session,
  activeStep,
  activeIndex,
  steps,
  stageModel,
  stepOrderMode = "execution",
  readingOrder,
  reorderingReading = false,
  onChangeStepOrderMode,
  onReorderSessionForReading,
  evidence,
  pinBlast,
  hitCount,
  blastCount,
  hasContextCard,
  renarrating,
  copiedCot,
  stepsFilter,
  stepsQuery,
  phaseExpandOverride,
  expandedLimitByPhase,
  flatLimit,
  renderActionIcon,
  onChangeStepsFilter,
  onChangeStepsQuery,
  onTogglePhaseGroup,
  onExpandPhaseRows,
  onShowMoreFlat,
  onPauseAutoPlay,
  onSelect,
  onInspectFile,
  onTogglePin,
  onRenarrate,
  onNarrateBatch,
  onRefreshDossier,
  onCopyCot,
  onFocusStage,
  onAnalyzeStage,
  onOpenIntentOverlay,
  onExportInteractiveHtml,
  onClose
}: GuidePopoversProps) {
  if (popover === "none") return null;

  const heuristicStepCount = steps.filter((step) => step.narrator.source === "heuristic").length;
  const subagentRuns = popover === "steps"
    ? [...new Map(session?.subagentRuns?.map((run) => [run.id, run])).values()]
    : [];
  const orphanRuns = subagentRuns.filter((run) => !steps.some((step) => isSubagentRunAtStep(run, step)));
  const ariaLabel =
    popover === "stages"
      ? "阶段切换与复盘"
      : popover === "steps"
        ? "步骤列表"
        : popover === "context"
          ? "线索与影响"
          : popover === "noise"
            ? "已精简步骤详情"
            : "原始思考";

  return (
    <div className="guide-popover" role="dialog" aria-label={ariaLabel}>
      {popover === "stages" && (
        <>
          <div className="guide-popover-head">
            <span>阶段性拆分 ({stageModel.phases.length})</span>
            <div className="guide-popover-actions">
              {onRefreshDossier && session?.dossier?.source !== "llm" && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={session?.dossier?.status === "pending"}
                  onClick={onRefreshDossier}
                  title="用解说模型重新提炼全程意图与阶段脉络"
                >
                  <Sparkles size={12} />
                  <span>{session?.dossier?.status === "pending" ? "提炼中…" : "AI 提炼阶段"}</span>
                </button>
              )}
              {onOpenIntentOverlay && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    onClose();
                    onOpenIntentOverlay();
                  }}
                  title="打开完整的意图、假设账本与覆盖缺口总览"
                >
                  <Compass size={12} />
                  <span>完整意图总览</span>
                </button>
              )}
              <button
                type="button"
                className="btn-icon"
                onClick={onClose}
                aria-label="关闭阶段浮层"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          <div className="guide-stage-list">
            {stageModel.phases.map((phase, pIdx) => {
              const isCurrent = pIdx === stageModel.activePhaseIdx;
              const duration = formatStageDuration(steps, phase.startStep, phase.endStep);
              const bottleneck = detectStageBottleneck(steps, phase.startStep, phase.endStep);
              const stepCount = phase.endStep - phase.startStep + 1;
              const hasHeuristic = steps
                .slice(phase.startStep, phase.endStep + 1)
                .some((step) => step.narrator.source === "heuristic");
              const phaseTurn = phase.turnIndex ?? steps[phase.startStep]?.turnIndex ?? 1;
              const prevPhase = pIdx > 0 ? stageModel.phases[pIdx - 1] : undefined;
              const prevPhaseTurn = prevPhase
                ? (prevPhase.turnIndex ?? steps[prevPhase.startStep]?.turnIndex ?? 1)
                : 0;
              const showTurnBanner = stageModel.turnCount > 1 && (pIdx === 0 || phaseTurn !== prevPhaseTurn);
              const turnSummary = session?.turns?.find((t) => t.turnIndex === phaseTurn);
              const turnPrompt =
                phase.turnPrompt || turnSummary?.prompt || steps[phase.startStep]?.turnPrompt;
              return (
                <div key={`${phase.startStep}-${pIdx}`} className="guide-stage-slot">
                  {showTurnBanner && (
                    <div className="guide-turn-banner" role="separator" aria-label={`第 ${phaseTurn} 轮对话`}>
                      <span className="guide-turn-banner-tag">第 {phaseTurn} 轮对话</span>
                      {turnPrompt && (
                        <span className="guide-turn-banner-prompt" title={turnPrompt}>
                          {turnPrompt}
                        </span>
                      )}
                    </div>
                  )}
                  <div className={`guide-stage-item${isCurrent ? " is-current" : ""}`}>
                  <button
                    type="button"
                    className="guide-stage-item-main"
                    onClick={() => {
                      onPauseAutoPlay();
                      onSelect(phase.startStep);
                      onClose();
                    }}
                  >
                    <span className="guide-stage-item-title">
                      <span>{`阶段 ${pIdx + 1} · ${phase.title}`}</span>
                      {phase.stageKind && (
                        <span className={`intent-stage-kind is-${phase.stageKind}`}>
                          {STAGE_KIND_BADGES[phase.stageKind]}
                        </span>
                      )}
                      {bottleneck && (
                        <span className="intent-stage-warn">
                          {bottleneck === "repeat-edit" ? "高频改动" : "反复调试"}
                        </span>
                      )}
                    </span>
                    <span className="guide-stage-item-meta input-mono">
                      #{phase.startStep + 1}
                      {phase.endStep > phase.startStep ? `–${phase.endStep + 1}` : ""} ({stepCount}步
                      {duration ? ` · ${duration}` : ""})
                    </span>
                  </button>
                  <p className="guide-stage-item-summary">{phase.keyTakeaway || phase.summary}</p>
                  <div className="guide-stage-item-actions">
                    {hasHeuristic && (
                      <button
                        type="button"
                        className="intent-link-btn is-accent"
                        onClick={() =>
                          onNarrateBatch({
                            startStep: phase.startStep,
                            endStep: phase.endStep
                          })
                        }
                        title={`精讲阶段 ${pIdx + 1} 中仍为快速摘要的步骤`}
                      >
                        <Sparkles size={10} />
                        <span>精讲本阶段</span>
                      </button>
                    )}
                    {onFocusStage && (
                      <button
                        type="button"
                        className="intent-link-btn"
                        onClick={() => {
                          onFocusStage(phase);
                          onClose();
                        }}
                      >
                        <Waypoints size={10} />
                        <span>本阶段图谱</span>
                      </button>
                    )}
                    {onAnalyzeStage && (
                      <button
                        type="button"
                        className="intent-link-btn"
                        onClick={() => {
                          onAnalyzeStage(phase);
                          onClose();
                        }}
                      >
                        <Sparkles size={10} />
                        <span>复盘本阶段</span>
                      </button>
                    )}
                    {session && (
                      <button
                        type="button"
                        className="intent-link-btn"
                        onClick={() => downloadStageMarkdown(session, pIdx)}
                      >
                        <Download size={10} />
                        <span>导出阶段</span>
                      </button>
                    )}
                  </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {popover === "steps" && (
        <>
          <div className="guide-popover-head">
            <div className="guide-step-list-heading">
              <span>全部思考步骤 ({steps.length})</span>
              {subagentRuns.length > 0 && <span className="subagent-meta-pill">含 {subagentRuns.length} 个子任务</span>}
            </div>
            <div className="guide-popover-actions">
              {heuristicStepCount > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onNarrateBatch({ allMissing: true })}
                  title="将所有仍为快速摘要的步骤加入 AI 精讲队列"
                >
                  <Sparkles size={12} />
                  <span>补齐 AI 精讲 ({heuristicStepCount})</span>
                </button>
              )}
              {session && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => downloadTourMarkdown(session)}
                    title="导出当前完整导览报告 (.md)"
                  >
                    <Download size={12} />
                    <span>导出 .md</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      if (onExportInteractiveHtml) {
                        void onExportInteractiveHtml(session);
                      } else {
                        downloadInteractiveTourHtml(session);
                      }
                    }}
                    title="导出单文件离线交互式导览网页 (.html)，包含探索图谱、源码、解说卡片与批注"
                  >
                    <FileCode2 size={12} />
                    <span>导出 .html</span>
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn-icon"
                onClick={onClose}
                aria-label="关闭"
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <div className="guide-step-filter-bar">
            <div className="guide-step-filter-seg" role="group" aria-label="步骤类型筛选">
              {(
                [
                  ["all", "全部"],
                  ["pivots", "关键转向"],
                  ["changes", "改动与验证"]
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={stepsFilter === val ? "active" : ""}
                  aria-pressed={stepsFilter === val}
                  onClick={() => onChangeStepsFilter(val)}
                >
                  {label}
                </button>
              ))}
            </div>
            {readingOrder?.hasReordering && onChangeStepOrderMode && (
              <div className="guide-step-filter-seg" role="group" aria-label="步骤展示顺序">
                {(
                  [
                    ["reading", "阅读序"],
                    ["execution", "执行序"]
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={stepOrderMode === val ? "active" : ""}
                    aria-pressed={stepOrderMode === val}
                    onClick={() => onChangeStepOrderMode(val)}
                    title={
                      val === "reading"
                        ? `将 ${readingOrder.reorderedCount} 处被并行打断的同文件续读聚拢到一起`
                        : "按模型原始工具调用的时间顺序展示"
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {readingOrder?.needsPhysicalReorder &&
              onReorderSessionForReading &&
              session?.status !== "running" &&
              session?.status !== "watching" && (
                <button
                  type="button"
                  className="btn btn-sm guide-reorder-commit-btn"
                  disabled={reorderingReading}
                  onClick={() => void onReorderSessionForReading()}
                  title={`正式按阅读序重编 ${readingOrder.reorderedCount} 处同文件续读的步骤号，并仅对受影响步骤重新精讲`}
                >
                  <span>{reorderingReading ? "重编中…" : "重编真序号"}</span>
                </button>
              )}
            <input
              type="search"
              className="guide-step-search input"
              value={stepsQuery}
              onChange={(e) => onChangeStepsQuery(e.target.value)}
              placeholder="按文件名或步骤标题筛选…"
              aria-label="筛选探索步骤"
            />
          </div>
          <div className="guide-step-list">
            {(() => {
              const pivotSet = stageModel.pivotSet;
              const phases = stageModel.phases;
              const validGrouped =
                phases.length > 0 && phases[phases.length - 1]?.endStep === steps.length - 1;
              const normalizedQuery = stepsQuery.trim().toLowerCase();
              const isFiltered = stepsFilter !== "all" || normalizedQuery.length > 0;
              const orderedStepIndices =
                readingOrder && readingOrder.orderedStepIndices.length === steps.length
                  ? readingOrder.orderedStepIndices
                  : steps.map((_, idx) => idx);

              const renderRow = (step: TourStep, idx: number) => {
                const badge = getStepListBadge(step);
                const orderNote =
                  stepOrderMode === "reading" && readingOrder?.hasReordering
                    ? readingOrder.stepNoteByIndex.get(idx)
                    : undefined;
                return (
                  <button
                    key={step.id}
                    type="button"
                    className={`guide-step-row ${idx === activeIndex ? "active" : ""}`}
                    aria-current={idx === activeIndex ? "step" : undefined}
                    onClick={() => {
                      onPauseAutoPlay();
                      onSelect(idx);
                      onClose();
                    }}
                  >
                    <span className="guide-step-num input-mono">#{idx + 1}</span>
                    {renderActionIcon(step.actionKind)}
                    <span className="guide-step-title">{cleanStepTitle(step)}</span>
                    {orderNote && (
                      <span
                        className={`guide-step-order-tag is-${orderNote.kind}`}
                        title={orderNote.tooltip}
                      >
                        {orderNote.label}
                      </span>
                    )}
                    {pivotSet.has(idx) && (
                      <span className="guide-step-pivot-tag" title="思路转折">
                        转折
                      </span>
                    )}
                    {step.primaryFile && (
                      <span className="guide-step-file input-mono" title={step.primaryFile}>
                        {fileBasename(step.primaryFile)}
                      </span>
                    )}
                    {badge?.kind === "edit" && <DiffCounts additions={badge.additions} deletions={badge.deletions} />}
                    {badge?.kind === "bash" && (
                      <span className={`verification-badge guide-step-verification is-${badge.status}`}>
                        {badge.symbol} {badge.status === "passed" ? "通过" : "失败"}
                      </span>
                    )}
                    {badge?.kind === "delegate" && (
                      <span
                        className={`subagent-meta-pill subagent-status is-${badge.status}`}
                        title={SUBAGENT_STATUS_LABELS[badge.status]}
                      >
                        <span className="subagent-status-dot" aria-hidden="true" />
                        {badge.label}
                      </span>
                    )}
                  </button>
                );
              };

              if (!validGrouped) {
                const matched = orderedStepIndices
                  .map((idx) => ({ step: steps[idx], idx }))
                  .filter(({ step, idx }) =>
                    matchesStepFilter(step, idx, stepsFilter, normalizedQuery, pivotSet)
                  );
                const shown = matched.slice(0, flatLimit);
                const hasActiveOutside =
                  matched.length > flatLimit &&
                  !shown.some((item) => item.idx === activeIndex) &&
                  matched.find((item) => item.idx === activeIndex);
                const visibleRows = hasActiveOutside ? [...shown, hasActiveOutside] : shown;
                return matched.length ? (
                  <>
                    {visibleRows.map(({ step, idx }, rowPos) => {
                      const curTurn = step.turnIndex ?? 1;
                      const prevRowTurn =
                        rowPos > 0 ? (visibleRows[rowPos - 1]?.step.turnIndex ?? 1) : 0;
                      const showFlatTurnBanner =
                        stageModel.turnCount > 1 && (rowPos === 0 || curTurn !== prevRowTurn);
                      const turnSummary = session?.turns?.find((t) => t.turnIndex === curTurn);
                      const flatPrompt = step.turnPrompt || turnSummary?.prompt;
                      return (
                        <div key={step.id}>
                          {showFlatTurnBanner && (
                            <div className="guide-turn-banner" role="separator">
                              <span className="guide-turn-banner-tag">第 {curTurn} 轮对话</span>
                              {flatPrompt && (
                                <span className="guide-turn-banner-prompt" title={flatPrompt}>
                                  {flatPrompt}
                                </span>
                              )}
                            </div>
                          )}
                          {renderRow(step, idx)}
                        </div>
                      );
                    })}
                    {matched.length > visibleRows.length && (
                      <button
                        type="button"
                        className="guide-step-more-btn"
                        onClick={onShowMoreFlat}
                      >
                        显示其余 {matched.length - visibleRows.length} 步
                      </button>
                    )}
                  </>
                ) : (
                  <p className="guide-step-empty">没有匹配当前筛选条件的步骤。</p>
                );
              }

              const autoCollapseThreshold = steps.length > 24;
              const renderedGroups = phases
                .map((phase, pIdx) => {
                  const slice = orderedStepIndices
                    .filter((idx) => idx >= phase.startStep && idx <= phase.endStep)
                    .map((idx) => ({ step: steps[idx], idx }))
                    .filter(({ step, idx }) =>
                      matchesStepFilter(step, idx, stepsFilter, normalizedQuery, pivotSet)
                    );
                  if (slice.length === 0) return null;
                  const isCurrentPhase =
                    activeIndex >= phase.startStep && activeIndex <= phase.endStep;
                  const defaultExpanded = !autoCollapseThreshold || isCurrentPhase;
                  const expanded = isFiltered
                    ? true
                    : (phaseExpandOverride[pIdx] ?? defaultExpanded);
                  const phaseStepCount = phase.endStep - phase.startStep + 1;
                  const phaseLimit = expandedLimitByPhase[pIdx] ?? STEP_RENDER_BATCH;
                  const slicedRows = slice.slice(0, phaseLimit);
                  const extraActive =
                    slice.length > phaseLimit &&
                    !slicedRows.some((item) => item.idx === activeIndex) &&
                    slice.find((item) => item.idx === activeIndex);
                  const shownRows = extraActive ? [...slicedRows, extraActive] : slicedRows;
                  const phaseTurn = phase.turnIndex ?? steps[phase.startStep]?.turnIndex ?? 1;
                  const prevPhase = pIdx > 0 ? phases[pIdx - 1] : undefined;
                  const prevPhaseTurn = prevPhase
                    ? (prevPhase.turnIndex ?? steps[prevPhase.startStep]?.turnIndex ?? 1)
                    : 0;
                  const showGroupTurnBanner =
                    stageModel.turnCount > 1 && (pIdx === 0 || phaseTurn !== prevPhaseTurn);
                  const turnSummary = session?.turns?.find((t) => t.turnIndex === phaseTurn);
                  const groupTurnPrompt =
                    phase.turnPrompt || turnSummary?.prompt || steps[phase.startStep]?.turnPrompt;
                  return (
                    <div key={`${phase.startStep}-${pIdx}`} className="guide-step-phase-group">
                      {showGroupTurnBanner && (
                        <div className="guide-turn-banner" role="separator">
                          <span className="guide-turn-banner-tag">第 {phaseTurn} 轮对话</span>
                          {groupTurnPrompt && (
                            <span className="guide-turn-banner-prompt" title={groupTurnPrompt}>
                              {groupTurnPrompt}
                            </span>
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        className={`guide-step-phase-head${isCurrentPhase ? " is-current" : ""}`}
                        aria-expanded={expanded}
                        title={phase.summary}
                        onClick={() => onTogglePhaseGroup(pIdx, !expanded)}
                      >
                        <span className="guide-step-phase-title">
                          {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                          <span>{`阶段 ${pIdx + 1} · ${phase.title}`}</span>
                        </span>
                        <span className="guide-step-phase-meta input-mono">
                          {phase.editCount ? `${phase.editCount}改 · ` : ""}
                          {phase.endStep > phase.startStep
                            ? `#${phase.startStep + 1}–${phase.endStep + 1}`
                            : `#${phase.startStep + 1}`}
                          {` (${phaseStepCount})`}
                        </span>
                      </button>
                      {expanded && (
                        <>
                          {shownRows.map(({ step, idx }) => renderRow(step, idx))}
                          {slice.length > shownRows.length && (
                            <button
                              type="button"
                              className="guide-step-more-btn"
                              onClick={() => onExpandPhaseRows(pIdx, slice.length)}
                            >
                              展开本阶段其余 {slice.length - shownRows.length} 步
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
                .filter(Boolean);

              return renderedGroups.length ? (
                renderedGroups
              ) : (
                <p className="guide-step-empty">没有匹配当前筛选条件的步骤。</p>
              );
            })()}
          </div>
          {session && orphanRuns.length > 0 && (
            <OrphanSubagentRuns key={session.id} sessionId={session.id} runs={orphanRuns} onInspectFile={onInspectFile} />
          )}
        </>
      )}

      {popover === "noise" && (
        <>
          <div className="guide-popover-head">
            <span>已精简 {session?.filteredNoiseCount ?? session?.filteredNoiseSteps?.length ?? 0} 步无关项</span>
            <button type="button" className="btn-icon" onClick={onClose} aria-label="关闭精简详情">
              <X size={13} />
            </button>
          </div>
          {(() => {
            const records = session?.filteredNoiseSteps ?? [];
            const reasons = Object.keys(NOISE_REASON_LABELS) as Array<keyof typeof NOISE_REASON_LABELS>;
            const countFor = (reason: keyof typeof NOISE_REASON_LABELS) =>
              session?.filteredNoiseBreakdown?.[reason] ??
              records.filter((record) => record.reason === reason).length;
            return (
              <>
                <div className="guide-noise-breakdown" aria-label="精简原因统计">
                  {reasons.map((reason) => (
                    <span key={reason} className={`guide-noise-count is-${reason}`}>
                      <span>{NOISE_REASON_LABELS[reason]}</span>
                      <strong>{countFor(reason)}</strong>
                    </span>
                  ))}
                </div>
                {records.length > 0 ? (
                  <div className="guide-noise-list">
                    {records.map((record) => (
                      <article key={`${record.originalIndex}:${record.timestamp ?? ""}`} className="guide-noise-item">
                        <div className="guide-noise-item-head">
                          <code className="guide-noise-step">#{record.originalIndex + 1}</code>
                          <span className={`guide-noise-reason is-${record.reason}`}>
                            {NOISE_REASON_LABELS[record.reason]}
                          </span>
                          {record.toolName && <code className="guide-noise-tool">{record.toolName}</code>}
                        </div>
                        <div className="guide-noise-summary">{record.toolSummary}</div>
                        {record.primaryFile && (
                          <button
                            type="button"
                            className="guide-noise-file"
                            onClick={() => onInspectFile(record.primaryFile!)}
                            title={`查看 ${record.primaryFile}`}
                          >
                            {record.primaryFile}
                          </button>
                        )}
                        <p className="guide-noise-detail">{record.detail}</p>
                      </article>
                    ))}
                  </div>
                ) : (
                  <p className="guide-noise-empty">
                    此历史会话仅保留了精简数量与分类统计；逐步明细在旧版精简时未保存。
                  </p>
                )}
              </>
            );
          })()}
        </>
      )}

      {popover === "context" && (
        <>
          <div className="guide-popover-head">
            <span>线索与影响</span>
            <div className="guide-popover-actions">
              {(blastCount > 0 || pinBlast) && (
                <button
                  type="button"
                  className={`guide-chip-btn ${pinBlast ? "active" : ""}`}
                  onClick={onTogglePin}
                  aria-pressed={pinBlast}
                  title="关闭浮层后保留探索图中的影响范围"
                >
                  <Flame size={11} />
                  {pinBlast ? "取消固定" : "固定到图上"}
                </button>
              )}
              <button
                type="button"
                className="btn-icon"
                onClick={onClose}
                aria-label="关闭"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {hitCount > 0 && (
            <div className="info-card">
              <div className="info-card-title">
                <span>全部搜索命中 ({hitCount})</span>
                <span className="guide-card-meta input-mono">
                  {activeStep.toolName || activeStep.actionKind}
                </span>
              </div>
              <div className="chip-list">
                {activeStep.searchHits!.map((hit, i) => (
                  <button
                    key={`${i}:${hit.file}:${hit.line ?? ""}`}
                    type="button"
                    className="file-chip file-chip-teal"
                    onClick={() => {
                      onInspectFile(hit.file, hit.line);
                      onClose();
                    }}
                    title={hit.preview || hit.file}
                  >
                    <Search size={10} className="guide-inline-icon" />
                    {hit.file}
                    {hit.line ? `:${hit.line}` : ""}
                  </button>
                ))}
              </div>
            </div>
          )}

          {(activeStep.narrator.architectureNote || blastCount > 0) && (
            <div className="info-card">
              <div className="info-card-title">
                <span>架构位置 & 下游影响面 (Blast Radius)</span>
                <Flame size={12} className="guide-inline-icon is-amber" />
              </div>
              {activeStep.narrator.architectureNote && (
                <div className="guide-card-copy">{activeStep.narrator.architectureNote}</div>
              )}
              {blastCount > 0 && (
                <div className="chip-list">
                  {activeStep.blastRadiusFiles.map((f) => (
                    <button
                      key={f}
                      type="button"
                      className="file-chip file-chip-amber"
                      onClick={() => {
                        onInspectFile(f);
                        onClose();
                      }}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeStep.narrator.discardedHypothesis && (
            <div className="info-card">
              <div className="info-card-title">
                <span>排除的思路</span>
              </div>
              <div className="guide-card-copy is-amber">
                {activeStep.narrator.discardedHypothesis}
              </div>
            </div>
          )}

          {activeStep.narrator.socraticQuestion && (
            <details className="fold-card">
              <summary>
                <HelpCircle size={12} className="guide-inline-icon is-violet" />
                小自测：{activeStep.narrator.socraticQuestion}
              </summary>
              <div className="guide-socratic-hint">
                {activeStep.narrator.socraticHint ||
                  "先结合右侧探索图连线猜一步，再点击「下一步」对照模型真实路线。"}
              </div>
            </details>
          )}

          {!hasContextCard && (
            <div className="info-card">
              <div className="info-card-title">
                <span>步骤补充线索</span>
                <span className="guide-card-meta input-mono">
                  {activeStep.toolName || activeStep.actionKind}
                </span>
              </div>
              <div className="guide-card-copy">
                {activeStep.narrator.whatFound || evidence.resultText}
              </div>
            </div>
          )}
        </>
      )}

      {popover === "cot" && (
        <>
          <div className="guide-popover-head">
            <div className="guide-popover-actions">
              <Sparkles size={13} className="guide-inline-icon is-accent" />
              <span>
                {activeStep.narrator.source === "llm"
                  ? `插件精讲 · ${activeStep.narrator.model || "LLM"}`
                  : activeStep.narrator.status === "pending"
                    ? "插件精讲生成中…"
                    : "即时规则解说"}
              </span>
            </div>
            <div className="guide-popover-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={renarrating}
                onClick={onRenarrate}
              >
                {renarrating ? "精讲中…" : "重新精讲"}
              </button>
              {(activeStep.rawReasoning || activeStep.toolOutputPreview) && (
                <button type="button" className="btn btn-sm" onClick={onCopyCot}>
                  {copiedCot ? <Check size={12} /> : <Copy size={12} />}
                  {copiedCot ? "已复制" : "复制"}
                </button>
              )}
              <button
                type="button"
                className="btn-icon"
                onClick={onClose}
                aria-label="关闭"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {activeStep.rawReasoning ? (
            <pre className="cot-body">{activeStep.rawReasoning}</pre>
          ) : (
            <div className="guide-card-copy is-muted">
              该步骤未附带额外原始思维链文本（纯工具或摘要节点）。
            </div>
          )}

          {activeStep.toolOutputPreview && (
            <details className="fold-card">
              <summary>查看工具原始返回片段</summary>
              <pre className="cot-body">{activeStep.toolOutputPreview}</pre>
            </details>
          )}
        </>
      )}
    </div>
  );
}
