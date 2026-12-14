import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Compass,
  FileDiff,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  X
} from "lucide-react";
import type {
  ChatChannel,
  FileContentResponse,
  SessionChangeSummary,
  StepEditDiff,
  StepFileEditDiff,
  WorkspaceGitDiffResponse,
  WorkspaceGitDiffScope
} from "@thought-tour/shared";
import { apiFetch } from "../lib/apiFetch.js";
import {
  buildWorkspaceGitDiffUrl,
  formatDiffAttachmentText,
  type DiffLayout
} from "../lib/diffPresentation.js";
import { ChangeKindTag, DiffCounts, DiffLayoutToggle, UnifiedDiff } from "./UnifiedDiff.js";

export type ChangesOverviewTab = "git" | "net" | "steps";

interface SessionNetDiffResponse {
  sessionId: string;
  available: boolean;
  source: "git-head" | "git-worktree" | "unavailable";
  reason?: string;
  diff: StepEditDiff | null;
  editedFiles: string[];
}

type NetDiffResult = { data: SessionNetDiffResponse } | { error: string };
type GitDiffResult = { data: WorkspaceGitDiffResponse } | { error: string };

const GIT_SCOPES: ReadonlyArray<[WorkspaceGitDiffScope, string]> = [
  ["worktree", "未提交"],
  ["staged", "已暂存"],
  ["unstaged", "未暂存"],
  ["head", "最近提交"],
  ["ref", "自定义范围"]
];

const GIT_SCOPE_TITLES: Record<WorkspaceGitDiffScope, string> = {
  worktree: "工作区未提交 Git Diff",
  staged: "已暂存 Git Diff",
  unstaged: "未暂存 Git Diff",
  head: "最近提交 (HEAD) Git Diff",
  ref: "自定义范围 Git Diff"
};

interface ChangesOverviewModalProps {
  initialTab?: ChangesOverviewTab;
  repoRoot: string;
  sessionId?: string;
  summary?: SessionChangeSummary | null;
  onClose: () => void;
  onSelectStep: (index: number, file: string) => void;
  onInspectFile: (file: string) => void;
  onSendDiffToChat?: (
    channel: ChatChannel,
    payload: { label: string; relPath?: string; diffText: string }
  ) => void;
  onCreateGitWalkthrough?: (payload: {
    scope: WorkspaceGitDiffScope;
    ref?: string;
  }) => Promise<unknown>;
  creatingWalkthrough?: boolean;
}

