import { useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckCheck,
  CheckCircle2,
  Circle,
  Copy,
  FileText,
  Flag,
  GitPullRequest,
  RefreshCw,
  Send,
  Trash2,
  X
} from "lucide-react";
import type {
  ReviewAnnotation,
  ReviewReconcileEntry,
  ReviewReconcileReport,
  WorkspaceGitDiffScope
} from "@thought-tour/shared";
import { buildReviewFixPrompt, buildReviewPrMarkdown, REVIEW_KIND_LABELS } from "../lib/reviewPrompt.js";

const RECONCILE_BADGE: Record<ReviewReconcileEntry["status"], { label: string; cls: string }> = {
  code_updated: { label: "代码已更新 · 待复核", cls: "is-updated" },
  file_touched_elsewhere: { label: "同文件有改动", cls: "is-touched" },
  untouched: { label: "未触及", cls: "is-untouched" },
  file_deleted: { label: "文件已删除", cls: "is-deleted" },
  resolved: { label: "已解决", cls: "is-done" }
};

interface ReviewQueueDrawerProps {
  open: boolean;
  sessionTitle?: string;
  annotations: readonly ReviewAnnotation[];
  onClose: () => void;
  onJumpToLocation: (file: string, line: number) => void;
  onToggleResolved: (id: string, resolved?: boolean) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onDispatchFixPrompt?: (prompt: string, files: string[]) => Promise<unknown> | void;
  onReconcile?: (scope?: WorkspaceGitDiffScope) => Promise<{
    report: ReviewReconcileReport;
    diffAvailable: boolean;
    reason?: string;
  }>;
  onResolveBatch?: (ids: string[]) => Promise<unknown>;
  onSubmitPrPendingReview?: (prRef: string, dryRun?: boolean) => Promise<{
    dryRun: boolean;
    reviewUrl?: string;
    pr: { number: number; title: string; url?: string };
    payload: { inlineCount: number; summaryCount: number; totalCount: number };
  }>;
}

