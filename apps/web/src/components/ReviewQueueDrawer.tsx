import { useEffect, useMemo, useState } from "react";
import { Check, CheckCircle2, Circle, Copy, FileText, Flag, Send, Trash2, X } from "lucide-react";
import type { ReviewAnnotation } from "@thought-tour/shared";
import { buildReviewFixPrompt, buildReviewPrMarkdown, REVIEW_KIND_LABELS } from "../lib/reviewPrompt.js";

interface ReviewQueueDrawerProps {
  open: boolean;
  sessionTitle?: string;
  annotations: readonly ReviewAnnotation[];
  onClose: () => void;
  onJumpToLocation: (file: string, line: number) => void;
  onToggleResolved: (id: string, resolved?: boolean) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onDispatchFixPrompt?: (prompt: string, files: string[]) => Promise<unknown> | void;
}

export function ReviewQueueDrawer({
  open,
  sessionTitle,
  annotations,
  onClose,
  onJumpToLocation,
  onToggleResolved,
  onDelete,
  onDispatchFixPrompt
}: ReviewQueueDrawerProps) {
  const [copied, setCopied] = useState(false);
  const [copiedPr, setCopiedPr] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  const unresolved = useMemo(() => annotations.filter((a) => !a.resolved), [annotations]);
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
                  {items.map((item) => (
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
                  ))}
                </div>
              </section>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
