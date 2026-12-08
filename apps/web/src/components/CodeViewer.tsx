import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  ChevronDown,
  ChevronUp,
  CornerUpLeft,
  ExternalLink,
  FileCode2,
  Lightbulb,
  Paperclip,
  Search,
  Sparkles
} from "lucide-react";
import type {
  CodeGraph,
  FileContentResponse,
  SymbolKind,
  TourSession,
  TourStep,
  WorkspaceFileEntry
} from "@thought-tour/shared";
import type { ExplorationNodeKind } from "../lib/explorationGraph.js";
import {
  extractCodeBridgeBookmarks,
  getStepFileSearchContext,
  highlightSyntaxTokens,
  type CodeHoverTarget
} from "../lib/stepPresentation.js";
import { tokenizeDocumentCached } from "../lib/syntaxHighlight.js";

export type FileDiscoveryState = ExplorationNodeKind | "active";

interface CodeViewerProps {
  graph: CodeGraph | null;
  workspaceFiles: WorkspaceFileEntry[];
  discoveredRoles?: Map<string, FileDiscoveryState>;
  session: TourSession | null;
  activeStep: TourStep | null;
  fileContent: FileContentResponse | null;
  loadingFile: boolean;
  displayedFile: string | null;
  inspectedLine: number | null;
  hoverTarget?: CodeHoverTarget | null;
  pinnedTarget?: CodeHoverTarget | null;
  hasToolResult?: boolean;
  toolResultOpen?: boolean;
  onToggleToolResult?: () => void;
  onSelectFile: (path: string, line?: number) => void;
  onResetToStepFile: () => void;
  onSelectStep: (index: number) => void;
  onAskSelection?: (payload: {
    relPath: string;
    startLine: number;
    endLine: number;
    selectedText: string;
  }) => void;
  onSendToNarrator?: (payload: {
    relPath: string;
    startLine?: number;
    endLine?: number;
    text?: string;
  }) => void;
}

const LINE_HEIGHT = 23;
const CODE_TOP_PAD = 14;
const VIRTUAL_THRESHOLD = 400;
const VIRTUAL_OVERSCAN = 30;

const SYMBOL_KIND_SHORT: Record<SymbolKind, string> = {
  function: "fn",
  class: "cls",
  interface: "if",
  type: "type",
  const: "val",
  method: "m"
};

function findLineNumber(node: Node | null): number | null {
  let current: Node | null = node;
  while (current) {
    if (current instanceof HTMLElement && current.dataset.line) {
      const parsed = Number(current.dataset.line);
      if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
    }
    current = current.parentNode;
  }
  return null;
}

