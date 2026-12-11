import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Bookmark,
  Braces,
  Compass,
  FileCode2,
  Flag,
  Search,
  X
} from "lucide-react";
import type { CodeGraph, TourSession, WorkspaceFileEntry } from "@thought-tour/shared";
import {
  searchQuickJumpItems,
  type QuickJumpCategory,
  type QuickJumpItem
} from "../lib/quickJump.js";

const CATEGORIES: Array<{ id: QuickJumpCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "step", label: "步骤" },
  { id: "file", label: "文件" },
  { id: "symbol", label: "符号" },
  { id: "note", label: "笔记" },
  { id: "review", label: "批注" }
];

interface QuickJumpModalProps {
  open: boolean;
  session: TourSession | null;
  graph: CodeGraph | null;
  workspaceFiles: readonly WorkspaceFileEntry[];
  onClose: () => void;
  onSelectStep: (stepIndex: number) => void;
  onSelectFile: (relPath: string, line?: number) => void;
}

export function QuickJumpModal({
  open,
  session,
  graph,
  workspaceFiles,
  onClose,
  onSelectStep,
  onSelectFile
}: QuickJumpModalProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<QuickJumpCategory>("all");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCategory("all");
    setActiveIdx(0);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const items = useMemo(
    () =>
      open
        ? searchQuickJumpItems({
            query,
            category,
            session,
            graph,
            workspaceFiles,
            limit: 36
          })
        : [],
    [category, graph, open, query, session, workspaceFiles]
  );

  useEffect(() => {
    setActiveIdx(0);
  }, [query, category]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(".quick-jump-item.is-active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, items.length]);

  if (!open) return null;

  const activateItem = (item: QuickJumpItem | undefined) => {
    if (!item) return;
    if (item.category === "step" || item.category === "note") {
      if (item.stepIndex !== undefined) onSelectStep(item.stepIndex);
    } else if (item.category === "file" && item.file) {
      onSelectFile(item.file);
    } else if ((item.category === "symbol" || item.category === "review") && item.file) {
      onSelectFile(item.file, item.line);
    }
    onClose();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((i) => (i + 1) % items.length);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) setActiveIdx((i) => (i - 1 + items.length) % items.length);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      activateItem(items[activeIdx] ?? items[0]);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const idx = CATEGORIES.findIndex((c) => c.id === category);
      const next = (idx + (e.shiftKey ? -1 : 1) + CATEGORIES.length) % CATEGORIES.length;
      setCategory(CATEGORIES[next].id);
    }
  };

  const renderIcon = (cat: QuickJumpItem["category"]) => {
    switch (cat) {
      case "step":
        return <Compass size={13} />;
      case "note":
        return <Bookmark size={13} />;
      case "review":
        return <Flag size={13} />;
      case "file":
        return <FileCode2 size={13} />;
      case "symbol":
        return <Braces size={13} />;
    }
  };

  return (
    <div
      className="quick-jump-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局快速跳转"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="quick-jump-dialog">
        <div className="quick-jump-input-row">
          <Search size={15} className="quick-jump-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="quick-jump-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索步骤 (#8)、文件、符号、钉选笔记或 Review 批注…  (↑↓ 选择 · Tab 切分类 · Enter 跳转)"
            aria-label="搜索步骤、文件、符号、笔记或批注"
          />
          {query && (
            <button
              type="button"
              className="btn-icon"
              onClick={() => setQuery("")}
              aria-label="清空搜索"
            >
              <X size={13} />
            </button>
          )}
          <kbd className="quick-jump-esc">Esc</kbd>
        </div>

        <div className="quick-jump-tabs" role="tablist" aria-label="快速跳转分类">
          {CATEGORIES.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`quick-jump-tab${category === tab.id ? " is-active" : ""}`}
              onClick={() => {
                setCategory(tab.id);
                inputRef.current?.focus();
              }}
            >
              {tab.label}
            </button>
          ))}
          <span className="quick-jump-count">{items.length} 项</span>
        </div>

        <div ref={listRef} className="quick-jump-list" role="listbox">
          {items.length === 0 ? (
            <div className="quick-jump-empty">
              未找到匹配结果，试试输入步骤号（如 <code>#8</code>）、文件名或符号名。
            </div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                className={`quick-jump-item${idx === activeIdx ? " is-active" : ""}${
                  item.isNoise ? " is-noise" : ""
                }`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => activateItem(item)}
              >
                <span className={`quick-jump-cat-icon is-${item.category}`}>
                  {renderIcon(item.category)}
                </span>
                <span className="quick-jump-body">
                  <span className="quick-jump-title">{item.title}</span>
                  {item.subtitle && (
                    <span className="quick-jump-sub input-mono">{item.subtitle}</span>
                  )}
                </span>
                {item.badge && (
                  <span className={`quick-jump-badge is-${item.category}`}>{item.badge}</span>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
