import { useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowUpRight,
  CheckCircle2,
  CircleDashed,
  CircleDot,
  Columns2,
  Download,
  GitBranch,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Undo2,
  Waypoints,
  X
} from "lucide-react";
import {
  formatUsd,
  type SavedSessionSummary,
  type SessionDossier,
  type SessionPhase,
  type SessionStageKind,
  type TourSession,
  type TourStep,
  type TrajectoryDiffReport
} from "@thought-tour/shared";
import { downloadSessionOtelJson, downloadStageMarkdown } from "../../lib/exportTour.js";

export interface IntentPanelProps {
  session: TourSession | null;
  analyzingDossier?: boolean;
  mode?: "overlay" | "panel";
  trajectoryDiff?: TrajectoryDiffReport | null;
  loadingDiff?: boolean;
  savedSessions?: SavedSessionSummary[];
  onClose?: () => void;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onAnalyzeSession: (forceLlm?: boolean) => void;
  onContinueExplore?: (area: string, suggestedFiles?: string[]) => void;
  onDockAsPane?: () => void;
  onFocusStage?: (phase: SessionPhase) => void;
  onAnalyzeStage?: (phase: SessionPhase) => void;
  onForkStep?: (stepIndex: number, defaultGuidance?: string) => void;
  onCompareSession?: (compareToId?: string) => void;
  onLoadSavedSession?: (sessionId: string) => void;
}

type DrawerTab = "goals" | "hypotheses" | "gaps" | "diagnostics";

const STAGE_KIND_BADGES: Record<SessionStageKind, string> = {
  discover: "探索",
  implement: "改动",
  verify: "验证",
  plan: "收敛"
};