const ROLE_LABELS: Record<FileDiscoveryState, string> = {
  active: "当前焦点",
  visited: "已访问",
  edited: "已编辑/待改",
  candidate: "搜索线索",
  dependency: "关联依赖",
  blast: "影响范围"
};

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function CodeViewer({
  graph,
  workspaceFiles,
  discoveredRoles,
  session,
  activeStep,
  fileContent,
  loadingFile,
  displayedFile,
  inspectedLine,
  hoverTarget = null,
  pinnedTarget = null,
  hasToolResult,
  toolResultOpen,
  onToggleToolResult,
  onSelectFile,
  onResetToStepFile,
  onSelectStep,
  onAskSelection,
  onSendToNarrator
}: CodeViewerProps) {
  const [focusMode, setFocusMode] = useState(true);
  const [focusSweepParity, setFocusSweepParity] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [symbolOpen, setSymbolOpen] = useState(false);
  const [symbolQuery, setSymbolQuery] = useState("");
  const [scrollState, setScrollState] = useState({ scrollTop: 0, height: 600 });
  const [selectionPrompt, setSelectionPrompt] = useState<{
    startLine: number;
    endLine: number;
    selectedText: string;
    top: number;
    left: number;
  } | null>(null);
  const viewerRef = useRef<HTMLElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const symbolPicker = useRef<HTMLDivElement>(null);
  const symbolTrigger = useRef<HTMLButtonElement>(null);
  const fileTrigger = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const lastScrolledFile = useRef<FileContentResponse | null>(null);

  const isViewingStepPrimary = !!displayedFile && displayedFile === activeStep?.primaryFile;
  const isInspectingOtherFile = !!activeStep?.primaryFile && !isViewingStepPrimary;
  const targetRange = inspectedLine
    ? { startLine: inspectedLine, endLine: inspectedLine }
    : isViewingStepPrimary
      ? activeStep?.focusRange
      : undefined;

  const searchContext = useMemo(
    () => getStepFileSearchContext(activeStep, displayedFile),
    [activeStep, displayedFile]
  );
  const bridgeBookmarks = useMemo(
    () => extractCodeBridgeBookmarks(session, activeStep, displayedFile),
    [activeStep, displayedFile, session]
  );
  const bridgeBookmarkByLine = useMemo(
    () => new Map(bridgeBookmarks.map((bookmark) => [bookmark.line, bookmark])),
    [bridgeBookmarks]
  );
  const quickBridgeBookmark = bridgeBookmarks[0];
  const hitLines = searchContext.hitLineSet;
  const sortedHitLines = searchContext.hitLines;
  const searchQuery = searchContext.query;
  const allowSecondaryInlineMatch =
    activeStep?.actionKind === "grep" &&
    activeStep.toolName !== "find_symbol" &&
    Boolean(searchQuery && searchQuery.trim().length >= 2);

  const anchorLine = targetRange?.startLine ?? sortedHitLines[0];
  const isWideFocus = Boolean(
    targetRange && targetRange.endLine - targetRange.startLine >= 12
  );
  const activeTermTarget = useMemo(() => {
    if (hoverTarget && hoverTarget.file === displayedFile) return hoverTarget;
    if (pinnedTarget && pinnedTarget.file === displayedFile) return pinnedTarget;
    return null;
  }, [displayedFile, hoverTarget, pinnedTarget]);

  const activeHitIndex = useMemo(() => {
    if (!sortedHitLines.length) return -1;
    if (anchorLine !== undefined) {
      const exactIdx = sortedHitLines.indexOf(anchorLine);
      if (exactIdx >= 0) return exactIdx;
    }
    return 0;
  }, [anchorLine, sortedHitLines]);
  const activeHitLine = activeHitIndex >= 0 ? sortedHitLines[activeHitIndex] : undefined;

  const jumpToHitOffset = useCallback(
    (delta: number) => {
      if (!displayedFile || !sortedHitLines.length) return;
      const base = activeHitIndex >= 0 ? activeHitIndex : 0;
      const nextIdx = (base + delta + sortedHitLines.length) % sortedHitLines.length;
      onSelectFile(displayedFile, sortedHitLines[nextIdx]);
    },
    [activeHitIndex, displayedFile, onSelectFile, sortedHitLines]
  );

  const files: WorkspaceFileEntry[] = useMemo(() => {
    if (workspaceFiles.length > 0) return workspaceFiles;
    return [...(graph?.nodes ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((node) => {
        const slash = node.id.lastIndexOf("/");
        return {
          relPath: node.id,
          name: slash >= 0 ? node.id.slice(slash + 1) : node.id,
          dir: slash >= 0 ? node.id.slice(0, slash) : ".",
          language: node.language,
          size: node.lineCount * 32,
          inGraph: true,
          lineCount: node.lineCount,
          isEntryPoint: node.isEntryPoint
        };
      });
  }, [graph?.nodes, workspaceFiles]);

  const matching = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = needle
      ? files.filter((file) => file.relPath.toLowerCase().includes(needle))
      : files;
    if (!discoveredRoles?.size) return list;
    // Surface explored files gently toward the top when browsing unfiltered
    if (needle) return list;
    return [...list].sort((a, b) => {
      const aSeen = discoveredRoles.has(a.relPath) ? 0 : 1;
      const bSeen = discoveredRoles.has(b.relPath) ? 0 : 1;
      if (aSeen !== bSeen) return aSeen - bSeen;
      return a.relPath.localeCompare(b.relPath);
    });
  }, [discoveredRoles, files, query]);

  useEffect(() => {
    if (!pickerOpen) return;
    function closeOutside(event: PointerEvent) {
      if (!picker.current?.contains(event.target as Node)) setPickerOpen(false);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setPickerOpen(false);
      fileTrigger.current?.focus();
    }
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", dismiss);
    };
  }, [pickerOpen]);

  const tokenizedLines = useMemo(() => {
    if (!fileContent?.content) return [];
    return tokenizeDocumentCached(fileContent.content, fileContent.language);
  }, [fileContent]);

  const fileSymbols = useMemo(() => {
    if (!graph || !displayedFile) return [];
    const node = graph.nodes.find((n) => n.id === displayedFile);
    return node ? [...node.symbols].sort((a, b) => a.startLine - b.startLine) : [];
  }, [graph, displayedFile]);

  const filteredSymbols = useMemo(() => {
    const q = symbolQuery.trim().toLowerCase();
    if (!q) return fileSymbols;
    return fileSymbols.filter(
      (sym) => sym.name.toLowerCase().includes(q) || sym.kind.toLowerCase().includes(q)
    );
  }, [fileSymbols, symbolQuery]);

  const isVirtualized = tokenizedLines.length > VIRTUAL_THRESHOLD;
  const visibleStart = isVirtualized
    ? Math.max(0, Math.floor(Math.max(0, scrollState.scrollTop - CODE_TOP_PAD) / LINE_HEIGHT) - VIRTUAL_OVERSCAN)
    : 0;
  const visibleEnd = isVirtualized
    ? Math.min(
        tokenizedLines.length,
        Math.ceil((scrollState.scrollTop + Math.max(scrollState.height, 400)) / LINE_HEIGHT) +
          VIRTUAL_OVERSCAN
      )
    : tokenizedLines.length;
  const renderedLines = useMemo(
    () =>
      isVirtualized
        ? tokenizedLines.slice(visibleStart, visibleEnd)
        : tokenizedLines,
    [isVirtualized, tokenizedLines, visibleEnd, visibleStart]
  );

  useEffect(() => {
    if (!symbolOpen) return;
    function closeOutside(event: PointerEvent) {
      if (!symbolPicker.current?.contains(event.target as Node)) setSymbolOpen(false);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setSymbolOpen(false);
      symbolTrigger.current?.focus();
    }
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("keydown", dismiss);
    };
  }, [symbolOpen]);

  useEffect(() => {
    setSymbolOpen(false);
    setSelectionPrompt(null);
  }, [displayedFile, activeStep?.id]);

  useEffect(() => {
    const pane = reader.current;
    if (!pane) return;
    setScrollState({ scrollTop: pane.scrollTop, height: pane.clientHeight || 600 });
    const observer = new ResizeObserver(() => {
      setScrollState({ scrollTop: pane.scrollTop, height: pane.clientHeight || 600 });
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [fileContent, tokenizedLines.length]);

  useEffect(() => {
    if (!fileContent || !reader.current) return;
    const pane = reader.current;
    const changedFile = fileContent !== lastScrolledFile.current;
    lastScrolledFile.current = fileContent;
    if (!anchorLine) {
      if (changedFile) {
        pane.scrollTop = 0;
        setScrollState((prev) => ({ ...prev, scrollTop: 0 }));
      }
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isVirtualized) {
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (anchorLine - 1) * LINE_HEIGHT - pane.clientHeight * 0.34
      );
      pane.scrollTo({ top: targetTop, behavior: reduced ? "instant" : "smooth" });
      setScrollState((prev) => ({ ...prev, scrollTop: targetTop }));
      return;
    }
    if (!anchor.current) {
      if (changedFile) pane.scrollTop = 0;
      return;
    }
    const top =
      anchor.current.getBoundingClientRect().top -
      pane.getBoundingClientRect().top +
      pane.scrollTop;
    pane.scrollTo({
      top: Math.max(0, top - pane.clientHeight * 0.34),
      behavior: reduced ? "instant" : "smooth"
    });
  }, [fileContent, anchorLine, activeStep?.id, isVirtualized]);

  useEffect(() => {
    if (!activeTermTarget || !fileContent || !reader.current) return;
    if (fileContent.relPath !== activeTermTarget.file) return;
    const pane = reader.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (isVirtualized) {
      const targetTop = Math.max(
        0,
        CODE_TOP_PAD + (activeTermTarget.line - 1) * LINE_HEIGHT - pane.clientHeight * 0.34
      );
      pane.scrollTo({ top: targetTop, behavior: reduced ? "instant" : "smooth" });
      setScrollState((prev) => ({ ...prev, scrollTop: targetTop }));
      return;
    }
    const lineEl = pane.querySelector<HTMLElement>(`[data-line="${activeTermTarget.line}"]`);
    if (!lineEl) return;
    const top =
      lineEl.getBoundingClientRect().top -
      pane.getBoundingClientRect().top +
      pane.scrollTop;
    pane.scrollTo({
      top: Math.max(0, top - pane.clientHeight * 0.34),
      behavior: reduced ? "instant" : "smooth"
    });
  }, [
    activeTermTarget?.file,
    activeTermTarget?.line,
    activeTermTarget?.term,
    fileContent,
    isVirtualized
  ]);

  useEffect(() => {
    if (!selectionPrompt) return;
    function onDocSelectionChange() {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setSelectionPrompt(null);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setSelectionPrompt(null);
    }
    document.addEventListener("selectionchange", onDocSelectionChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("selectionchange", onDocSelectionChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selectionPrompt]);

  const inspectSelection = useCallback(() => {
    if (!onAskSelection || !displayedFile || !reader.current || !viewerRef.current) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionPrompt(null);
      return;
    }
    const selectedText = sel.toString().trim();
    if (!selectedText) {
      setSelectionPrompt(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (
      !reader.current.contains(range.startContainer) ||
      !reader.current.contains(range.endContainer)
    ) {
      setSelectionPrompt(null);
      return;
    }
    const lineA = findLineNumber(range.startContainer);
    const lineB = findLineNumber(range.endContainer);
    if (!lineA || !lineB) {
      setSelectionPrompt(null);
      return;
    }
    const startLine = Math.min(lineA, lineB);
    const endLine = Math.max(lineA, lineB);
    const rect = range.getBoundingClientRect();
    const hostRect = viewerRef.current.getBoundingClientRect();
    const midX = (rect.left + rect.right) / 2 - hostRect.left;
    const left = Math.max(12, Math.min(hostRect.width - 178, midX - 78));
    const aboveTop = rect.top - hostRect.top - 36;
    const top =
      aboveTop >= 52
        ? aboveTop
        : Math.min(hostRect.height - 44, rect.bottom - hostRect.top + 8);
    setSelectionPrompt({ startLine, endLine, selectedText, top, left });
  }, [displayedFile, onAskSelection]);

  useEffect(() => {
    setFocusSweepParity((v) => !v);
  }, [activeStep?.id, anchorLine, displayedFile]);

  const touchingSteps = useMemo(() => {
    if (!displayedFile || !session || isViewingStepPrimary) return [];
    return session.steps.flatMap((step, index) =>
      step.primaryFile === displayedFile ||
      step.targetFiles.includes(displayedFile) ||
      step.discoveredFiles?.some((d) => d.file === displayedFile) ||
      step.searchHits?.some((hit) => hit.file === displayedFile)
        ? [{ step, index }]
        : []
    );
  }, [displayedFile, session, isViewingStepPrimary]);

  const vscodeHref = fileContent
    ? `vscode://file/${fileContent.absPath
        .replace(/^\//, "")
        .split("/")
        .map(encodeURIComponent)
        .join("/")}:${anchorLine ?? 1}`
    : undefined;

  function selectFile(path: string) {
    onSelectFile(path);
    setPickerOpen(false);
    fileTrigger.current?.focus();
  }

  return (
    <section className="code-viewer" ref={viewerRef} aria-label="代码文件查看器">
      <div className="pane-header code-viewer-header">
        <div className="file-picker" ref={picker}>
          <button
            type="button"
            className="file-trigger"
            ref={fileTrigger}
            disabled={!files.length}
            title={displayedFile ?? "浏览工作区文件"}
            aria-label={displayedFile ? `浏览文件，当前 ${displayedFile}` : "浏览工作区文件"}
            aria-expanded={pickerOpen}
            aria-haspopup="dialog"
            onClick={() => {
              setQuery("");
              setPickerOpen(!pickerOpen);
            }}
          >
            <FileCode2 size={16} />
            {displayedFile ? (() => {
              const slashIdx = displayedFile.lastIndexOf("/");
              return slashIdx >= 0 ? (
                <span className="file-trigger-label input-mono">
                  <span className="file-trigger-dir">{displayedFile.slice(0, slashIdx + 1)}</span>
                  <span className="file-trigger-name">{displayedFile.slice(slashIdx + 1)}</span>
                </span>
              ) : (
                <span className="file-trigger-label input-mono">
                  <span className="file-trigger-name">{displayedFile}</span>
                </span>
              );
            })() : (
              <span className="file-trigger-label input-mono">
                <span className="file-trigger-name">代码文件</span>
              </span>
            )}
            {files.length > 0 && <ChevronDown size={13} />}
          </button>

          {pickerOpen && (
            <div className="file-picker-popover" role="dialog" aria-label="选择代码文件">
              <div className="file-picker-search-wrap">
                <input
                  className="input input-mono"
                  type="search"
                  placeholder={`搜索 ${files.length} 个文件…`}
                  aria-label="搜索文件路径"
                  autoFocus
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && matching[0]) selectFile(matching[0].relPath);
                  }}
                />
              </div>
              <div className="file-picker-list">
                {matching.slice(0, 200).map((file) => {
                  const role = discoveredRoles?.get(file.relPath);
                  return (
                    <button
                      type="button"
                      key={file.relPath}
                      aria-current={file.relPath === displayedFile || undefined}
                      title={file.relPath}
                      onClick={() => selectFile(file.relPath)}
                    >
                      <span className="file-picker-row">
                        <span className="file-picker-main">
                          {role && (
                            <i
                              className={`discovery-dot is-${role}`}
                              title={ROLE_LABELS[role]}
                              aria-hidden="true"
                            />
                          )}
                          <span className="file-picker-name">{file.name}</span>
                          {file.dir !== "." && (
                            <span className="file-picker-dir">{file.dir}</span>
                          )}
                        </span>
                        {file.isEntryPoint && <small className="file-picker-tag">入口</small>}
                      </span>
                    </button>
                  );
                })}
                {!matching.length && <p>没有匹配的文件。</p>}
              </div>
            </div>
          )}
        </div>

        <div className="code-viewer-actions">
          {isWideFocus && quickBridgeBookmark && displayedFile && (
            <button
              type="button"
              className="code-bridge-quick"
              onClick={() => onSelectFile(displayedFile, quickBridgeBookmark.line)}
              title={`滚动到关键接线 L${quickBridgeBookmark.line} · ${quickBridgeBookmark.snippet}`}
            >
              <span>关键接线 L{quickBridgeBookmark.line}</span>
              <span>→ #{quickBridgeBookmark.nextStepIndex + 1}</span>
            </button>
          )}
          {hasToolResult && onToggleToolResult && (
            <button
              type="button"
              className={`code-tool-toggle${toolResultOpen ? " active" : ""}`}
              onClick={onToggleToolResult}
              aria-pressed={Boolean(toolResultOpen)}
              title={toolResultOpen ? "收起工具结果区" : "显示当前步骤的工具结果区"}
            >
              工具结果
            </button>
          )}
          {targetRange && (
            <span className="code-range-badge" title="当前焦点行区间">
              L{targetRange.startLine}
              {targetRange.endLine > targetRange.startLine ? `–${targetRange.endLine}` : ""}
            </span>
          )}
          {(targetRange || hitLines.size > 0) && (
            <div className="focus-switch" role="group" aria-label="代码显示模式">
              <button type="button" aria-pressed={focusMode} onClick={() => setFocusMode(true)}>
                聚焦
              </button>
              <button type="button" aria-pressed={!focusMode} onClick={() => setFocusMode(false)}>
                全景
              </button>
            </div>
          )}
          {fileSymbols.length > 0 && displayedFile && (
            <div className="symbol-picker" ref={symbolPicker}>
              <button
                type="button"
                className={`symbol-trigger${symbolOpen ? " open" : ""}`}
                ref={symbolTrigger}
                aria-expanded={symbolOpen}
                aria-haspopup="dialog"
                title="查看当前文件符号大纲并跳转"
                onClick={() => {
                  setSymbolQuery("");
                  setSymbolOpen((v) => !v);
                }}
              >
                <Braces size={12} />
                <span>符号 ({fileSymbols.length})</span>
              </button>
              {symbolOpen && (
                <div className="symbol-popover" role="dialog" aria-label="文件符号大纲">
                  {fileSymbols.length > 6 && (
                    <input
                      className="input input-mono"
                      type="search"
                      placeholder="筛选函数 / 类 / 类型…"
                      autoFocus
                      value={symbolQuery}
                      onChange={(e) => setSymbolQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && filteredSymbols[0]) {
                          onSelectFile(displayedFile, filteredSymbols[0].startLine);
                          setSymbolOpen(false);
                        }
                      }}
                    />
                  )}
                  <div className="symbol-list">
                    {filteredSymbols.map((sym) => (
                      <button
                        key={`${sym.kind}:${sym.name}:${sym.startLine}`}
                        type="button"
                        className="symbol-row"
                        onClick={() => {
                          onSelectFile(displayedFile, sym.startLine);
                          setSymbolOpen(false);
                        }}
                      >
                        <span className={`symbol-kind is-${sym.kind}`}>
                          {SYMBOL_KIND_SHORT[sym.kind]}
                        </span>
                        <span className="symbol-name">{sym.name}</span>
                        <span className="symbol-ln">L{sym.startLine}</span>
                      </button>
                    ))}
                    {!filteredSymbols.length && (
                      <div className="symbol-empty">没有匹配的符号</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
          {displayedFile && onSendToNarrator && (
            <button
              type="button"
              className="code-external"
              onClick={() =>
                onSendToNarrator({
                  relPath: displayedFile,
                  text: fileContent?.content
                })
              }
              title="将左侧当前文件放入右侧拆解对话附件"
              aria-label="放入拆解对话"
            >
              <Paperclip size={12} />
              <span>放入拆解</span>
            </button>
          )}
          {vscodeHref && (
            <a
              className="code-external"
              href={vscodeHref}
              title="在 VS Code 中打开对应行"
              aria-label="在 VS Code 中打开"
            >
              <ExternalLink size={12} />
              <span>VS Code</span>
            </a>
          )}
        </div>
      </div>

      {sortedHitLines.length > 0 && displayedFile && (
        <div className="code-hit-bar" role="region" aria-label="文件内搜索命中导航">
          <div className="code-hit-info">
            <Search size={13} />
            <span className="code-hit-count">
              {sortedHitLines.length > 1
                ? `搜索命中 ${activeHitIndex + 1} / ${sortedHitLines.length}`
                : "本文件命中 1 处"}
            </span>
            {searchQuery && (
              <mark className="code-hit-query" title={`搜索关键词：${searchQuery}`}>
                {searchQuery}
              </mark>
            )}
            {activeHitLine !== undefined && (
              <span className="code-hit-ln-badge">L{activeHitLine}</span>
            )}
          </div>
          {sortedHitLines.length > 1 && (
            <div className="code-hit-nav" role="group" aria-label="切换命中行">
              <button
                type="button"
                className="code-hit-btn"
                onClick={() => jumpToHitOffset(-1)}
                title="跳转到上一处命中"
              >
                <ChevronUp size={13} />
                <span>上一处</span>
              </button>
              <button
                type="button"
                className="code-hit-btn"
                onClick={() => jumpToHitOffset(1)}
                title="跳转到下一处命中"
              >
                <span>下一处</span>
                <ChevronDown size={13} />
              </button>
            </div>
          )}
        </div>
      )}

      {isInspectingOtherFile && activeStep?.primaryFile && (
        <div className="code-return">
          <button type="button" className="btn btn-sm" onClick={onResetToStepFile}>
            <CornerUpLeft size={12} />
            回到第 #{activeStep.index + 1} 步 · {basename(activeStep.primaryFile)}
          </button>
        </div>
      )}

      {isViewingStepPrimary && activeStep?.narrator.focusHint && (
        <div className="code-callout">
          <Lightbulb size={14} />
          <span>{activeStep.narrator.focusHint}</span>
        </div>
      )}

      {loadingFile ? (
        <div className="code-placeholder" role="status">
          正在读取源码…
        </div>
      ) : !fileContent || !tokenizedLines.length ? (
        <div className="code-placeholder">
          {displayedFile
            ? fileContent
              ? "此文件为空。"
              : "无法读取此文件。"
            : graph
              ? "当前仓库没有可显示的代码文件。"
              : "选择一个本地仓库以查看代码。"}
        </div>
      ) : (
        <div
          className={`code-scroll${isWideFocus ? " is-wide-focus" : ""}`}
          ref={reader}
          tabIndex={0}
          aria-label={`源码 ${displayedFile}`}
          onScroll={(e) => {
            if (selectionPrompt) setSelectionPrompt(null);
            if (!isVirtualized) return;
            const target = e.currentTarget;
            setScrollState({ scrollTop: target.scrollTop, height: target.clientHeight || 600 });
          }}
          onMouseUp={inspectSelection}
          onKeyUp={inspectSelection}
        >
          {isVirtualized && visibleStart > 0 && (
            <div style={{ height: visibleStart * LINE_HEIGHT }} aria-hidden="true" />
          )}
          {renderedLines.map((tokens, idx) => {
            const ln = visibleStart + idx + 1;
            const inFocus =
              targetRange !== undefined &&
              ln >= targetRange.startLine &&
              ln <= targetRange.endLine;
            const focusStart = inFocus && ln === targetRange!.startLine;
            const focusEnd = inFocus && ln === targetRange!.endLine;
            const isHit = hitLines.has(ln);
            const isActiveHit = isHit && ln === activeHitLine;
            const bridgeBookmark = bridgeBookmarkByLine.get(ln);
            const hoverStart = activeTermTarget?.line;
            const hoverEnd = activeTermTarget?.endLine ?? activeTermTarget?.line;
            const inHoverRange =
              hoverStart !== undefined &&
              hoverEnd !== undefined &&
              ln >= hoverStart &&
              ln <= hoverEnd;
            const isHoverTargetLine = hoverStart !== undefined && ln === hoverStart;
            const inHoverContext =
              hoverStart !== undefined &&
              hoverEnd !== undefined &&
              ln >= hoverStart - 2 &&
              ln <= hoverEnd + 2;
            const dim =
              focusMode &&
              anchorLine !== undefined &&
              !inFocus &&
              !isHit &&
              !bridgeBookmark &&
              !inHoverContext &&
              Math.abs(ln - anchorLine) > 4;
            const sweepClass = inFocus
              ? focusSweepParity
                ? "sweep-a"
                : "sweep-b"
              : "";
            const hoverHighlighted =
              tokens.length > 0 && inHoverRange && activeTermTarget?.term
                ? highlightSyntaxTokens(tokens, activeTermTarget.term, false, true)
                : null;
            const hasHoverWordMatch = Boolean(hoverHighlighted?.some((tok) => tok.match));
            const searchHighlighted =
              !hasHoverWordMatch &&
              tokens.length > 0 &&
              searchQuery &&
              (isHit || allowSecondaryInlineMatch)
                ? highlightSyntaxTokens(
                    tokens,
                    searchQuery,
                    isHit ? searchContext.allowWhitespaceFallback : false
                  )
                : null;

            return (
              <div
                key={ln}
                data-line={ln}
                ref={ln === anchorLine ? anchor : undefined}
                className={`code-line${inFocus ? " focus" : ""}${
                  focusStart ? " focus-start" : ""
                }${focusEnd ? " focus-end" : ""}${sweepClass ? ` ${sweepClass}` : ""}${
                  isHit ? " hit-line" : ""
                }${isActiveHit ? " hit-active" : ""}${inHoverRange ? " hover-range" : ""}${
                  isHoverTargetLine ? " hover-target" : ""
                }${bridgeBookmark ? " bridge-line" : ""}${dim ? " dim" : ""}`}
              >
                <span className="code-ln" aria-hidden="true">
                  {ln}
                </span>
                {bridgeBookmark && (
                  <button
                    type="button"
                    className="code-bridge-pill"
                    onClick={() => onSelectStep(bridgeBookmark.nextStepIndex)}
                    title={`关键接线 · 引出 #${bridgeBookmark.nextStepIndex + 1} ${bridgeBookmark.nextLabel}\n${bridgeBookmark.snippet}`}
                    aria-label={`关键接线，跳转到第 ${bridgeBookmark.nextStepIndex + 1} 步`}
                  >
                    → #{bridgeBookmark.nextStepIndex + 1}
                  </button>
                )}
                <span className="code-src">
                  {tokens.length === 0
                    ? " "
                    : hasHoverWordMatch && hoverHighlighted
                      ? hoverHighlighted.map((tok, tokIdx) =>
                          tok.match ? (
                            <mark key={tokIdx} className="code-hover-mark">
                              {tok.text}
                            </mark>
                          ) : tok.kind === "plain" ? (
                            tok.text
                          ) : (
                            <span key={tokIdx} className={`tok-${tok.kind}`}>
                              {tok.text}
                            </span>
                          )
                        )
                      : searchHighlighted
                        ? searchHighlighted.map((tok, tokIdx) =>
                            tok.match ? (
                              <mark
                                key={tokIdx}
                                className={`code-match-mark${
                                  isActiveHit || inFocus
                                    ? " is-active"
                                    : isHit
                                      ? ""
                                      : " is-secondary"
                                }`}
                              >
                                {tok.text}
                              </mark>
                            ) : tok.kind === "plain" ? (
                              tok.text
                            ) : (
                              <span key={tokIdx} className={`tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            )
                          )
                        : tokens.map((tok, tokIdx) =>
                            tok.kind === "plain" ? (
                              tok.text
                            ) : (
                              <span key={tokIdx} className={`tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            )
                          )}
                </span>
              </div>
            );
          })}
          {isVirtualized && visibleEnd < tokenizedLines.length && (
            <div
              style={{ height: (tokenizedLines.length - visibleEnd) * LINE_HEIGHT }}
              aria-hidden="true"
            />
          )}
        </div>
      )}

      {selectionPrompt && displayedFile && (onAskSelection || onSendToNarrator) && (
        <div
          className="code-selection-actions"
          style={{ top: selectionPrompt.top, left: selectionPrompt.left }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {onAskSelection && (
            <button
              type="button"
              className="code-selection-ask-pill"
              onClick={() => {
                onAskSelection({
                  relPath: displayedFile,
                  startLine: selectionPrompt.startLine,
                  endLine: selectionPrompt.endLine,
                  selectedText: selectionPrompt.selectedText
                });
                setSelectionPrompt(null);
                window.getSelection()?.removeAllRanges();
              }}
            >
              <Sparkles size={12} />
              <span>
                问拆解助手 L{selectionPrompt.startLine}
                {selectionPrompt.endLine > selectionPrompt.startLine
                  ? `–${selectionPrompt.endLine}`
                  : ""}
              </span>
            </button>
          )}
          {onSendToNarrator && (
            <button
              type="button"
              className="code-selection-ask-pill is-secondary"
              onClick={() => {
                onSendToNarrator({
                  relPath: displayedFile,
                  startLine: selectionPrompt.startLine,
                  endLine: selectionPrompt.endLine,
                  text: selectionPrompt.selectedText
                });
                setSelectionPrompt(null);
                window.getSelection()?.removeAllRanges();
              }}
              title="仅将该选区加入拆解对话输入框附件，稍后再补充问题"
            >
              <Paperclip size={12} />
              <span>
                放入拆解 L{selectionPrompt.startLine}
                {selectionPrompt.endLine > selectionPrompt.startLine
                  ? `–${selectionPrompt.endLine}`
                  : ""}
              </span>
            </button>
          )}
        </div>
      )}

      {touchingSteps.length > 0 && (
        <div className="code-step-links" role="group" aria-label="触及此文件的步骤">
          <span>相关步骤</span>
          {touchingSteps.map(({ step, index }) => (
            <button
              key={step.id}
              type="button"
              className="btn btn-sm"
              title={step.narrator.title}
              aria-label={`跳转到第 ${index + 1} 步`}
              aria-current={index === session?.activeStepIndex ? "step" : undefined}
              onClick={() => onSelectStep(index)}
            >
              #{index + 1}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
