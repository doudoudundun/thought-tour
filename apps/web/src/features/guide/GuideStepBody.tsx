import { useState, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, FileDiff } from "lucide-react";
import type { StepActionKind, TourSession, TourStep } from "@thought-tour/shared";
import { ChatMarkdownBody } from "../../components/ChatMarkdownBody.js";
import { VerificationBadge, VerificationLocations } from "../../components/CommandVerification.js";
import { SubagentRunCard } from "../../components/SubagentRunCard.js";
import { DiffCounts } from "../../components/UnifiedDiff.js";
import type {
  FileReadSegmentGroup,
  ReadingOrderStepNote
} from "../../lib/readingOrder.js";
import type {
  CodeHoverTarget,
  ImportantFileInfo,
  NextStepLinkInfo,
  PriorStepAnchor,
  ScannableTextBlocks,
  StepActionPresentation,
  StepContractBridge,
  StepEvidenceResult
} from "../../lib/stepPresentation.js";
import { getStepSubagentRuns } from "./guideStageModel.js";

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export interface GuideStepBodyProps {
  activeStep: TourStep;
  session: TourSession | null;
  stepDirection: "forward" | "backward";
  isVsCodeEmbed: boolean;
  action: StepActionPresentation;
  renderActionIcon: (kind: StepActionKind) => ReactNode;
  priorAnchor: PriorStepAnchor | null;
  nextStepLink?: NextStepLinkInfo | null;
  fileSegmentGroup?: FileReadSegmentGroup | null;
  readingOrderNote?: ReadingOrderStepNote | null;
  discardedText?: string;
  whyText: string;
  isContinuationWhy: boolean;
  whyExpanded: boolean;
  onToggleWhyExpanded: () => void;
  evidence: StepEvidenceResult;
  resultBlocks: ScannableTextBlocks;
  rawOpen: boolean;
  onToggleRaw: () => void;
  onOpenRaw: () => void;
  showEvidenceChips: boolean;
  isBucketedGlob: boolean;
  strongHighlightFiles: ImportantFileInfo[];
  importantMap: ReadonlyMap<string, ImportantFileInfo>;
  hitCount: number;
  handoffText?: string;
  handoffBlocks: ScannableTextBlocks;
  contractBridge: StepContractBridge | null;
  pitfalls: string[];
  renderRichText: (text: string, keyPrefix: string) => ReactNode;
  isHoveredTarget: (target?: CodeHoverTarget) => boolean;
  scheduleHover: (target: CodeHoverTarget) => void;
  clearHover: () => void;
  onSelect: (index: number) => void;
  onPauseAutoPlay: () => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onOpenNativeDiff?: (stepIndex?: number, relPath?: string) => void;
  onPinTarget?: (target: CodeHoverTarget) => void;
  onUnpinNote?: (noteId: string) => void;
  onOpenContextPopover: () => void;
}

/**
 * Renders the scannable step dissection sections (`做了`, `为何`, `得到`, `承接`, `笔记`, `易踩坑`).
 */