export function ReviewQueueDrawer({
  open,
  sessionTitle,
  annotations,
  onClose,
  onJumpToLocation,
  onToggleResolved,
  onDelete,
  onDispatchFixPrompt,
  onReconcile,
  onResolveBatch,
  onSubmitPrPendingReview
}: ReviewQueueDrawerProps) {
  const [copied, setCopied] = useState(false);
  const [copiedPr, setCopiedPr] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileReport, setReconcileReport] = useState<ReviewReconcileReport | null>(null);
  const [reconcileMsg, setReconcileMsg] = useState<string | null>(null);
  const [resolvingUpdated, setResolvingUpdated] = useState(false);

  const [prPanelOpen, setPrPanelOpen] = useState(false);
  const [prRefInput, setPrRefInput] = useState("");
  const [prBusy, setPrBusy] = useState(false);
  const [prStatusMsg, setPrStatusMsg] = useState<{ text: string; url?: string; isError?: boolean } | null>(null);

  const unresolved = useMemo(() => annotations.filter((a) => !a.resolved), [annotations]);
  const reconcileMap = useMemo(() => {
    const map = new Map<string, ReviewReconcileEntry>();
    for (const entry of reconcileReport?.entries ?? []) {
      map.set(entry.annotationId, entry);
    }
    return map;
  }, [reconcileReport]);

  const updatedIds = useMemo(
    () =>
      (reconcileReport?.entries ?? [])
        .filter((e) => e.status === "code_updated" || e.status === "file_deleted")
        .map((e) => e.annotationId),
    [reconcileReport]
  );

  const grouped = useMemo(() => {
    const map = new Map<string, ReviewAnnotation[]>();
    for (const item of annotations) {
      const list = map.get(item.file);
      if (list) list.push(item);
      else map.set(item.file, [item]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(Boolean(a.resolved)) - Number(Boolean(b.resolved)) || a.startLine - b.startLine);
    }
    return [...map.entries()];
  }, [annotations]);

  const fixPrompt = useMemo(
    () => buildReviewFixPrompt(annotations, { sessionTitle }),
    [annotations, sessionTitle]
  );
  const prMarkdown = useMemo(
    () => buildReviewPrMarkdown(annotations, { sessionTitle }),
    [annotations, sessionTitle]
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleCopy = async () => {
    if (!fixPrompt) return;
    try {
      await navigator.clipboard.writeText(fixPrompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyPrMarkdown = async () => {
    if (!prMarkdown) return;
    try {
      await navigator.clipboard.writeText(prMarkdown);
      setCopiedPr(true);
      window.setTimeout(() => setCopiedPr(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDispatch = async () => {
    if (!fixPrompt || !onDispatchFixPrompt || dispatching) return;
    const files = [...new Set(unresolved.map((a) => a.file))];
    setDispatching(true);
    try {
      await onDispatchFixPrompt(fixPrompt, files);
      onClose();
    } finally {
      setDispatching(false);
    }
  };

  const handleReconcile = async () => {
    if (!onReconcile || reconciling) return;
    setReconciling(true);
    setReconcileMsg(null);
    try {
      const res = await onReconcile();
      setReconcileReport(res.report);
      if (!res.diffAvailable) {
        setReconcileMsg(res.reason || "当前工作区无可核对的 Git 差异。");
      } else {
        const { codeUpdated, fileTouchedElsewhere, untouched, fileDeleted } = res.report.counts;
        setReconcileMsg(
          `核对完成（${res.report.scope}）：${codeUpdated + fileDeleted} 条代码已更新待复核 · ${fileTouchedElsewhere} 条同文件改动 · ${untouched} 条未触及`
        );
      }
    } catch (err) {
      setReconcileMsg(err instanceof Error ? err.message : "核对最新改动失败");
    } finally {
      setReconciling(false);
    }
  };

  const handleResolveUpdated = async () => {
    if (!onResolveBatch || !updatedIds.length || resolvingUpdated) return;
    setResolvingUpdated(true);
    try {
      await onResolveBatch(updatedIds);
      setReconcileReport((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((e) =>
                updatedIds.includes(e.annotationId) ? { ...e, status: "resolved", summary: "已批量标为已解决" } : e
              ),
              counts: {
                ...prev.counts,
                codeUpdated: 0,
                fileDeleted: 0,
                resolved: prev.counts.resolved + updatedIds.length
              }
            }
          : null
      );
    } finally {
      setResolvingUpdated(false);
    }
  };

  const handlePushPendingReview = async (dryRun: boolean) => {
    if (!onSubmitPrPendingReview || !prRefInput.trim() || prBusy) return;
    setPrBusy(true);
    setPrStatusMsg(null);
    try {
      const res = await onSubmitPrPendingReview(prRefInput.trim(), dryRun);
      setPrStatusMsg({
        text: dryRun
          ? `预演通过（PR #${res.pr.number}）：${res.payload.inlineCount} 条将精准挂到 Diff 行内，${res.payload.summaryCount} 条汇总到总评。`
          : `已创建 GitHub PR #${res.pr.number} Pending 草稿评审（${res.payload.inlineCount} 行内 + ${res.payload.summaryCount} 总评），请在 GitHub 页面确认后提交。`,
        url: res.reviewUrl || res.pr.url
      });
    } catch (err) {
      setPrStatusMsg({
        text: err instanceof Error ? err.message : "推送 GitHub Pending Review 失败",
        isError: true
      });
    } finally {
      setPrBusy(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="drawer-panel review-queue-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Review 批注与回写清单"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="drawer-header">
          <div className="review-drawer-title">
            <Flag size={15} />
            <strong>Review 批注清单</strong>
            <span className="review-count-pill">
              待处理 {unresolved.length} / 共 {annotations.length}
            </span>
          </div>
          <button type="button" className="btn-icon" onClick={onClose} aria-label="关闭 Review 清单">
            <X size={15} />
          </button>
        </header>

        <div className="review-drawer-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={!fixPrompt}
            onClick={() => void handleCopy()}
            title="将所有未解决批注编译为结构化 Fix Prompt 复制到剪贴板，可贴回 Claude Code / Codex"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? "已复制 Fix Prompt" : "复制 Fix Prompt"}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!prMarkdown}
            onClick={() => void handleCopyPrMarkdown()}
            title="按严重度分组编译为 GitHub PR Review Markdown 评论并复制"
          >
            {copiedPr ? <Check size={13} /> : <FileText size={13} />}
            <span>{copiedPr ? "已复制 PR 评论" : "复制 PR 评论"}</span>
          </button>
          {onReconcile && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!unresolved.length || reconciling}
              onClick={() => void handleReconcile()}
              title="对照最新 Git 改动，自动标出哪些批注锚定行已被修改待复核"
            >
              <RefreshCw size={13} className={reconciling ? "spin" : undefined} />
              <span>{reconciling ? "核对中…" : "核对最新改动"}</span>
            </button>
          )}
          {onSubmitPrPendingReview && (
            <button
              type="button"
              className={`btn btn-sm${prPanelOpen ? " active" : ""}`}
              disabled={!unresolved.length}
              onClick={() => setPrPanelOpen((v) => !v)}
              title="通过本机 gh CLI 将未解决批注作为 Pending 草稿评审精准挂到 GitHub PR 行号（不会自动公开发布）"
            >
              <GitPullRequest size={13} />
              <span>推送 PR 草稿</span>
            </button>
          )}
          {onDispatchFixPrompt && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!fixPrompt || dispatching}
              onClick={() => void handleDispatch()}
              title="直接把汇总好的结构化修复指令发送给当前窗口的干活模型（Actor / ACP Agent）"
            >
              <Send size={13} />
              <span>{dispatching ? "正在派发…" : "发送给干活模型修复"}</span>
            </button>
          )}
        </div>

        {reconcileMsg && (
          <div className="review-reconcile-banner">
            <span>{reconcileMsg}</span>
            {updatedIds.length > 0 && onResolveBatch && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={resolvingUpdated}
                onClick={() => void handleResolveUpdated()}
              >
                <CheckCheck size={12} />
                <span>一键核销已更新 ({updatedIds.length})</span>
              </button>
            )}
          </div>
        )}

        {prPanelOpen && onSubmitPrPendingReview && (
          <div className="review-pr-push-panel">
            <div className="review-pr-push-row">
              <input
                type="text"
                className="field-input input-mono"
                value={prRefInput}
                onChange={(e) => setPrRefInput(e.target.value)}
                placeholder="输入 PR 编号（如 42）或完整 GitHub PR 链接"
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={!prRefInput.trim() || prBusy}
                onClick={() => void handlePushPendingReview(true)}
              >
                预演
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!prRefInput.trim() || prBusy}
                onClick={() => void handlePushPendingReview(false)}
              >
                {prBusy ? "推送中…" : "创建 Pending Review"}
              </button>
            </div>
            {prStatusMsg && (
              <p className={`review-pr-status${prStatusMsg.isError ? " is-error" : ""}`}>
                {prStatusMsg.text}
                {prStatusMsg.url && (
                  <>
                    {" "}
                    <a href={prStatusMsg.url} target="_blank" rel="noopener noreferrer">
                      打开 PR ↗
                    </a>
                  </>
                )}
              </p>
            )}
          </div>
        )}

        <div className="drawer-body review-drawer-body">
          {!annotations.length ? (
            <div className="review-empty">
              <p>还没有 Review 批注。</p>
              <p className="review-empty-sub">
                在左侧源码或 Diff 中拖选任意代码行，点击悬浮条里的 <strong>「批注」</strong> 即可记录缺陷、风险或修改建议。
              </p>
            </div>
          ) : (
            grouped.map(([file, items]) => (
              <section key={file} className="review-file-group">
                <div className="review-file-head input-mono">{file}</div>
                <div className="review-file-items">
                  {items.map((item) => {
                    const rec = reconcileMap.get(item.id);
                    const recMeta = rec && rec.status !== "resolved" ? RECONCILE_BADGE[rec.status] : null;
                    return (
                      <article
                        key={item.id}
                        className={`review-item ${item.resolved ? "is-resolved" : ""}`}
                      >
                        <div className="review-item-head">
                          <button
                            type="button"
                            className="review-resolve-btn"
                            onClick={() => void onToggleResolved(item.id, !item.resolved)}
                            title={item.resolved ? "标记为未解决" : "标记为已解决"}
                          >
                            {item.resolved ? <CheckCircle2 size={14} /> : <Circle size={14} />}
                          </button>
                          <span className={`review-kind-tag is-${item.kind}`}>
                            {REVIEW_KIND_LABELS[item.kind]}
                          </span>
                          {item.author && (
                            <span className="review-author-tag">
                              {item.author.startsWith("@") ? item.author : `@${item.author}`}
                            </span>
                          )}
                          {recMeta && (
                            <span
                              className={`review-reconcile-pill ${recMeta.cls}`}
                              title={rec?.summary}
                            >
                              {recMeta.label}
                            </span>
                          )}
                          <button
                            type="button"
                            className="review-loc-btn input-mono"
                            onClick={() => {
                              onJumpToLocation(item.file, item.startLine);
                              onClose();
                            }}
                          >
                            L{item.startLine}
                            {item.endLine > item.startLine ? `–${item.endLine}` : ""}
                          </button>
                          <button
                            type="button"
                            className="review-del-btn"
                            onClick={() => void onDelete(item.id)}
                            aria-label="删除批注"
                            title="删除批注"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                        <p className="review-item-comment">{item.comment}</p>
                        {item.codeSnippet && (
                          <pre className="review-item-snippet input-mono">
                            {item.codeSnippet.split(/\r?\n/).slice(0, 4).join("\n")}
                          </pre>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
