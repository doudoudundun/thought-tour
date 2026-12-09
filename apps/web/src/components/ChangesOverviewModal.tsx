import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, FileDiff, LoaderCircle, X } from "lucide-react";
import type { SessionChangeSummary, StepEditDiff } from "@thought-tour/shared";
import { apiFetch } from "../lib/apiFetch.js";
import type { DiffLayout } from "../lib/diffPresentation.js";
import { ChangeKindTag, DiffCounts, DiffLayoutToggle, UnifiedDiff } from "./UnifiedDiff.js";

interface SessionNetDiffResponse {
  sessionId: string;
  available: boolean;
  source: "git-head" | "git-worktree" | "unavailable";
  reason?: string;
  diff: StepEditDiff | null;
  editedFiles: string[];
}

type NetDiffResult = { data: SessionNetDiffResponse } | { error: string };
const CHANGE_TABS = [["steps", "按步修改记录"], ["net", "工作区净改动 (Net Diff)"]] as const;

interface ChangesOverviewModalProps {
  sessionId: string;
  summary: SessionChangeSummary;
  onClose: () => void;
  onSelectStep: (index: number, file: string) => void;
  onInspectFile: (file: string) => void;
}

export function ChangesOverviewModal({ sessionId, summary, onClose, onSelectStep, onInspectFile }: ChangesOverviewModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<(typeof CHANGE_TABS)[number][0]>("steps");
  const [netResult, setNetResult] = useState<NetDiffResult | null>(null);
  const [layout, setLayout] = useState<DiffLayout>("unified");
  const [expandedFiles, setExpandedFiles] = useState(() => new Map<string, boolean>());

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    if (tab !== "net" || netResult) return;
    const controller = new AbortController();
    const { signal } = controller;
    void apiFetch<SessionNetDiffResponse>("/api/session/net-diff", { signal })
      .then((data) => {
        if (signal.aborted) return;
        if (data.sessionId !== sessionId) throw new Error("当前会话已切换，请重试。");
        setNetResult({ data });
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          setNetResult({ error: error instanceof Error ? error.message : "请求失败，请重试。" });
        }
      });
    return () => controller.abort();
  }, [netResult, sessionId, tab]);

  const netData = netResult && "data" in netResult ? netResult.data : null;
  const netDiff = netData?.available ? netData.diff : null;

  return (
    <dialog
      ref={dialogRef}
      className={`fork-modal-panel changes-overview-modal${tab === "net" ? " is-net" : ""}`}
      aria-labelledby="changes-overview-title"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header className="fork-modal-head">
        <div className="fork-modal-title-wrap">
          <h2 id="changes-overview-title" className="fork-modal-title changes-overview-title">
            <FileDiff size={16} /> 改动总览
          </h2>
          <div className="code-diff-mode changes-overview-tabs" role="group" aria-label="改动总览视图">
            {CHANGE_TABS.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="btn-icon" onClick={onClose} aria-label="关闭改动总览">
          <X size={15} />
        </button>
      </header>
      {tab === "steps" ? (
        <div className="fork-modal-body changes-overview-body">
          <div className="changes-overview-summary">
            <span>{summary.totalFiles} 个文件 · {summary.totalEditSteps} 处修改</span>
            <DiffCounts additions={summary.totalAdditions} deletions={summary.totalDeletions} />
          </div>
          {summary.files.length === 0 && <p className="code-diff-empty">会话记录未包含改动文件路径。</p>}
          {summary.files.map((file) => (
            <article key={file.filePath} className="changes-overview-file">
              <div className="changes-overview-file-head">
                <ChangeKindTag kind={file.changeKind} />
                <h3>{file.filePath}</h3>
                <DiffCounts additions={file.totalAdditions} deletions={file.totalDeletions} />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    onClose();
                    onInspectFile(file.filePath);
                  }}
                >
                  查看文件
                </button>
              </div>
              <ul className="changes-overview-reasons">
                {file.reasons.map((reason, index) => (
                  <li key={`${reason.stepIndex}:${index}`}>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onSelectStep(reason.stepIndex, file.filePath);
                      }}
                    >
                      <span className="changes-overview-step">#{reason.stepIndex + 1}</span>
                      <span>
                        <strong>{reason.title}</strong>
                        {reason.summary && reason.summary !== reason.title && <span> — {reason.summary}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      ) : (
        <div className="fork-modal-body changes-overview-body" aria-busy={!netResult}>
          {!netResult && (
            <div className="changes-net-state" role="status">
              <LoaderCircle size={15} className="changes-net-spinner" aria-hidden="true" /> 正在读取工作区净改动…
            </div>
          )}
          {netResult && "error" in netResult && (
            <div className="changes-net-state" role="alert">
              <span>读取工作区净改动失败。{netResult.error}</span>
              <button type="button" className="btn btn-sm" onClick={() => setNetResult(null)}>重试</button>
            </div>
          )}
          {netData && !netData.available && (
            <div className="changes-net-state" role="status">
              <span>{netData.reason || "工作区净改动不可用。"}</span>
            </div>
          )}
          {netData?.available && (
            <>
              <div className="changes-overview-summary">
                <span>{netDiff?.files.length ?? 0} 文件 ·</span>
                <DiffCounts
                  additions={netDiff?.totalAdditions ?? 0}
                  deletions={netDiff?.totalDeletions ?? 0}
                  separator
                />
                {netData.source !== "unavailable" && (
                  <span className="changes-net-source">
                    {netData.source === "git-head" ? "对比 HEAD" : "工作区未提交"}
                  </span>
                )}
                {Boolean(netDiff?.files.length) && <DiffLayoutToggle layout={layout} onChange={setLayout} />}
              </div>
              {!netDiff?.files.length && <p className="code-diff-empty">工作区没有净改动。</p>}
              {netDiff?.files.map((file, index) => {
                const expanded = expandedFiles.get(file.filePath) ?? index === 0;
                const panelId = `changes-net-file-${index}`;
                return (
                  <article key={file.filePath} className="changes-overview-file changes-net-file">
                    <h3>
                      <button
                        type="button"
                        className="changes-overview-file-head changes-net-file-trigger"
                        aria-expanded={expanded}
                        aria-controls={panelId}
                        onClick={() => setExpandedFiles((current) => new Map(current).set(file.filePath, !expanded))}
                      >
                        <ChevronRight size={14} aria-hidden="true" />
                        <ChangeKindTag kind={file.changeKind} />
                        <span className="changes-net-file-path">{file.filePath}</span>
                        <DiffCounts additions={file.additions} deletions={file.deletions} />
                      </button>
                    </h3>
                    <div id={panelId} hidden={!expanded} className="changes-net-file-diff">
                      {expanded && (
                        <>
                          {file.truncated && <p className="code-diff-empty">仅展示部分改动。</p>}
                          <UnifiedDiff file={file} layout={layout} />
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </>
          )}
        </div>
      )}
    </dialog>
  );
}
