import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { StepActionKind, SubagentRunSummary, SubagentTrajectoryResponse, TourStep } from "@thought-tour/shared";
import { apiFetch } from "../lib/apiFetch.js";
import { describeStepAction, SUBAGENT_STATUS_LABELS } from "../lib/stepPresentation.js";
import { DiffCounts } from "./UnifiedDiff.js";

const INITIAL_STEP_LIMIT = 40;
const TRAJECTORY_CACHE_LIMIT = 32;
const trajectoryCache = new Map<string, SubagentTrajectoryResponse>();

const CHILD_ACTION_LABELS: Record<StepActionKind, string> = {
  read: "读",
  grep: "搜",
  glob: "搜",
  edit: "改",
  write: "改",
  bash: "命令",
  delegate: "委派",
  deps: "依赖",
  thought: "思考",
  summary: "总结"
};

interface SubagentRunCardProps {
  sessionId: string;
  run: SubagentRunSummary;
  onInspectFile: (file: string, line?: number) => void;
}

type LoadResult =
  | { key: string; response: SubagentTrajectoryResponse }
  | { key: string; error: true };

function ChildStepRow({ step, index, onInspectFile }: {
  step: TourStep;
  index: number;
  onInspectFile: SubagentRunCardProps["onInspectFile"];
}) {
  const action = describeStepAction(step);
  const verification = action.verification;
  const checked = verification?.status === "passed" || verification?.status === "failed";
  const command = action.commandText ?? verification?.command;
  const file = step.actionKind === "glob" || command
    ? undefined
    : action.targetFile ?? step.primaryFile ?? step.searchHits?.[0]?.file ?? step.targetFiles[0];
  const line = action.targetLine ?? step.focusRange?.startLine ?? step.searchHits?.find((hit) => hit.file === file)?.line;
  const label = command || file || action.targetLabel || step.toolSummary || action.verb;

  return (
    <li className="subagent-step-row">
      <span className="subagent-step-number input-mono">#{index + 1}</span>
      <span className="subagent-meta-pill" title={action.verb}>
        {checked ? "测" : CHILD_ACTION_LABELS[step.actionKind]}
      </span>
      {file ? (
        <button
          type="button"
          className="subagent-step-label is-link input-mono"
          onClick={() => onInspectFile(file, line)}
          title={line ? `${file}:${line}` : file}
        >
          {label}
        </button>
      ) : (
        <span className={`subagent-step-label${command ? " input-mono" : ""}`} title={label}>{label}</span>
      )}
      {action.diffStats && <DiffCounts {...action.diffStats} />}
      {checked && (
        <span
          className={`verification-badge is-${verification.status}`}
          aria-label={verification.status === "passed" ? "验证通过" : "验证失败"}
          title={verification.summary}
        >
          {verification.status === "passed" ? "✓" : "✕"}
        </span>
      )}
    </li>
  );
}

