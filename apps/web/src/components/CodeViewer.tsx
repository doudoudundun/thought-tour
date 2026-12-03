import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, CornerUpLeft, ExternalLink, FileCode2, Lightbulb } from "lucide-react";
import type {
  CodeGraph,
  FileContentResponse,
  LanguageKind,
  TourSession,
  TourStep,
  WorkspaceFileEntry
} from "@thought-tour/shared";
import type { ExplorationNodeKind } from "../lib/explorationGraph.js";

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
  onSelectFile: (path: string) => void;
  onResetToStepFile: () => void;
  onSelectStep: (index: number) => void;
}

const KEYWORDS = new Set([
  "import",
  "from",
  "export",
  "default",
  "async",
  "await",
  "function",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "elif",
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "except",
  "finally",
  "throw",
  "raise",
  "new",
  "class",
  "interface",
  "type",
  "extends",
  "implements",
  "def",
  "True",
  "False",
  "None",
  "true",
  "false",
  "null",
  "undefined",
  "func",
  "package",
  "struct",
  "defer",
  "go",
  "select",
  "chan"
]);

const ROLE_LABELS: Record<FileDiscoveryState, string> = {
  active: "当前焦点",
  visited: "已访问",
  edited: "已编辑/待改",
  candidate: "搜索线索",
  dependency: "关联依赖",
  blast: "影响范围"
};

function highlightTokens(text: string): ReactNode {
  const tokens = text.split(/(\s+|[(){}[\].,:;=<>\-+*/!&|?]+|"[^"]*"|'[^']*'|`[^`]*`)/g);
  return tokens.map((tok, i) => {
    if (!tok) return null;
    if (
      (tok.startsWith('"') && tok.endsWith('"')) ||
      (tok.startsWith("'") && tok.endsWith("'")) ||
      (tok.startsWith("`") && tok.endsWith("`"))
    ) {
      return (
        <span key={i} className="tok-str">
          {tok}
        </span>
      );
    }
    if (KEYWORDS.has(tok)) {
      return (
        <span key={i} className="tok-kw">
          {tok}
        </span>
      );
    }
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      return (
        <span key={i} className="tok-num">
          {tok}
        </span>
      );
    }
    return <span key={i}>{tok}</span>;
  });
}

function highlightLine(line: string, language?: LanguageKind): ReactNode {
  if (!line) return " ";
  const trimmed = line.trimStart();

  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("* ") ||
    trimmed === "*/" ||
    trimmed.startsWith("<!--") ||
    (language !== "markdown" && language !== "css" && trimmed.startsWith("#"))
  ) {
    return <span className="tok-com">{line}</span>;
  }

  if (language === "yaml" || language === "json") {
    const kv = /^(\s*(?:"[^"]+"|[A-Za-z0-9_.-]+)\s*:\s*)(.*)$/.exec(line);
    if (kv) {
      return (
        <>
          <span className="tok-key">{kv[1]}</span>
          {highlightTokens(kv[2])}
        </>
      );
    }
  }

  if (language === "css") {
    const prop = /^(\s*[a-zA-Z-]+\s*:\s*)(.*)$/.exec(line);
    if (prop) {
      return (
        <>
          <span className="tok-key">{prop[1]}</span>
          {highlightTokens(prop[2])}
        </>
      );
    }
  }

  if (language === "markdown" && /^#{1,6}\s/.test(trimmed)) {
    return <span className="tok-kw">{line}</span>;
  }

  if (language === "html" && /^<\/?[a-zA-Z]/.test(trimmed)) {
    const tagMatch = /^(\s*<\/?[a-zA-Z0-9:-]+)(.*)$/.exec(line);
    if (tagMatch) {
      return (
        <>
          <span className="tok-kw">{tagMatch[1]}</span>
          {highlightTokens(tagMatch[2])}
        </>
      );
    }
  }

  return highlightTokens(line);
}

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
  onSelectFile,
  onResetToStepFile,
  onSelectStep
}: CodeViewerProps) {
  const [focusMode, setFocusMode] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const picker = useRef<HTMLDivElement>(null);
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

  const hitLines = useMemo(() => {
    const set = new Set<number>();
    for (const hit of activeStep?.searchHits ?? []) {
      if (hit.file === displayedFile && hit.line) set.add(hit.line);
    }
    return set;
  }, [activeStep?.searchHits, displayedFile]);

  const anchorLine = targetRange?.startLine ?? hitLines.values().next().value;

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

  useEffect(() => {
    if (!fileContent || !reader.current) return;
    const pane = reader.current;
    const changedFile = fileContent !== lastScrolledFile.current;
    lastScrolledFile.current = fileContent;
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
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth"
    });
  }, [fileContent, anchorLine, activeStep?.id]);

  const lines = useMemo(() => {
    if (!fileContent?.content) return [];
    const lang = fileContent.language;
    return fileContent.content.split(/\r?\n/).map((line) => highlightLine(line, lang));
  }, [fileContent]);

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
    <section className="code-viewer" aria-label="代码文件查看器">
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
            <span className="input-mono">{displayedFile ?? "代码文件"}</span>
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
      ) : !fileContent || !lines.length ? (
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
        <div className="code-scroll" ref={reader} tabIndex={0} aria-label={`源码 ${displayedFile}`}>
          {lines.map((line, idx) => {
            const ln = idx + 1;
            const inFocus =
              targetRange !== undefined &&
              ln >= targetRange.startLine &&
              ln <= targetRange.endLine;
            const isHit = hitLines.has(ln);
            const dim =
              focusMode &&
              anchorLine !== undefined &&
              !inFocus &&
              !isHit &&
              Math.abs(ln - anchorLine) > 4;

            return (
              <div
                key={ln}
                ref={ln === anchorLine ? anchor : undefined}
                className={`code-line ${inFocus ? "focus" : ""} ${
                  isHit ? "hit-line" : ""
                } ${dim ? "dim" : ""}`}
              >
                <span className="code-ln" aria-hidden="true">
                  {ln}
                </span>
                <span className="code-src">{line}</span>
              </div>
            );
          })}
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