function fileBasename(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export function formatStageDuration(
  steps: readonly TourStep[],
  startStep: number,
  endStep: number
): string | null {
  const tStart = Date.parse(steps[startStep]?.timestamp ?? "");
  const tEnd = Date.parse(steps[endStep]?.timestamp ?? "");
  if (!Number.isFinite(tStart) || !Number.isFinite(tEnd)) return null;
  const diffSec = Math.round((tEnd - tStart) / 1000);
  if (diffSec < 2) return null;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function detectStageBottleneck(
  steps: readonly TourStep[],
  startStep: number,
  endStep: number
): "repeat-edit" | "repeat-verify" | null {
  const editsByFile = new Map<string, number>();
  let bashCount = 0;
  for (let i = startStep; i <= endStep && i < steps.length; i++) {
    const s = steps[i];
    if (s.actionKind === "edit" || s.actionKind === "write" || s.phase === "edit") {
      const f = s.primaryFile || s.targetFiles[0];
      if (f) editsByFile.set(f, (editsByFile.get(f) ?? 0) + 1);
    } else if (s.actionKind === "bash" || s.toolName === "bash") {
      bashCount += 1;
    }
  }
  for (const count of editsByFile.values()) {
    if (count >= 2) return "repeat-edit";
  }
  if (bashCount >= 2) return "repeat-verify";
  return null;
}

/**
 * Displays structured session goals, macro-stages, hypothesis ledger, and coverage gaps
 * in either a slide-over overlay drawer or a docked DockWorkspace pane.
 */
const DIFF_VERDICT_LABELS: Record<TrajectoryDiffReport["verdict"], string> = {
  improved: "明显优化",
  regressed: "出现退化",
  tradeoff: "权衡变化",
  equivalent: "基本持平"
};

function formatSignedDelta(value: number, suffix = ""): string {
  if (value === 0) return `0${suffix}`;
  return `${value > 0 ? "+" : ""}${value}${suffix}`;
}

export function IntentPanel({
  session,
  analyzingDossier = false,
  mode = "overlay",
  trajectoryDiff = null,
  loadingDiff = false,
  savedSessions = [],
  onClose,
  onSelectStep,
  onInspectFile,
  onAnalyzeSession,
  onContinueExplore,
  onDockAsPane,
  onFocusStage,
  onAnalyzeStage,
  onForkStep,
  onCompareSession,
  onLoadSavedSession
}: IntentPanelProps) {
  const [tab, setTab] = useState<DrawerTab>("goals");

  const steps = session?.steps ?? [];
  const activeIndex = session?.activeStepIndex ?? 0;
  const dossier: SessionDossier | undefined = session?.dossier;
  const isOverlay = mode === "overlay";

  const metrics = useMemo(() => {
    const phases = dossier?.phases ?? [];
    const subGoals = dossier?.subGoals ?? [];
    const hypotheses = dossier?.hypotheses ?? [];
    const gaps = dossier?.coverageGaps ?? [];
    return { phases, subGoals, hypotheses, gaps };
  }, [dossier]);

  const otherRepoSessions = useMemo(
    () =>
      savedSessions.filter(
        (s) => s.id !== session?.id && (!session?.repoRoot || s.repoRoot === session.repoRoot)
      ),
    [savedSessions, session?.id, session?.repoRoot]
  );
  const isStreaming = session?.status === "running" || session?.status === "watching";

  if (!session || steps.length === 0) {
    return (
      <div className="intent-panel-docked is-empty">
        <p className="intent-empty-copy">
          运行探索任务或导入 Agent 日志后，这里将展示长任务阶段拆解、假设账本与覆盖缺口。
        </p>
      </div>
    );
  }

  const closeIfOverlay = () => {
    if (isOverlay) onClose?.();
  };

  return (
    <div className="intent-panel-docked" aria-label="模型意图结构化解析">
      <div className="intent-drawer-head">
        <div className="intent-drawer-title">
          <span>{dossier?.goal || session.task}</span>
          <small>
            {dossier?.source === "llm" ? "Skill 深度复盘" : "即时结构脉络"}
            {dossier?.coverageStats
              ? ` · 已读 ${dossier.coverageStats.visitedModules.length}/${Math.max(
                  1,
                  dossier.coverageStats.totalModules
                )} 模块 (${dossier.coverageStats.visitedFiles} 文件)`
              : ""}
            {session.forkOrigin
              ? ` · 分叉自 #${session.forkOrigin.forkedFromStepIndex + 1}`
              : ""}
          </small>
        </div>
        <div className="intent-drawer-actions">
          {session.forkOrigin?.parentSessionId && onLoadSavedSession && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onLoadSavedSession(session.forkOrigin!.parentSessionId)}
              title={`切换回分叉前的父轨迹（共 ${session.forkOrigin.parentTotalSteps} 步）`}
            >
              <Undo2 size={11} />
              <span>返回原轨迹</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={analyzingDossier}
            onClick={() => onAnalyzeSession(true)}
            title="结合当前 Skill 重新深度分析全局意图、假设与覆盖缺口"
          >
            <RefreshCw size={11} className={analyzingDossier ? "spin" : undefined} />
            <span>{analyzingDossier ? "解析中…" : "深度复盘"}</span>
          </button>
          {isOverlay && onDockAsPane && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onDockAsPane();
                onClose?.();
              }}
              title="将意图与阶段视图停靠为可拖拽分屏面板"
            >
              <Columns2 size={11} />
              <span>停靠分屏</span>
            </button>
          )}
          {isOverlay && onClose && (
            <button
              type="button"
              className="btn-icon"
              onClick={onClose}
              aria-label="关闭意图总览"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="intent-drawer-tabs" role="tablist" aria-label="意图拆解维度">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "goals"}
          className={tab === "goals" ? "active" : ""}
          onClick={() => setTab("goals")}
        >
          阶段与子目标 ({metrics.phases.length || metrics.subGoals.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "hypotheses"}
          className={tab === "hypotheses" ? "active" : ""}
          onClick={() => setTab("hypotheses")}
        >
          假设账本 ({metrics.hypotheses.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "gaps"}
          className={tab === "gaps" ? "active" : ""}
          onClick={() => setTab("gaps")}
        >
          覆盖缺口 ({metrics.gaps.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "diagnostics"}
          className={tab === "diagnostics" ? "active" : ""}
          onClick={() => setTab("diagnostics")}
        >
          诊断与观测 ({dossier?.diagnostics?.antiPatterns.length ?? 0})
        </button>
      </div>

      <div className="intent-drawer-body">
        {tab === "goals" && (
          <>
            {metrics.phases.length > 0 && (
              <div className="intent-section">
                <div className="intent-section-label">阶段性拆分 ({metrics.phases.length})</div>
                <div className="intent-list">
                  {metrics.phases.map((phase, idx) => {
                    const isCurrent = activeIndex >= phase.startStep && activeIndex <= phase.endStep;
                    const pivotCount = phase.pivotStepIndices?.length ?? 0;
                    const stepCount = phase.endStep - phase.startStep + 1;
                    const durationText = formatStageDuration(steps, phase.startStep, phase.endStep);
                    const bottleneck = detectStageBottleneck(steps, phase.startStep, phase.endStep);
                    return (
                      <div
                        key={`${phase.startStep}-${idx}`}
                        className={`intent-phase-card${isCurrent ? " is-current" : ""}`}
                      >
                        <button
                          type="button"
                          className="intent-phase-jump"
                          onClick={() => {
                            onSelectStep(phase.startStep);
                            closeIfOverlay();
                          }}
                        >
                          <span className="intent-step-range input-mono">
                            #{phase.startStep + 1}
                            {phase.endStep > phase.startStep ? `–${phase.endStep + 1}` : ""}
                          </span>
                          <span className="intent-phase-main">
                            <span className="intent-phase-title">
                              <strong>{`阶段 ${idx + 1} · ${phase.title}`}</strong>
                              {phase.stageKind && (
                                <span className={`intent-stage-kind is-${phase.stageKind}`}>
                                  {STAGE_KIND_BADGES[phase.stageKind]}
                                </span>
                              )}
                              {pivotCount > 0 && (
                                <em className="intent-pivot-mark">{pivotCount} 转折</em>
                              )}
                              {bottleneck && (
                                <span
                                  className="intent-stage-warn"
                                  title={
                                    bottleneck === "repeat-edit"
                                      ? "同文件在此阶段被多次修改，建议复查该文件演进"
                                      : "此阶段包含多次命令验证或重试"
                                  }
                                >
                                  {bottleneck === "repeat-edit" ? "高频改动" : "反复调试"}
                                </span>
                              )}
                            </span>
                            <span className="intent-phase-meta input-mono">
                              {stepCount} 步
                              {durationText ? ` · ${durationText}` : ""}
                              {phase.dominantModule && phase.dominantModule !== "root"
                                ? ` · ${phase.dominantModule}`
                                : ""}
                              {phase.editCount ? ` · ${phase.editCount} 改动` : ""}
                            </span>
                            <small>{phase.keyTakeaway || phase.summary}</small>
                          </span>
                        </button>

                        {phase.keyFiles && phase.keyFiles.length > 0 && (
                          <div className="intent-phase-files" aria-label="本阶段关键文件">
                            {phase.keyFiles.slice(0, 3).map((file) => (
                              <button
                                key={file}
                                type="button"
                                className="intent-file-chip input-mono"
                                title={`查看 ${file}`}
                                onClick={() => {
                                  onInspectFile(file);
                                  closeIfOverlay();
                                }}
                              >
                                {fileBasename(file)}
                              </button>
                            ))}
                          </div>
                        )}

                        <div className="intent-phase-actions">
                          <button
                            type="button"
                            className="intent-link-btn input-mono"
                            onClick={() => {
                              onSelectStep(phase.startStep);
                              closeIfOverlay();
                            }}
                          >
                            跳到起点
                          </button>
                          {onFocusStage && (
                            <button
                              type="button"
                              className="intent-link-btn"
                              onClick={() => {
                                onFocusStage(phase);
                                closeIfOverlay();
                              }}
                              title="在探索图谱中单独聚焦此阶段的节点与路径"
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
                                closeIfOverlay();
                              }}
                              title="让拆解助手专题复盘此阶段的意图、依据与结论"
                            >
                              <Sparkles size={10} />
                              <span>复盘本阶段</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="intent-link-btn"
                            onClick={() => downloadStageMarkdown(session, idx)}
                            title="导出当前阶段的 Markdown 复盘摘要"
                          >
                            <Download size={10} />
                            <span>导出阶段</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {metrics.subGoals.length > 0 && (
              <div className="intent-section">
                <div className="intent-section-label">子目标拆解</div>
                <div className="intent-list">
                  {metrics.subGoals.map((goal) => {
                    const firstStep = goal.stepIndices[0];
                    const firstFile = goal.files[0];
                    return (
                      <div key={goal.id} className={`intent-row is-${goal.status}`}>
                        <span className="intent-status-icon" aria-hidden="true">
                          {goal.status === "verified" ? (
                            <CheckCircle2 size={13} />
                          ) : goal.status === "exploring" ? (
                            <CircleDot size={13} />
                          ) : (
                            <CircleDashed size={13} />
                          )}
                        </span>
                        <div className="intent-row-main">
                          <div className="intent-row-top">
                            <span className="intent-row-title">{goal.title}</span>
                            <span className={`intent-row-status is-${goal.status}`}>
                              {goal.status === "verified"
                                ? "已证实"
                                : goal.status === "exploring"
                                  ? "探索中"
                                  : "未触达"}
                            </span>
                          </div>
                          {goal.summary && <p className="intent-row-desc">{goal.summary}</p>}
                          <div className="intent-row-links">
                            {firstStep !== undefined && (
                              <button
                                type="button"
                                className="intent-link-btn input-mono"
                                onClick={() => {
                                  onSelectStep(firstStep);
                                  closeIfOverlay();
                                }}
                              >
                                跳到 #{firstStep + 1}
                              </button>
                            )}
                            {firstFile && (
                              <button
                                type="button"
                                className="intent-link-btn input-mono"
                                onClick={() => {
                                  onInspectFile(firstFile);
                                  closeIfOverlay();
                                }}
                                title={firstFile}
                              >
                                {fileBasename(firstFile)}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        {tab === "hypotheses" && (
          <div className="intent-section">
            {metrics.hypotheses.length > 0 ? (
              <div className="intent-list">
                {metrics.hypotheses.map((hyp) => {
                  const jumpIdx = hyp.pivotStep ?? hyp.evidenceSteps[0];
                  return (
                    <div key={hyp.id} className={`intent-row is-hyp-${hyp.status}`}>
                      <div className="intent-row-main">
                        <div className="intent-row-top">
                          <span className={`intent-row-status is-${hyp.status}`}>
                            {hyp.status === "confirmed"
                              ? "已证实"
                              : hyp.status === "refuted"
                                ? "已推翻"
                                : "待验证"}
                          </span>
                          {jumpIdx !== undefined && (
                            <button
                              type="button"
                              className="intent-link-btn input-mono"
                              onClick={() => {
                                onSelectStep(jumpIdx);
                                closeIfOverlay();
                              }}
                            >
                              锚点 #{jumpIdx + 1}
                            </button>
                          )}
                        </div>
                        <p className="intent-row-claim">{hyp.claim}</p>
                        {hyp.detail && <p className="intent-row-desc">{hyp.detail}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : dossier?.pivots.length ? (
              <div className="intent-list">
                {dossier.pivots.map((pivot, i) => (
                  <div key={i} className="intent-row is-hyp-refuted">
                    <div className="intent-row-main">
                      <span className="intent-row-status is-refuted">转折记录</span>
                      <p className="intent-row-claim">{pivot}</p>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="intent-empty-copy">暂未检测到显式假设或否定转向。</p>
            )}
          </div>
        )}

        {tab === "gaps" && (
          <div className="intent-section">
            {metrics.gaps.length > 0 ? (
              <div className="intent-list">
                {metrics.gaps.map((gap) => (
                  <div key={gap.area} className="intent-row is-gap">
                    <span className="intent-status-icon is-warn" aria-hidden="true">
                      <AlertTriangle size={13} />
                    </span>
                    <div className="intent-row-main">
                      <div className="intent-row-top">
                        <span className="intent-row-title">{gap.area}</span>
                        {onContinueExplore && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              onContinueExplore(gap.area, gap.suggestedFiles);
                              closeIfOverlay();
                            }}
                          >
                            <span>继续探索此区域</span>
                            <ArrowUpRight size={11} />
                          </button>
                        )}
                      </div>
                      <p className="intent-row-desc">{gap.reason}</p>
                      {gap.suggestedFiles && gap.suggestedFiles.length > 0 && (
                        <div className="intent-row-links">
                          {gap.suggestedFiles.map((file) => (
                            <button
                              key={file}
                              type="button"
                              className="intent-link-btn input-mono"
                              onClick={() => {
                                onInspectFile(file);
                                closeIfOverlay();
                              }}
                              title={file}
                            >
                              {fileBasename(file)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="intent-empty-copy">当前任务涉及的关键模块均已覆盖。</p>
            )}
          </div>
        )}

        {tab === "diagnostics" && (
          <div className="intent-section intent-diagnostics-stack">
            {(session.forkOrigin || trajectoryDiff || otherRepoSessions.length > 0) && (
              <div className="intent-diag-card intent-diff-card">
                <div className="intent-diag-card-head">
                  <span className="intent-section-label">
                    <ArrowLeftRight size={12} />
                    <span>分叉轨迹对比</span>
                  </span>
                  <div className="intent-diff-controls">
                    {trajectoryDiff && (
                      <span className={`intent-diff-verdict is-${trajectoryDiff.verdict}`}>
                        {DIFF_VERDICT_LABELS[trajectoryDiff.verdict]}
                      </span>
                    )}
                    {onCompareSession && otherRepoSessions.length > 0 && (
                      <select
                        className="select intent-diff-select input-mono"
                        aria-label="选择对比基线会话"
                        value={
                          trajectoryDiff?.baselineSessionId ??
                          session.forkOrigin?.parentSessionId ??
                          ""
                        }
                        onChange={(e) => {
                          if (e.target.value) onCompareSession(e.target.value);
                        }}
                      >
                        <option value="" disabled>
                          选择对比基线...
                        </option>
                        {otherRepoSessions.map((item) => (
                          <option key={item.id} value={item.id}>
                            {`${item.title.slice(0, 28)} (${item.stepCount}步)`}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>

                {loadingDiff ? (
                  <p className="intent-empty-copy">正在计算反事实轨迹对比…</p>
                ) : trajectoryDiff ? (
                  <>
                    <p className="intent-row-desc">{trajectoryDiff.summary}</p>
                    <div className="intent-diag-metrics intent-diff-metrics input-mono">
                      <div>
                        <small>健康分</small>
                        <strong>
                          {trajectoryDiff.baseline.healthScore} → {trajectoryDiff.candidate.healthScore}
                          <em
                            className={`intent-delta ${
                              trajectoryDiff.deltas.healthScoreDelta > 0
                                ? "is-pos"
                                : trajectoryDiff.deltas.healthScoreDelta < 0
                                  ? "is-neg"
                                  : ""
                            }`}
                          >
                            {` (${formatSignedDelta(trajectoryDiff.deltas.healthScoreDelta)})`}
                          </em>
                        </strong>
                      </div>
                      <div>
                        <small>总步数</small>
                        <strong>
                          {trajectoryDiff.baseline.totalSteps} → {trajectoryDiff.candidate.totalSteps}
                          <em
                            className={`intent-delta ${
                              trajectoryDiff.deltas.stepsDelta < 0
                                ? "is-pos"
                                : trajectoryDiff.deltas.stepsDelta > 0
                                  ? "is-warn"
                                  : ""
                            }`}
                          >
                            {` (${formatSignedDelta(trajectoryDiff.deltas.stepsDelta)})`}
                          </em>
                        </strong>
                      </div>
                      <div>
                        <small>反模式数</small>
                        <strong>
                          {trajectoryDiff.baseline.antiPatternCount} → {trajectoryDiff.candidate.antiPatternCount}
                          <em
                            className={`intent-delta ${
                              trajectoryDiff.deltas.antiPatternDelta < 0
                                ? "is-pos"
                                : trajectoryDiff.deltas.antiPatternDelta > 0
                                  ? "is-neg"
                                  : ""
                            }`}
                          >
                            {` (${formatSignedDelta(trajectoryDiff.deltas.antiPatternDelta)})`}
                          </em>
                        </strong>
                      </div>
                      <div>
                        <small>覆盖模块</small>
                        <strong>
                          {trajectoryDiff.baseline.uniqueModules} → {trajectoryDiff.candidate.uniqueModules}
                          <em
                            className={`intent-delta ${
                              trajectoryDiff.deltas.uniqueModulesDelta > 0
                                ? "is-pos"
                                : trajectoryDiff.deltas.uniqueModulesDelta < 0
                                  ? "is-warn"
                                  : ""
                            }`}
                          >
                            {` (${formatSignedDelta(trajectoryDiff.deltas.uniqueModulesDelta)})`}
                          </em>
                        </strong>
                      </div>
                    </div>

                    {(trajectoryDiff.baseline.promptTokens > 0 ||
                      trajectoryDiff.candidate.promptTokens > 0) && (
                      <div className="intent-telemetry-sub input-mono">
                        <span>
                          Prompt: {trajectoryDiff.baseline.promptTokens} →{" "}
                          {trajectoryDiff.candidate.promptTokens} (
                          {formatSignedDelta(trajectoryDiff.deltas.promptTokensDelta)} tok)
                        </span>
                        <span>
                          Output: {trajectoryDiff.baseline.completionTokens} →{" "}
                          {trajectoryDiff.candidate.completionTokens} (
                          {formatSignedDelta(trajectoryDiff.deltas.completionTokensDelta)} tok)
                        </span>
                      </div>
                    )}

                    {(trajectoryDiff.resolvedAntiPatterns.length > 0 ||
                      trajectoryDiff.introducedAntiPatterns.length > 0) && (
                      <div className="intent-diff-tags input-mono">
                        {trajectoryDiff.resolvedAntiPatterns.map((k) => (
                          <span key={`res-${k}`} className="intent-diff-tag is-resolved">
                            已消除: {k}
                          </span>
                        ))}
                        {trajectoryDiff.introducedAntiPatterns.map((k) => (
                          <span key={`add-${k}`} className="intent-diff-tag is-introduced">
                            新增: {k}
                          </span>
                        ))}
                      </div>
                    )}

                    {trajectoryDiff.onlyInCandidateFiles.length > 0 && (
                      <div className="intent-diff-files">
                        <span className="intent-row-desc">分支新覆盖文件：</span>
                        <div className="intent-row-links">
                          {trajectoryDiff.onlyInCandidateFiles.slice(0, 6).map((file) => (
                            <button
                              key={`cand-${file}`}
                              type="button"
                              className="intent-link-btn input-mono"
                              title={file}
                              onClick={() => {
                                onInspectFile(file);
                                closeIfOverlay();
                              }}
                            >
                              {fileBasename(file)}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="intent-empty-copy">
                    从当前步骤发起分叉重跑或选择一条历史轨迹，即可对比健康分、步数与覆盖变化。
                  </p>
                )}
              </div>
            )}

            {dossier?.diagnostics && (
              <div className="intent-diag-card">
                <div className="intent-diag-card-head">
                  <span className="intent-section-label">
                    <ShieldCheck size={12} />
                    <span>轨迹健康诊断</span>
                  </span>
                  <span
                    className={`intent-health-score input-mono ${
                      dossier.diagnostics.score >= 85
                        ? "is-good"
                        : dossier.diagnostics.score >= 65
                          ? "is-warn"
                          : "is-bad"
                    }`}
                  >
                    {dossier.diagnostics.score}/100
                  </span>
                </div>
                <div className="intent-diag-metrics input-mono">
                  <div>
                    <small>重复调用率</small>
                    <strong>{Math.round(dossier.diagnostics.duplicateCallRatio * 100)}%</strong>
                  </div>
                  <div>
                    <small>连续翻页</small>
                    <strong>{dossier.diagnostics.blindPagingCount}</strong>
                  </div>
                  <div>
                    <small>未验证枢纽修改</small>
                    <strong>{dossier.diagnostics.unverifiedHubEdits}</strong>
                  </div>
                  <div>
                    <small>工具报错</small>
                    <strong>{dossier.diagnostics.toolErrorCount}</strong>
                  </div>
                </div>
                {dossier.diagnostics.antiPatterns.length > 0 ? (
                  <div className="intent-list">
                    {dossier.diagnostics.antiPatterns.map((ap, idx) => (
                      <div key={`${ap.kind}-${idx}`} className={`intent-row is-ap-${ap.severity}`}>
                        <span className="intent-status-icon is-warn" aria-hidden="true">
                          <AlertTriangle size={13} />
                        </span>
                        <div className="intent-row-main">
                          <div className="intent-row-top">
                            <span className="intent-row-title">{ap.title}</span>
                            <div className="intent-row-links">
                              {ap.stepIndices[0] !== undefined && (
                                <button
                                  type="button"
                                  className="intent-link-btn input-mono"
                                  onClick={() => {
                                    onSelectStep(ap.stepIndices[0]);
                                    closeIfOverlay();
                                  }}
                                >
                                  定位 #{ap.stepIndices[0] + 1}
                                </button>
                              )}
                              {onForkStep && ap.stepIndices[0] !== undefined && (
                                <button
                                  type="button"
                                  className="intent-link-btn"
                                  disabled={isStreaming}
                                  onClick={() => onForkStep(ap.stepIndices[0], ap.recommendation)}
                                  title="保留此前上下文并从此反模式步骤分叉重跑"
                                >
                                  <GitBranch size={10} />
                                  <span>从此步分叉</span>
                                </button>
                              )}
                            </div>
                          </div>
                          <p className="intent-row-desc">{ap.detail}</p>
                          <p className="intent-row-desc">建议：{ap.recommendation}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="intent-empty-copy">未检测到 Doom Loop、连续翻页或未验证枢纽修改等反模式。</p>
                )}
              </div>
            )}

            <div className="intent-diag-card">
              <div className="intent-diag-card-head">
                <span className="intent-section-label">
                  <Activity size={12} />
                  <span>LLM 观测与成本</span>
                </span>
                <div className="intent-row-links">
                  {session.telemetry && (
                    <span className="intent-phase-meta input-mono">
                      {session.telemetry.totalCalls} 次调用
                    </span>
                  )}
                  <button
                    type="button"
                    className="intent-link-btn"
                    onClick={() => downloadSessionOtelJson(session)}
                    title="导出 OpenTelemetry GenAI (gen_ai.*) OTLP/JSON 链路"
                  >
                    <Download size={10} />
                    <span>导出 OTel</span>
                  </button>
                </div>
              </div>
              {session.telemetry ? (
                <>
                  <div className="intent-diag-metrics input-mono">
                    <div>
                      <small>Input / Cached</small>
                      <strong>
                        {session.telemetry.promptTokens} / {session.telemetry.cachedTokens}
                      </strong>
                    </div>
                    <div>
                      <small>Cache Hit</small>
                      <strong>{Math.round(session.telemetry.promptCacheHitRatio * 100)}%</strong>
                    </div>
                    <div>
                      <small>Avg / P95</small>
                      <strong>
                        {session.telemetry.avgLatencyMs} / {session.telemetry.p95LatencyMs}ms
                      </strong>
                    </div>
                    <div>
                      <small>Grounding / 修复</small>
                      <strong>
                        {session.telemetry.avgGroundingScore !== undefined
                          ? `${Math.round(session.telemetry.avgGroundingScore * 100)}%`
                          : "—"}
                        {` / ${session.telemetry.repairCount}`}
                      </strong>
                    </div>
                  </div>
                  <div className="intent-telemetry-sub input-mono">
                    <span>Output: {session.telemetry.completionTokens} tok</span>
                    {session.telemetry.estimatedCostUsd !== undefined && (
                      <span>成本: {formatUsd(session.telemetry.estimatedCostUsd)}</span>
                    )}
                    {session.telemetry.cacheSavingsUsd !== undefined &&
                      session.telemetry.cacheSavingsUsd > 0 && (
                        <span>缓存省: {formatUsd(session.telemetry.cacheSavingsUsd)}</span>
                      )}
                    {session.telemetry.avgTtftMs !== undefined && (
                      <span>TTFT: {session.telemetry.avgTtftMs}ms</span>
                    )}
                    <span>Tool Cache: {session.telemetry.toolCacheHits}</span>
                    <span>Loop Guard: {session.telemetry.loopGuardsTriggered}</span>
                  </div>
                  {session.telemetry.recentCalls.length > 0 && (
                    <div className="intent-telemetry-calls">
                      {session.telemetry.recentCalls.slice(-8).reverse().map((call) => (
                        <div key={call.id} className="intent-telemetry-call-row input-mono">
                          <span className="intent-call-role">{call.role}</span>
                          <span>{call.promptTokens} in / {call.completionTokens} out</span>
                          <span>{call.latencyMs}ms</span>
                          <span className={`intent-call-status is-${call.status}`}>{call.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="intent-empty-copy">使用远端 Actor 或 Narrator 模型后，此处实时汇总 Token、TTFT、缓存命中与幻觉修复指标。</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