export function SubagentRunCard({ sessionId, run, onInspectFile }: SubagentRunCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [summaryClipped, setSummaryClipped] = useState(false);
  const [loadResult, setLoadResult] = useState<LoadResult>();
  const [retryCount, setRetryCount] = useState(0);
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const summaryId = useId();
  const timelineId = useId();
  const { id: runId, logPath, summary } = run;
  const canExpand = Boolean(logPath) || run.stepCount > 0;
  // Refresh an open trajectory when the live session reports a new status or step count.
  const cacheKey = JSON.stringify([sessionId, runId, logPath, run.status, run.stepCount]);
  const currentLoad = loadResult?.key === cacheKey ? loadResult : undefined;
  const response = currentLoad && "response" in currentLoad ? currentLoad.response : undefined;
  const loadFailed = currentLoad && "error" in currentLoad;

  useEffect(() => {
    const element = summaryRef.current;
    if (!element || summaryExpanded) return;
    const measure = () => setSummaryClipped(element.scrollHeight > element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [summary, summaryExpanded]);

  useEffect(() => {
    if (!expanded || !logPath) return;
    const cached = trajectoryCache.get(cacheKey);
    if (cached) {
      setLoadResult({ key: cacheKey, response: cached });
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setLoadResult(undefined);
    void apiFetch<SubagentTrajectoryResponse>(`/api/session/subagent/${encodeURIComponent(runId)}`, { signal })
      .then((data) => {
        if (signal.aborted) return;
        if (!Array.isArray(data?.steps)) throw new Error("子轨迹数据无效");
        trajectoryCache.set(cacheKey, data);
        if (trajectoryCache.size > TRAJECTORY_CACHE_LIMIT) {
          const oldestKey = trajectoryCache.keys().next().value;
          if (oldestKey !== undefined) trajectoryCache.delete(oldestKey);
        }
        setLoadResult({ key: cacheKey, response: data });
      })
      .catch(() => {
        if (!signal.aborted) setLoadResult({ key: cacheKey, error: true });
      });
    return () => controller.abort();
  }, [cacheKey, expanded, logPath, retryCount, runId]);

  const additions = run.totalAdditions ?? 0;
  const deletions = run.totalDeletions ?? 0;
  const visibleSteps = showAll ? response?.steps : response?.steps.slice(0, INITIAL_STEP_LIMIT);

  return (
    <article className="subagent-card" aria-label={run.label}>
      <div className="subagent-card-head">
        <strong className="subagent-card-title">{run.label}</strong>
        <span className={`subagent-status is-${run.status}`}>
          <span className="subagent-status-dot" aria-hidden="true" />
          {SUBAGENT_STATUS_LABELS[run.status]}
        </span>
      </div>
      <div className="subagent-card-meta">
        {run.agentType && <span className="subagent-meta-pill" title={run.agentType}>{run.agentType}</span>}
        {run.agentModel && <span className="subagent-meta-pill" title={run.agentModel}>{run.agentModel}</span>}
        {run.depth > 1 && <span className="subagent-meta-pill" title={`第 ${run.depth} 层子任务`}>L{run.depth}</span>}
        <span>{run.stepCount} 步 · {run.fileCount} 文件</span>
        {(additions > 0 || deletions > 0) && <DiffCounts additions={additions} deletions={deletions} />}
      </div>
      {summary && (
        <div>
          <p id={summaryId} ref={summaryRef} className={`subagent-summary${summaryExpanded ? " is-expanded" : ""}`}>
            {summary}
          </p>
          {(summaryClipped || summaryExpanded) && (
            <button
              type="button"
              className="guide-inline-toggle"
              aria-expanded={summaryExpanded}
              aria-controls={summaryId}
              onClick={() => setSummaryExpanded(!summaryExpanded)}
            >
              {summaryExpanded ? "收起摘要" : "展开摘要"}
            </button>
          )}
        </div>
      )}
      {run.editedFiles.length > 0 && (
        <div className="subagent-edited-files" role="group" aria-label="修改的文件">
          {[...new Set(run.editedFiles)].map((file) => (
            <button
              key={file}
              type="button"
              className="guide-evidence-chip input-mono"
              onClick={() => onInspectFile(file)}
              title={file}
            >
              <span className="guide-evidence-label">{file.split(/[\\/]/).at(-1)}</span>
            </button>
          ))}
        </div>
      )}
      {canExpand && (
        <button
          type="button"
          className="guide-inline-toggle subagent-timeline-toggle"
          aria-expanded={expanded}
          aria-controls={timelineId}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDown size={13} aria-hidden="true" />
          {expanded ? "收起子轨迹" : "展开子轨迹"}
        </button>
      )}
      <div id={timelineId} className="subagent-timeline" hidden={!expanded || !canExpand}>
        {expanded && (
          !logPath ? <p className="subagent-notice">此子任务仅记录摘要，暂无可查看的轨迹。</p>
          : loadFailed ? (
            <div className="subagent-load-error">
              <p className="subagent-notice" role="alert">子轨迹加载失败。</p>
              <button type="button" className="guide-inline-toggle" onClick={() => setRetryCount((count) => count + 1)}>重试</button>
            </div>
          ) : response ? (
            <>
              {visibleSteps?.length ? (
                <ol className="subagent-step-list" aria-label="子任务步骤">
                  {visibleSteps.map((step, index) => (
                    <ChildStepRow key={step.id} step={step} index={index} onInspectFile={onInspectFile} />
                  ))}
                </ol>
              ) : <p className="subagent-notice">暂无子任务步骤。</p>}
              {!showAll && response.steps.length > INITIAL_STEP_LIMIT && (
                <button type="button" className="guide-inline-toggle" onClick={() => setShowAll(true)}>
                  展开全部 {response.steps.length} 步
                </button>
              )}
              {response.truncated && <p className="subagent-notice">轨迹已截断，当前提供 {response.steps.length} 步。</p>}
            </>
          ) : <p className="subagent-notice" role="status">正在加载子轨迹…</p>
        )}
      </div>
    </article>
  );
}