export function GuideStepBody({
  activeStep,
  session,
  stepDirection,
  isVsCodeEmbed,
  action,
  renderActionIcon,
  priorAnchor,
  nextStepLink = null,
  fileSegmentGroup = null,
  readingOrderNote = null,
  discardedText,
  whyText,
  isContinuationWhy,
  whyExpanded,
  onToggleWhyExpanded,
  evidence,
  resultBlocks,
  rawOpen,
  onToggleRaw,
  onOpenRaw,
  showEvidenceChips,
  isBucketedGlob,
  strongHighlightFiles,
  importantMap,
  hitCount,
  handoffText,
  handoffBlocks,
  contractBridge,
  pitfalls,
  renderRichText,
  isHoveredTarget,
  scheduleHover,
  clearHover,
  onSelect,
  onPauseAutoPlay,
  onInspectFile,
  onOpenNativeDiff,
  onPinTarget,
  onUnpinNote,
  onOpenContextPopover
}: GuideStepBodyProps) {
  const [summaryOpen, setSummaryOpen] = useState(true);
  const codeExplanation = (activeStep.narrator.codeExplanation ?? [])
    .map((item) => item.trim())
    .filter(Boolean);
  const isEditStep = activeStep.actionKind === "edit" || activeStep.actionKind === "write";
  const hasStepDiff = Boolean(isEditStep || action.diffStats);
  const explanationLabel = isEditStep ? "改动释义" : action.diffStats ? "Diff 释义" : "代码释义";
  const scopeMetric = action.scopeMetric ?? action.statLabel;
  const verification = action.verification?.status === "neutral" ? undefined : action.verification;
  const summaryText = activeStep.actionKind === "summary" ? activeStep.assistantText?.trim() : undefined;
  const subagentRuns = getStepSubagentRuns(activeStep, session?.subagentRuns);

  return (
    <div className="guide-card-scroll">
      {priorAnchor?.isCrossTurn && (
        <div className="guide-turn-divider" role="note" aria-label="新对话轮次分割提示">
          <div className="guide-turn-divider-head">
            <span className="guide-turn-divider-pill">
              新轮次 · 第 {priorAnchor.currentTurnIndex ?? (activeStep.turnIndex ?? 2)} 轮对话
            </span>
            <button
              type="button"
              className="guide-turn-divider-prev"
              onClick={() => {
                onPauseAutoPlay();
                onSelect(priorAnchor.stepIndex);
              }}
              title={`回看上一轮（第 ${priorAnchor.priorTurnIndex ?? 1} 轮）的最后一步 #${priorAnchor.stepIndex + 1}`}
            >
              上轮止于 #{priorAnchor.stepIndex + 1}
            </button>
          </div>
          {priorAnchor.currentTurnPrompt && (
            <p className="guide-turn-divider-prompt" title={priorAnchor.currentTurnPrompt}>
              本轮提问：{priorAnchor.currentTurnPrompt}
            </p>
          )}
        </div>
      )}

      <section
        className={`guide-action-card is-accent-${action.accent}`}
        aria-label="本步执行动作"
      >
        <div className="guide-action-head">
          <div className="guide-action-kicker">
            <span className="guide-action-tag">做了</span>
            <span className="guide-action-verb">
              {renderActionIcon(activeStep.actionKind)}
              <span>{action.verb}</span>
            </span>
            <code className="guide-tool-name">{action.toolLabel}</code>
          </div>
          {verification ? (
            <VerificationBadge verification={verification} />
          ) : scopeMetric && (
            <span className="guide-action-stat input-mono">{scopeMetric}</span>
          )}
        </div>

        <div className="guide-action-body">
          {action.targetFile ? (
            <div className="guide-action-target-row">
              <button
                type="button"
                className="guide-action-target is-link"
                onClick={() => onInspectFile(action.targetFile!, action.targetLine)}
                title={`在左侧查看 ${action.targetFile}${
                  action.targetLine ? `:${action.targetLine}` : ""
                }`}
              >
                {isVsCodeEmbed ? fileBasename(action.targetFile) : action.targetLabel}
              </button>
              {action.rangeLabel && (
                <span className="guide-action-range input-mono">{action.rangeLabel}</span>
              )}
              {fileSegmentGroup &&
                fileSegmentGroup.segments.length === 1 &&
                fileSegmentGroup.partiallyRead &&
                fileSegmentGroup.totalLines && (
                  <span
                    className="guide-action-coverage input-mono"
                    title={`全文件共 ${fileSegmentGroup.totalLines} 行，本会话仅精读此片段（约 ${fileSegmentGroup.coveredLines} 行），其余部分未展开`}
                  >
                    共 {fileSegmentGroup.totalLines} 行 · 局部精读
                  </span>
                )}
              {!isVsCodeEmbed && action.symbolLabel && (
                <span className="guide-action-symbol input-mono" title={action.symbolLabel}>
                  {action.symbolLabel}
                </span>
              )}
              {isVsCodeEmbed && onOpenNativeDiff && hasStepDiff && (
                <button
                  type="button"
                  className="guide-native-diff-btn"
                  onClick={() =>
                    onOpenNativeDiff(
                      activeStep.index,
                      activeStep.primaryFile ?? activeStep.editDiff?.files[0]?.filePath
                    )
                  }
                  title="在左侧 VS Code 编辑器打开本步原生左右 Diff 对比视图"
                >
                  <FileDiff size={12} />
                  <span>原生 Diff</span>
                </button>
              )}
            </div>
          ) : action.queryText ? (
            <div className="guide-action-query-wrap">
              <span className="guide-action-query" title={action.queryText}>
                {action.queryText}
              </span>
              {(action.scopeLabel || (action.focusFiles && action.focusFiles.length > 0)) && (
                <div className="guide-action-submeta">
                  {action.scopeLabel && (
                    <span className="guide-action-subtag input-mono">
                      范围 {action.scopeLabel}
                    </span>
                  )}
                  {action.focusFiles && action.focusFiles.length > 0 && (
                    <span className="guide-action-focus-group">
                      <span className="guide-action-focus-label">聚焦</span>
                      {action.focusFiles.map((file) => (
                        <button
                          key={file}
                          type="button"
                          className="guide-action-focus-chip input-mono"
                          onClick={() => onInspectFile(file)}
                          title={`点击查看聚焦文件 ${file}`}
                        >
                          {fileBasename(file)}
                        </button>
                      ))}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : action.commandText ? (
            <div className="guide-action-target-row">
              <code className="guide-action-command" title={action.commandText}>
                $ {action.commandText}
              </code>
              {isVsCodeEmbed && onOpenNativeDiff && hasStepDiff && (
                <button
                  type="button"
                  className="guide-native-diff-btn"
                  onClick={() => onOpenNativeDiff(activeStep.index)}
                  title="在左侧 VS Code 编辑器打开本步原生左右 Diff 对比视图"
                >
                  <FileDiff size={12} />
                  <span>原生 Diff</span>
                </button>
              )}
            </div>
          ) : action.targetLabel ? (
            <div className="guide-action-target-row">
              <span className="guide-action-target" title={action.targetLabel}>
                {action.targetLabel}
              </span>
              {action.rangeLabel && (
                <span className="guide-action-range input-mono">{action.rangeLabel}</span>
              )}
              {!isVsCodeEmbed && action.symbolLabel && (
                <span className="guide-action-symbol input-mono" title={action.symbolLabel}>
                  {action.symbolLabel}
                </span>
              )}
              {isVsCodeEmbed && onOpenNativeDiff && hasStepDiff && (
                <button
                  type="button"
                  className="guide-native-diff-btn"
                  onClick={() =>
                    onOpenNativeDiff(
                      activeStep.index,
                      activeStep.primaryFile ?? activeStep.editDiff?.files[0]?.filePath
                    )
                  }
                  title="在左侧 VS Code 编辑器打开本步原生左右 Diff 对比视图"
                >
                  <FileDiff size={12} />
                  <span>原生 Diff</span>
                </button>
              )}
            </div>
          ) : null}
          {fileSegmentGroup && fileSegmentGroup.segments.length >= 2 && (
            <div className="guide-file-segments" role="group" aria-label="同文件分段精读导航">
              <span className="guide-file-segments-label">
                同文件分段 {fileSegmentGroup.currentSegmentIdx + 1}/{fileSegmentGroup.segments.length}
              </span>
              <div className="guide-file-segments-chips">
                {fileSegmentGroup.segments.map((seg, segIdx) => {
                  const isCurrentSeg = seg.stepIndex === activeStep.index;
                  return (
                    <button
                      key={`${seg.stepIndex}:${seg.rangeLabel}`}
                      type="button"
                      className={`guide-file-seg-chip input-mono${isCurrentSeg ? " is-active" : ""}`}
                      aria-current={isCurrentSeg ? "step" : undefined}
                      onClick={() => {
                        if (isCurrentSeg) return;
                        onPauseAutoPlay();
                        onSelect(seg.stepIndex);
                      }}
                      title={
                        isCurrentSeg
                          ? `当前片段（第 ${segIdx + 1}/${fileSegmentGroup.segments.length} 段 · #${seg.stepIndex + 1} ${seg.rangeLabel}）`
                          : `跳转到同文件第 ${segIdx + 1}/${fileSegmentGroup.segments.length} 段（#${seg.stepIndex + 1} · ${seg.rangeLabel}）`
                      }
                    >
                      <span>#{seg.stepIndex + 1}</span>
                      <span>{seg.rangeLabel}</span>
                    </button>
                  );
                })}
              </div>
              {fileSegmentGroup.totalLines && (
                <span
                  className="guide-file-segments-coverage input-mono"
                  title={
                    fileSegmentGroup.partiallyRead
                      ? `本会话对该文件共精读 ${fileSegmentGroup.segments.length} 个片段，合并覆盖约 ${fileSegmentGroup.coveredLines}/${fileSegmentGroup.totalLines} 行，其余行未展开`
                      : `本会话合并覆盖该文件 ${fileSegmentGroup.coveredLines}/${fileSegmentGroup.totalLines} 行`
                  }
                >
                  {fileSegmentGroup.partiallyRead
                    ? `共 ${fileSegmentGroup.totalLines} 行 · 已精读 ~${fileSegmentGroup.coveredLines} 行`
                    : `共 ${fileSegmentGroup.totalLines} 行`}
                </span>
              )}
            </div>
          )}
          {verification && <VerificationLocations verification={verification} onInspectFile={onInspectFile} />}
        </div>
      </section>

      <div className="guide-why-row">
        <span className="guide-row-tag is-why">为何</span>
        <div className="guide-why-content">
          {priorAnchor && (
            <button
              type="button"
              className={`guide-prev-ref${priorAnchor.isCrossTurn ? " is-cross-turn" : ""}`}
              onClick={() => {
                onPauseAutoPlay();
                onSelect(priorAnchor.stepIndex);
              }}
              title={
                priorAnchor.isCrossTurn
                  ? `跨轮对照上一轮第 #${priorAnchor.stepIndex + 1} 步：${priorAnchor.whatFound}`
                  : `对照第 #${priorAnchor.stepIndex + 1} 步结果：${priorAnchor.whatFound}`
              }
            >
              {priorAnchor.isCrossTurn
                ? `上轮 #${priorAnchor.stepIndex + 1}`
                : `← 接 #${priorAnchor.stepIndex + 1}`}
            </button>
          )}
          {priorAnchor?.isParallelWithPrior && (
            <span
              className="guide-parallel-pill"
              title={`本步与第 #${priorAnchor.stepIndex + 1} 步由模型在同一轮推理中并行发起`}
            >
              同轮并行
            </span>
          )}
          {!priorAnchor?.isParallelWithPrior && readingOrderNote?.kind === "deferred-parallel" && (
            <span className="guide-parallel-pill" title={readingOrderNote.tooltip}>
              {readingOrderNote.label}
            </span>
          )}
          <p
            key={`${activeStep.id}-why`}
            className={`guide-why guide-step-enter is-${stepDirection}${
              isContinuationWhy && !whyExpanded ? " is-compact" : ""
            }`}
          >
            {renderRichText(whyText || "基于当前探索线索推进这一步。", "why")}
          </p>
          {isContinuationWhy && (
            <button
              type="button"
              className="guide-inline-toggle"
              onClick={onToggleWhyExpanded}
            >
              {whyExpanded ? "收起" : "展开"}
            </button>
          )}
        </div>
      </div>

      <div className="guide-result-box">
        <div className="guide-result-head">
          <span className="guide-row-tag is-result">得到</span>
          <div
            key={`${activeStep.id}-result`}
            className={`guide-result-main guide-step-enter is-${stepDirection}`}
            aria-live="polite"
          >
            {resultBlocks.lead && (
              <div className="guide-point-lead">
                {renderRichText(resultBlocks.lead, "res-lead")}
              </div>
            )}
            {resultBlocks.points.length > 1 || resultBlocks.lead ? (
              <ul className="guide-point-list">
                {resultBlocks.points.map((pt, idx) => (
                  <li key={idx}>{renderRichText(pt, `res-pt-${idx}`)}</li>
                ))}
              </ul>
            ) : (
              <p className="guide-result-text">
                {renderRichText(resultBlocks.points[0] ?? evidence.resultText, "res-0")}
              </p>
            )}
          </div>
          {evidence.rawOutput && (
            <button
              type="button"
              className={`guide-raw-toggle${rawOpen ? " active" : ""}`}
              onClick={onToggleRaw}
              aria-expanded={rawOpen}
              title={rawOpen ? "收起工具原始返回" : "在当前步骤就地展开工具原始输出"}
            >
              {rawOpen ? "收起原文" : `原文 (${evidence.rawLineCount}行)`}
            </button>
          )}
        </div>

        {showEvidenceChips && (
          <div className="guide-evidence-chips">
            {isBucketedGlob &&
              strongHighlightFiles.map((item) => {
                const badgeTone =
                  item.tier === "next"
                    ? "next"
                    : item.stepIndex !== undefined
                      ? "upcoming"
                      : "key";
                return (
                  <button
                    key={`hl:${item.file}`}
                    type="button"
                    className={`guide-evidence-chip is-tier-${badgeTone}`}
                    onClick={() => onInspectFile(item.file)}
                    title={`重点文件 · ${item.file}（点击查看）`}
                  >
                    <span className="guide-evidence-label">{fileBasename(item.file)}</span>
                    <span className={`guide-evidence-tier is-${badgeTone}`}>{item.badge}</span>
                  </button>
                );
              })}

            {evidence.chips.map((chip, idx) => {
              const imp = !chip.excluded && chip.file ? importantMap.get(chip.file) : undefined;
              const isImmediateNext = !isBucketedGlob && imp?.tier === "next";
              const isUpcomingBadge =
                !isBucketedGlob &&
                imp &&
                imp.tier !== "next" &&
                imp.tier !== "entry" &&
                imp.stepIndex !== undefined;
              const tierClass = chip.excluded
                ? " is-excluded"
                : isImmediateNext
                  ? " is-tier-next"
                  : !isBucketedGlob && imp && imp.tier === "key" && imp.stepIndex === undefined
                    ? " is-tier-key"
                    : "";
              return chip.file ? (
                <button
                  key={`${idx}:${chip.file}:${chip.line ?? ""}`}
                  type="button"
                  className={`guide-evidence-chip is-${chip.tone}${tierClass}`}
                  onClick={() => onInspectFile(chip.file!, chip.line)}
                  title={chip.tooltip || chip.file}
                >
                  <span className="guide-evidence-label">{chip.label}</span>
                  {chip.meta && <span className="guide-evidence-meta">{chip.meta}</span>}
                  {chip.excluded ? (
                    <span className="guide-evidence-tier is-excluded">已排除</span>
                  ) : isImmediateNext && imp ? (
                    <span className="guide-evidence-tier is-next">{imp.badge}</span>
                  ) : isUpcomingBadge && imp ? (
                    <span className="guide-evidence-tier is-upcoming">{imp.badge}</span>
                  ) : null}
                </button>
              ) : (
                <span
                  key={`${idx}:${chip.label}`}
                  className={`guide-evidence-chip is-${chip.tone} is-static`}
                  title={chip.tooltip}
                >
                  <span className="guide-evidence-label">{chip.label}</span>
                  {chip.meta && <span className="guide-evidence-meta">{chip.meta}</span>}
                </span>
              );
            })}
            {evidence.overflowCount > 0 && (
              <button
                type="button"
                className="guide-evidence-chip is-more"
                onClick={() => {
                  if (hitCount > 0) {
                    onOpenContextPopover();
                  } else if (evidence.rawOutput) {
                    onOpenRaw();
                  }
                }}
                title={hitCount > 0 ? "在「线索与影响」查看全部命中" : "查看工具原始返回列表"}
              >
                +{evidence.overflowCount} 更多
              </button>
            )}
          </div>
        )}

        {rawOpen && evidence.rawOutput && (
          <pre className="guide-raw-preview">{evidence.rawOutput}</pre>
        )}
      </div>

      {session && subagentRuns.length > 0 && (
        <div className="subagent-card-list">
          {subagentRuns.map((run) => (
            <SubagentRunCard key={`${session.id}:${run.id}`} sessionId={session.id} run={run} onInspectFile={onInspectFile} />
          ))}
        </div>
      )}

      {codeExplanation.length > 0 && (
        <section className="guide-code-explain-box" aria-label={explanationLabel}>
          <div className="guide-code-explain-head">
            <span className="guide-row-tag is-explain">{explanationLabel}</span>
            {hasStepDiff && action.diffStats && <DiffCounts {...action.diffStats} />}
            <span className="guide-code-explain-hint">
              {hasStepDiff
                ? `逐处白话解读增删代码（点击行号${action.diffStats ? "直跳红绿 Diff" : "跳转高亮"}）`
                : "逐段白话解读本步读到的代码（点击词条跳转高亮）"}
            </span>
          </div>
          <ul className="guide-code-explain-list">
            {codeExplanation.map((item, idx) => (
              <li key={idx}>{renderRichText(item, `explain-${idx}`)}</li>
            ))}
          </ul>
        </section>
      )}

      {summaryText && (
        <details
          className="guide-summary-box"
          open={summaryOpen}
          onToggle={(event) => setSummaryOpen(event.currentTarget.open)}
        >
          <summary>架构与探索总结</summary>
          <div className="guide-summary-content">
            <ChatMarkdownBody
              content={summaryText}
              knownFiles={new Set(importantMap.keys())}
              stepCount={activeStep.index + 1}
              onInspectFile={onInspectFile}
              onSelectStep={onSelect}
            />
          </div>
        </details>
      )}

      {discardedText && (
        <div className="guide-discarded-row" aria-label="排噪与排除项">
          <span className="guide-row-tag is-discarded">排除</span>
          <p className="guide-discarded-text">
            {renderRichText(discardedText, "disc")}
          </p>
        </div>
      )}

      {(handoffText || contractBridge) && (
        <div className="guide-handoff-box" aria-label="指引下一步">
          <div className="guide-handoff-head">
            <span className="guide-row-tag is-handoff">承接</span>
            {(nextStepLink || contractBridge) && (
              <button
                type="button"
                className={`guide-next-ref${nextStepLink?.isNewTurnStart ? " is-new-turn" : ""}`}
                onClick={() => {
                  onPauseAutoPlay();
                  onSelect(nextStepLink?.stepIndex ?? contractBridge!.nextStepIndex);
                }}
                title={
                  nextStepLink?.isNewTurnStart
                    ? `进入第 ${nextStepLink.nextTurnIndex ?? 2} 轮新对话（#${nextStepLink.stepIndex + 1}）${nextStepLink.nextTurnPrompt ? `：${nextStepLink.nextTurnPrompt}` : ""}`
                    : `跳转到第 #${
                        (nextStepLink?.stepIndex ?? contractBridge!.nextStepIndex) + 1
                      } 步${nextStepLink?.targetLabel ? `（${nextStepLink.toolLabel} ${nextStepLink.targetLabel}）` : "对照使用位置"}`
                }
              >
                <ArrowRight size={11} />
                <span>
                  {nextStepLink?.isNewTurnStart
                    ? `第 ${nextStepLink.nextTurnIndex ?? 2} 轮 #${nextStepLink.stepIndex + 1}`
                    : `#${(nextStepLink?.stepIndex ?? contractBridge!.nextStepIndex) + 1}`}
                </span>
                {nextStepLink && !nextStepLink.isNewTurnStart && (
                  <span className="guide-next-ref-target">
                    {nextStepLink.targetLabel
                      ? `${nextStepLink.toolLabel} ${nextStepLink.targetLabel}`
                      : nextStepLink.toolLabel}
                  </span>
                )}
              </button>
            )}
            {nextStepLink?.isSameFileContinuation && (
              <span
                className="guide-continuation-pill"
                title={`下一步 #${nextStepLink.stepIndex + 1} 将继续精读同一文件的下一段代码`}
              >
                同文件续读
              </span>
            )}
            {nextStepLink?.isParallelWithCurrent && (
              <span
                className="guide-parallel-pill"
                title={`本步与第 #${nextStepLink.stepIndex + 1} 步由模型在同一轮推理中并行发起，用于互相印证`}
              >
                同轮并行
              </span>
            )}
            {handoffBlocks.lead && (
              <span className="guide-point-lead is-handoff">
                {renderRichText(handoffBlocks.lead, "ho-lead")}
              </span>
            )}
            {handoffText && !handoffBlocks.lead && handoffBlocks.points.length <= 1 && (
              <p className="guide-handoff-text">
                {renderRichText(handoffBlocks.points[0] ?? handoffText, "ho-0")}
              </p>
            )}
          </div>

          {(handoffBlocks.points.length > 1 ||
            (handoffBlocks.lead && handoffBlocks.points.length > 0)) && (
            <ul className="guide-point-list is-handoff">
              {handoffBlocks.points.map((pt, idx) => (
                <li key={idx}>{renderRichText(pt, `ho-pt-${idx}`)}</li>
              ))}
            </ul>
          )}

          {contractBridge && contractBridge.usedInNext.length > 0 && activeStep.primaryFile && (
            <div className="guide-symbol-group">
              <span className="guide-symbol-label">下一步用到</span>
              <div className="guide-symbol-chips">
                {contractBridge.usedInNext.map((sym) => {
                  const symTarget: CodeHoverTarget = {
                    file: activeStep.primaryFile!,
                    line: sym.startLine,
                    endLine: sym.endLine,
                    term: sym.name,
                    kind: "symbol"
                  };
                  return (
                    <button
                      key={`used:${sym.name}:${sym.startLine}`}
                      type="button"
                      className={`guide-symbol-chip is-used${
                        isHoveredTarget(symTarget) ? " is-hovered" : ""
                      }`}
                      onClick={() => {
                        clearHover();
                        if (onPinTarget) onPinTarget(symTarget);
                        else onInspectFile(activeStep.primaryFile!, sym.startLine);
                      }}
                      title={`本段确认的 ${sym.kind} ${sym.name}（L${sym.startLine}–${sym.endLine}），点击在左侧跳转并高亮`}
                    >
                      <span>{sym.name}</span>
                      <span className="guide-symbol-ln">L{sym.startLine}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {contractBridge &&
            contractBridge.neededOutsideRange.length > 0 &&
            activeStep.primaryFile && (
              <div className="guide-symbol-group">
                <span className="guide-symbol-label is-outside">同文件未读·下步引入</span>
                <div className="guide-symbol-chips">
                  {contractBridge.neededOutsideRange.map((sym) => {
                    const symTarget: CodeHoverTarget = {
                      file: activeStep.primaryFile!,
                      line: sym.startLine,
                      endLine: sym.endLine,
                      term: sym.name,
                      kind: "symbol"
                    };
                    return (
                      <button
                        key={`outside:${sym.name}:${sym.startLine}`}
                        type="button"
                        className={`guide-symbol-chip is-outside${
                          isHoveredTarget(symTarget) ? " is-hovered" : ""
                        }`}
                        onClick={() => {
                          clearHover();
                          if (onPinTarget) onPinTarget(symTarget);
                          else onInspectFile(activeStep.primaryFile!, sym.startLine);
                        }}
                        title={`同文件当前片段外 ${sym.kind} ${sym.name}（L${sym.startLine}–${sym.endLine}），点击在左侧跳转并高亮`}
                      >
                        <span>{sym.name}</span>
                        <span className="guide-symbol-ln">L{sym.startLine}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
        </div>
      )}

      {Boolean(activeStep.pinnedNotes?.length) && (
        <section className="guide-notes-box" aria-label="钉选笔记">
          <div className="guide-notes-head">
            <span className="guide-row-tag is-notes">笔记</span>
            <span className="guide-notes-count">{activeStep.pinnedNotes!.length} 条钉选</span>
          </div>
          <div className="guide-note-list">
            {activeStep.pinnedNotes!.map((note) => (
              <article key={note.id} className="guide-note-item">
                <div className="guide-note-item-head">
                  {note.question ? (
                    <div className="guide-note-question" title={note.question}>
                      {note.question}
                    </div>
                  ) : (
                    <span />
                  )}
                  {onUnpinNote && (
                    <button
                      type="button"
                      className="guide-note-unpin"
                      onClick={() => onUnpinNote(note.id)}
                      title="从当前步骤取消钉选"
                      aria-label="取消钉选这条笔记"
                    >
                      ×
                    </button>
                  )}
                </div>
                <ChatMarkdownBody
                  content={note.content}
                  knownFiles={new Set(importantMap.keys())}
                  stepCount={activeStep.index + 1}
                  onInspectFile={onInspectFile}
                  onSelectStep={onSelect}
                />
              </article>
            ))}
          </div>
        </section>
      )}

      {pitfalls.length > 0 && (
        <div className="guide-pitfalls-box" aria-label="易踩坑与注意事项">
          <div className="guide-pitfalls-head">
            <span className="guide-row-tag is-pitfall">
              <AlertTriangle size={12} />
              <span>易踩坑</span>
            </span>
          </div>
          <ul className="guide-pitfall-list">
            {pitfalls.map((item, idx) => (
              <li key={idx}>{renderRichText(item, `pit-${idx}`)}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="guide-scroll-fade" aria-hidden="true" />
    </div>
  );
}
