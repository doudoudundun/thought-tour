import { useState, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, ShieldCheck, ShieldAlert } from "lucide-react";
import type { StepActionKind, TourStep } from "@thought-tour/shared";
import type {
  CodeHoverTarget,
  ImportantFileInfo,
  PriorStepAnchor,
  ScannableTextBlocks,
  StepActionSummary,
  StepContractBridge,
  StepEvidenceResult
} from "../../lib/stepPresentation.js";

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export interface GuideStepBodyProps {
  activeStep: TourStep;
  stepDirection: "forward" | "backward";
  isVsCodeEmbed: boolean;
  action: StepActionSummary;
  renderActionIcon: (kind: StepActionKind) => ReactNode;
  priorAnchor: PriorStepAnchor | null;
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
  onPinTarget?: (target: CodeHoverTarget) => void;
  onOpenContextPopover: () => void;
}

/**
 * Renders the scannable step dissection sections (`做了`, `为何`, `得到`, `承接`, `易踩坑`).
 */
export function GuideStepBody({
  activeStep,
  stepDirection,
  isVsCodeEmbed,
  action,
  renderActionIcon,
  priorAnchor,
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
  onPinTarget,
  onOpenContextPopover
}: GuideStepBodyProps) {
  const [groundingOpen, setGroundingOpen] = useState(false);
  const grounding = activeStep.narrator.grounding;

  return (
    <div className="guide-card-scroll">
      <div className="guide-action-bar">
        <span className="guide-row-tag is-action">做了</span>
        <span className="guide-action-main">
          {renderActionIcon(activeStep.actionKind)}
          <code className="guide-tool-name">{action.toolLabel}</code>
          {action.targetLabel &&
            (action.targetFile ? (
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
            ) : (
              <span className="guide-action-target" title={action.targetLabel}>
                {action.targetLabel}
              </span>
            ))}
          {action.rangeLabel && (
            <span className="guide-action-badge input-mono">{action.rangeLabel}</span>
          )}
          {!isVsCodeEmbed && action.symbolLabel && (
            <span className="guide-action-badge is-symbol input-mono" title={action.symbolLabel}>
              {action.symbolLabel}
            </span>
          )}
        </span>
        {grounding && (
          grounding.status === "flagged" ? (
            <button
              type="button"
              className="guide-grounding-pill is-flagged"
              onClick={() => setGroundingOpen((v) => !v)}
              aria-expanded={groundingOpen}
              title={`引用核验分数 ${Math.round(grounding.score * 100)}%，点击查看待核验详情`}
            >
              <ShieldAlert size={11} />
              <span>待核验 {grounding.issues.length}</span>
            </button>
          ) : (
            <span
              className={`guide-grounding-pill is-${grounding.status}`}
              title={
                grounding.status === "repaired"
                  ? `检测到幻觉引用后已自动修复 (核验率 ${Math.round(grounding.score * 100)}%)`
                  : `文件路径与 AST 符号引用核验通过 (${grounding.verifiedClaims}/${grounding.checkedClaims})`
              }
            >
              <ShieldCheck size={11} />
              <span>{grounding.status === "repaired" ? "自动修复" : "引用已核验"}</span>
            </span>
          )
        )}
        {!grounding && activeStep.narrator.source === "heuristic" && (
          <span
            className="guide-grounding-pill is-heuristic"
            title="当前展示即时规则摘要，后台解说模型精讲完成后将自动更新，也可点击下方「AI 精讲」立即刷新"
          >
            <span>快速摘要</span>
          </span>
        )}
        {!grounding && activeStep.narrator.source === "llm" && (
          <span
            className="guide-grounding-pill is-verified"
            title={
              activeStep.narrator.model
                ? `由解说模型 ${activeStep.narrator.model} 精讲生成`
                : "由解说模型精讲生成"
            }
          >
            <span>AI 精讲</span>
          </span>
        )}
        {action.statLabel && <span className="guide-action-stat input-mono">{action.statLabel}</span>}
      </div>
      {grounding?.status === "flagged" && groundingOpen && (
        <div className="guide-grounding-popover" role="region" aria-label="未核验引用详情">
          {grounding.issues.slice(0, 5).map((issue, idx) => (
            <div key={idx} className="guide-grounding-issue">
              <code>{issue.token}</code>
              <span>{issue.detail}</span>
            </div>
          ))}
        </div>
      )}

      <div className="guide-why-row">
        <span className="guide-row-tag is-why">为何</span>
        <div className="guide-why-content">
          {priorAnchor && (
            <button
              type="button"
              className="guide-prev-ref"
              onClick={() => {
                onPauseAutoPlay();
                onSelect(priorAnchor.stepIndex);
              }}
              title={`对照第 #${priorAnchor.stepIndex + 1} 步结果：${priorAnchor.whatFound}`}
            >
              ← 接 #{priorAnchor.stepIndex + 1}
            </button>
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
              strongHighlightFiles.map((item) => (
                <button
                  key={`hl:${item.file}`}
                  type="button"
                  className={`guide-evidence-chip is-tier-${item.tier}`}
                  onClick={() => onInspectFile(item.file)}
                  title={`重点文件 · ${item.file}（点击查看）`}
                >
                  <span className="guide-evidence-label">{fileBasename(item.file)}</span>
                  <span className={`guide-evidence-tier is-${item.tier}`}>{item.badge}</span>
                </button>
              ))}

            {evidence.chips.map((chip, idx) => {
              const imp = chip.file ? importantMap.get(chip.file) : undefined;
              const tierClass =
                !isBucketedGlob && imp && imp.tier !== "entry" ? ` is-tier-${imp.tier}` : "";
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
                  {!isBucketedGlob && imp && imp.tier !== "entry" && (
                    <span className={`guide-evidence-tier is-${imp.tier}`}>{imp.badge}</span>
                  )}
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

      {(handoffText || contractBridge) && (
        <div className="guide-handoff-box" aria-label="下一步契约承接">
          <div className="guide-handoff-head">
            <span className="guide-row-tag is-handoff">承接</span>
            {contractBridge && (
              <button
                type="button"
                className="guide-next-ref"
                onClick={() => {
                  onPauseAutoPlay();
                  onSelect(contractBridge.nextStepIndex);
                }}
                title={`跳转到第 #${contractBridge.nextStepIndex + 1} 步对照使用位置`}
              >
                <ArrowRight size={11} />
                <span>#{contractBridge.nextStepIndex + 1}</span>
              </button>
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
                      onMouseEnter={() => scheduleHover(symTarget)}
                      onMouseLeave={clearHover}
                      onFocus={() => scheduleHover(symTarget)}
                      onBlur={clearHover}
                      onClick={() => {
                        clearHover();
                        if (onPinTarget) onPinTarget(symTarget);
                        else onInspectFile(activeStep.primaryFile!, sym.startLine);
                      }}
                      title={`本段确认的 ${sym.kind} ${sym.name}（L${sym.startLine}–${sym.endLine}），悬停预览并在左侧高亮`}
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
                        onMouseEnter={() => scheduleHover(symTarget)}
                        onMouseLeave={clearHover}
                        onFocus={() => scheduleHover(symTarget)}
                        onBlur={clearHover}
                        onClick={() => {
                          clearHover();
                          if (onPinTarget) onPinTarget(symTarget);
                          else onInspectFile(activeStep.primaryFile!, sym.startLine);
                        }}
                        title={`同文件当前片段外 ${sym.kind} ${sym.name}（L${sym.startLine}–${sym.endLine}），悬停定位并在左侧高亮`}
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