export function ChangesOverviewModal({
  initialTab = "git",
  repoRoot,
  sessionId,
  summary,
  onClose,
  onSelectStep,
  onInspectFile,
  onSendDiffToChat,
  onCreateGitWalkthrough,
  creatingWalkthrough = false
}: ChangesOverviewModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const hasSessionEdits = Boolean(sessionId && summary && summary.totalEditSteps > 0);
  const resolvedInitialTab: ChangesOverviewTab =
    initialTab === "git" || hasSessionEdits ? initialTab : "git";

  const [tab, setTab] = useState<ChangesOverviewTab>(resolvedInitialTab);
  const [netResult, setNetResult] = useState<NetDiffResult | null>(null);
  const [gitScope, setGitScope] = useState<WorkspaceGitDiffScope>("worktree");
  const [gitRefInput, setGitRefInput] = useState("HEAD~1..HEAD");
  const [gitSubmittedRef, setGitSubmittedRef] = useState("HEAD~1..HEAD");
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [gitResult, setGitResult] = useState<GitDiffResult | null>(null);
  const [gitFilter, setGitFilter] = useState("");
  const [layout, setLayout] = useState<DiffLayout>("unified");
  const [expandedFiles, setExpandedFiles] = useState(() => new Map<string, boolean>());

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (tab !== "net" || !sessionId || netResult) return;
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

  useEffect(() => {
    if (tab !== "git") return;
    if (gitScope === "ref" && !gitSubmittedRef.trim()) return;
    const controller = new AbortController();
    const { signal } = controller;
    setGitResult(null);
    const url = buildWorkspaceGitDiffUrl(gitScope, gitScope === "ref" ? gitSubmittedRef : undefined);
    void apiFetch<WorkspaceGitDiffResponse>(url, { signal })
      .then((data) => {
        if (!signal.aborted) setGitResult({ data });
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          setGitResult({ error: error instanceof Error ? error.message : "读取 Git Diff 失败，请重试。" });
        }
      });
    return () => controller.abort();
  }, [gitRefreshTick, gitScope, gitSubmittedRef, repoRoot, tab]);

  const tabs: ReadonlyArray<[ChangesOverviewTab, string]> = hasSessionEdits
    ? [
        ["git", "工作区 Git Diff"],
        ["net", "会话净改动"],
        ["steps", "按步修改记录"]
      ]
    : [["git", "工作区 Git Diff"]];

  const netData = netResult && "data" in netResult ? netResult.data : null;
  const netDiff = netData?.available ? netData.diff : null;
  const gitData = gitResult && "data" in gitResult ? gitResult.data : null;
  const gitDiff = gitData?.available ? gitData.diff : null;

  const filteredGitFiles = useMemo(() => {
    const files = gitDiff?.files ?? [];
    const needle = gitFilter.trim().toLowerCase();
    if (!needle) return files;
    return files.filter((file) => file.filePath.toLowerCase().includes(needle));
  }, [gitDiff?.files, gitFilter]);

  const sendWholeDiff = (channel: ChatChannel, title: string, diff: StepEditDiff) => {
    if (!onSendDiffToChat) return;
    onSendDiffToChat(channel, {
      label: `${title}.diff`,
      diffText: formatDiffAttachmentText(title, diff)
    });
  };

  const sendFileDiff = (channel: ChatChannel, file: StepFileEditDiff, scopeLabel: string) => {
    if (!onSendDiffToChat) return;
    onSendDiffToChat(channel, {
      label: `${file.filePath} (git diff)`,
      relPath: file.filePath,
      diffText: formatDiffAttachmentText(`${scopeLabel} · ${file.filePath}`, file)
    });
  };

  const renderExpandableDiffCard = (
    file: StepFileEditDiff,
    index: number,
    totalFiles: number,
    scopeLabel: string,
    idPrefix: string
  ) => {
    const key = `${idPrefix}:${file.filePath}`;
    const defaultOpen = totalFiles <= 4 ? index < 2 : index === 0;
    const expanded = expandedFiles.get(key) ?? defaultOpen;
    const panelId = `${idPrefix}-file-${index}`;
    return (
      <article key={key} className="changes-overview-file changes-net-file">
        <div className="changes-net-file-header-bar">
          <button
            type="button"
            className="changes-overview-file-head changes-net-file-trigger"
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={() => setExpandedFiles((current) => new Map(current).set(key, !expanded))}
          >
            <ChevronRight size={14} aria-hidden="true" />
            <ChangeKindTag kind={file.changeKind} />
            <span className="changes-net-file-path">{file.filePath}</span>
            <DiffCounts additions={file.additions} deletions={file.deletions} />
          </button>
          <div className="changes-net-file-actions">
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
            {onSendDiffToChat && (
              <>
                <button
                  type="button"
                  className="btn btn-sm changes-diff-send-btn"
                  title="附带此文件 Git Diff 发给工作模型继续处理"
                  onClick={() => sendFileDiff("actor", file, scopeLabel)}
                >
                  <Play size={11} /> 交给工作模型
                </button>
                <button
                  type="button"
                  className="btn btn-sm changes-diff-send-btn"
                  title="附带此文件 Git Diff 发给拆解模型分析或 Review"
                  onClick={() => sendFileDiff("narrator", file, scopeLabel)}
                >
                  <MessageSquare size={11} /> 交给拆解
                </button>
              </>
            )}
          </div>
        </div>
        <div id={panelId} hidden={!expanded} className="changes-net-file-diff">
          {expanded && (
            <>
              {file.truncated && <p className="code-diff-empty">文件改动较大，仅展示部分 Diff 行。</p>}
              <UnifiedDiff
                file={file}
                layout={layout}
                onLoadSource={async () => {
                  const res = await apiFetch<FileContentResponse>(
                    `/api/file?relPath=${encodeURIComponent(file.filePath)}`
                  );
                  return res.content ? res.content.split(/\r?\n/) : null;
                }}
              />
            </>
          )}
        </div>
      </article>
    );
  };

  const gitScopeTitle =
    gitScope === "ref" && gitData?.ref
      ? `Git Diff (${gitData.ref})`
      : GIT_SCOPE_TITLES[gitScope];

  return (
    <dialog
      ref={dialogRef}
      className={`fork-modal-panel changes-overview-modal${tab !== "steps" ? " is-net" : ""}`}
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
            <FileDiff size={16} /> {hasSessionEdits ? "改动总览 & Git Diff" : "工作区 Git Diff"}
          </h2>
          {tabs.length > 1 && (
            <div className="code-diff-mode changes-overview-tabs" role="group" aria-label="改动总览视图">
              {tabs.map(([value, label]) => (
                <button key={value} type="button" aria-pressed={tab === value} onClick={() => setTab(value)}>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="button" className="btn-icon" onClick={onClose} aria-label="关闭改动总览">
          <X size={15} />
        </button>
      </header>

      {tab === "git" && (
        <div className="fork-modal-body changes-overview-body" aria-busy={!gitResult}>
          <div className="changes-git-toolbar">
            <div className="code-diff-mode" role="group" aria-label="Git Diff 对比范围">
              {GIT_SCOPES.map(([scopeValue, label]) => (
                <button
                  key={scopeValue}
                  type="button"
                  aria-pressed={gitScope === scopeValue}
                  onClick={() => setGitScope(scopeValue)}
                >
                  {label}
                </button>
              ))}
            </div>
            {gitScope === "ref" && (
              <form
                className="changes-git-ref-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const next = gitRefInput.trim();
                  if (!next) return;
                  setGitSubmittedRef(next);
                  setGitRefreshTick((n) => n + 1);
                }}
              >
                <input
                  type="text"
                  className="input changes-git-ref-input"
                  value={gitRefInput}
                  onChange={(event) => setGitRefInput(event.target.value)}
                  placeholder="main..HEAD 或 HEAD~2..HEAD"
                  aria-label="自定义 Git 引用范围"
                />
                <button type="submit" className="btn btn-sm" disabled={!gitRefInput.trim()}>
                  查看
                </button>
              </form>
            )}
            <div className="changes-git-toolbar-right">
              {Boolean(gitDiff?.files.length) && onCreateGitWalkthrough && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={creatingWalkthrough}
                  title="按 AST 依赖拓扑排序（契约 → 上游依赖 → 下游调用方 → 测试）一键生成可步进审查导览"
                  onClick={() => {
                    void onCreateGitWalkthrough({
                      scope: gitScope,
                      ...(gitScope === "ref" ? { ref: gitSubmittedRef } : {})
                    }).then(() => onClose());
                  }}
                >
                  <Compass size={12} /> {creatingWalkthrough ? "生成导览中…" : "生成变更拓扑导览"}
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                title="重新拉取最新 Git Diff"
                onClick={() => setGitRefreshTick((n) => n + 1)}
              >
                <RefreshCw size={12} /> 刷新
              </button>
              {Boolean(gitDiff?.files.length) && <DiffLayoutToggle layout={layout} onChange={setLayout} />}
            </div>
          </div>

          {!gitResult && (
            <div className="changes-net-state" role="status">
              <LoaderCircle size={15} className="changes-net-spinner" aria-hidden="true" /> 正在读取工作区 Git Diff…
            </div>
          )}
          {gitResult && "error" in gitResult && (
            <div className="changes-net-state" role="alert">
              <span>读取 Git Diff 失败：{gitResult.error}</span>
              <button type="button" className="btn btn-sm" onClick={() => setGitRefreshTick((n) => n + 1)}>
                重试
              </button>
            </div>
          )}
          {gitData && !gitData.available && (
            <div className="changes-net-state" role="status">
              <span>{gitData.reason || "当前工作区 Git Diff 不可用。"}</span>
            </div>
          )}

          {gitData?.available && (
            <>
              <div className="changes-overview-summary changes-git-summary-bar">
                {gitData.branch && (
                  <span className="changes-net-source changes-git-branch">
                    <GitBranch size={11} /> {gitData.branch}
                  </span>
                )}
                <span>{gitDiff?.files.length ?? 0} 个文件 ·</span>
                <DiffCounts
                  additions={gitDiff?.totalAdditions ?? 0}
                  deletions={gitDiff?.totalDeletions ?? 0}
                  separator
                />
                {Boolean(gitData.omittedSecretCount) && (
                  <span className="changes-net-source is-warn" title="为保护凭据安全，敏感文件已自动排除">
                    <ShieldAlert size={11} /> 已跳过 {gitData.omittedSecretCount} 个敏感文件
                  </span>
                )}
                {Boolean(gitData.truncatedFiles) && (
                  <span className="changes-net-source">
                    另有 {gitData.truncatedFiles} 个文件已折叠
                  </span>
                )}
                {Boolean(gitDiff?.files.length) && (
                  <div className="changes-git-summary-actions">
                    <label className="changes-git-filter">
                      <Search size={12} aria-hidden="true" />
                      <input
                        type="search"
                        value={gitFilter}
                        onChange={(event) => setGitFilter(event.target.value)}
                        placeholder="筛选文件…"
                        aria-label="筛选 Git Diff 文件"
                      />
                    </label>
                    {onSendDiffToChat && gitDiff && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          title="附带当前完整 Git Diff 交给工作模型，直接基于这些改动继续处理"
                          onClick={() => sendWholeDiff("actor", gitScopeTitle, gitDiff)}
                        >
                          <Play size={11} /> 发给工作模型处理
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="附带当前完整 Git Diff 发给拆解模型做 Code Review 或风险分析"
                          onClick={() => sendWholeDiff("narrator", gitScopeTitle, gitDiff)}
                        >
                          <MessageSquare size={11} /> 发给拆解分析
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {!gitDiff?.files.length && (
                <p className="code-diff-empty">当前范围内没有 Git 改动。</p>
              )}
              {Boolean(gitDiff?.files.length) && filteredGitFiles.length === 0 && (
                <p className="code-diff-empty">没有匹配「{gitFilter}」的改动文件。</p>
              )}
              {filteredGitFiles.map((file, index) =>
                renderExpandableDiffCard(file, index, filteredGitFiles.length, gitScopeTitle, `git-${gitScope}`)
              )}
            </>
          )}
        </div>
      )}

      {tab === "steps" && summary && (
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
      )}

      {tab === "net" && (
        <div className="fork-modal-body changes-overview-body" aria-busy={!netResult}>
          {!netResult && (
            <div className="changes-net-state" role="status">
              <LoaderCircle size={15} className="changes-net-spinner" aria-hidden="true" /> 正在读取会话净改动…
            </div>
          )}
          {netResult && "error" in netResult && (
            <div className="changes-net-state" role="alert">
              <span>读取会话净改动失败。{netResult.error}</span>
              <button type="button" className="btn btn-sm" onClick={() => setNetResult(null)}>重试</button>
            </div>
          )}
          {netData && !netData.available && (
            <div className="changes-net-state" role="status">
              <span>{netData.reason || "会话净改动不可用。"}</span>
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
                {onSendDiffToChat && netDiff && netDiff.files.length > 0 && (
                  <div className="changes-git-summary-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => sendWholeDiff("actor", "会话净改动", netDiff)}
                    >
                      <Play size={11} /> 发给工作模型处理
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => sendWholeDiff("narrator", "会话净改动", netDiff)}
                    >
                      <MessageSquare size={11} /> 发给拆解分析
                    </button>
                  </div>
                )}
              </div>
              {!netDiff?.files.length && <p className="code-diff-empty">会话改动的文件目前在工作区没有净差异。</p>}
              {netDiff?.files.map((file, index) =>
                renderExpandableDiffCard(file, index, netDiff.files.length, "会话净改动", "net")
              )}
            </>
          )}
        </div>
      )}
    </dialog>
  );
}
