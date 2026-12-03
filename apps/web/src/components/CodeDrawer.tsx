import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Code2, ExternalLink, Eye, Lightbulb, RotateCcw, X } from "lucide-react";
import type { FileContentResponse, TourSession, TourStep } from "@thought-tour/shared";

interface CodeDrawerProps {
  open: boolean;
  session: TourSession | null;
  activeStep: TourStep | null;
  fileContent: FileContentResponse | null;
  loadingFile: boolean;
  inspectedFilePath: string | null;
  inspectedLine: number | null;
  onClose: () => void;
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
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "throw",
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
  "func",
  "package",
  "struct"
]);

function highlightLine(line: string): ReactNode {
  if (!line) return " ";
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
    return <span className="tok-com">{line}</span>;
  }

  const tokens = line.split(/(\s+|[(){}[\].,:;=<>\-+*/!&|?]+|"[^"]*"|'[^']*'|`[^`]*`)/g);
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

export function CodeDrawer({
  open,
  session,
  activeStep,
  fileContent,
  loadingFile,
  inspectedFilePath,
  inspectedLine,
  onClose,
  onResetToStepFile,
  onSelectStep
}: CodeDrawerProps) {
  const [focusMode, setFocusMode] = useState(true);
  const focusLineRef = useRef<HTMLDivElement | null>(null);

  const isViewingStepPrimary =
    !inspectedFilePath || inspectedFilePath === activeStep?.primaryFile;

  const targetRange = useMemo(() => {
    if (inspectedLine) {
      return { startLine: Math.max(1, inspectedLine - 2), endLine: inspectedLine + 6 };
    }
    if (isViewingStepPrimary && activeStep?.focusRange) {
      return activeStep.focusRange;
    }
    return null;
  }, [activeStep?.focusRange, inspectedLine, isViewingStepPrimary]);

  const hitLines = useMemo(() => {
    const set = new Set<number>();
    if (!fileContent || !activeStep?.searchHits) return set;
    for (const hit of activeStep.searchHits) {
      if (hit.file === fileContent.relPath && hit.line) {
        set.add(hit.line);
      }
    }
    return set;
  }, [activeStep?.searchHits, fileContent]);

  useEffect(() => {
    if (!open) return;
    focusLineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [open, fileContent?.relPath, targetRange?.startLine, activeStep?.id]);

  const lines = useMemo(() => {
    if (!fileContent) return [];
    return fileContent.content.split(/\r?\n/);
  }, [fileContent]);

  const displayedRelPath = fileContent?.relPath ?? inspectedFilePath ?? activeStep?.primaryFile;

  const touchingSteps = useMemo(() => {
    if (!displayedRelPath || !session) return [];
    return session.steps
      .map((s, idx) => ({ s, idx }))
      .filter(
        ({ s }) =>
          s.primaryFile === displayedRelPath || s.targetFiles.includes(displayedRelPath)
      );
  }, [displayedRelPath, session]);

  if (!open) return null;

  const vscodeHref = fileContent
    ? `vscode://file${fileContent.absPath.startsWith("/") ? "" : "/"}${encodeURI(
        fileContent.absPath
      )}:${targetRange?.startLine ?? 1}`
    : undefined;

  const anchorLine = targetRange?.startLine ?? 1;

  return (
    <aside className="code-drawer" aria-label="聚焦代码抽屉">
      <div className="code-drawer-header">
        <div className="code-drawer-title">
          <Code2 size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span
            className="input-mono"
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap"
            }}
            title={displayedRelPath}
          >
            {displayedRelPath ?? "未选择代码文件"}
          </span>
          {targetRange && (
            <span className="badge badge-accent">
              L{targetRange.startLine}–{targetRange.endLine}
            </span>
          )}
        </div>

        <div className="code-drawer-actions">
          {!isViewingStepPrimary && activeStep?.primaryFile && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onResetToStepFile}
              title="回到当前步骤聚焦文件"
            >
              <RotateCcw size={12} />
              回步骤文件
            </button>
          )}

          <button
            type="button"
            className={`btn btn-sm ${focusMode ? "btn-primary" : ""}`}
            onClick={() => setFocusMode((v) => !v)}
            title="开启时弱化非聚焦上下文行"
          >
            <Eye size={12} />
            {focusMode ? "聚焦" : "全景"}
          </button>

          {vscodeHref && (
            <a
              className="btn btn-sm"
              href={vscodeHref}
              style={{ textDecoration: "none" }}
              title="在 VS Code 中打开对应行"
            >
              <ExternalLink size={12} />
              VS Code
            </a>
          )}

          <button
            type="button"
            className="btn-icon"
            onClick={onClose}
            title="收起代码抽屉 (Esc)"
            aria-label="收起代码抽屉"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {isViewingStepPrimary && activeStep?.narrator?.focusHint && (
        <div className="code-callout">
          <Lightbulb size={14} style={{ color: "var(--amber)", flexShrink: 0, marginTop: 2 }} />
          <div>{activeStep.narrator.focusHint}</div>
        </div>
      )}

      {loadingFile ? (
        <div className="empty-state">正在读取源码…</div>
      ) : !fileContent ? (
        <div className="empty-state">
          <Code2 size={26} style={{ color: "var(--text-dim)" }} />
          <div>点击结构图节点或推进步骤即可在此高亮查看源码。</div>
        </div>
      ) : (
        <div className="code-scroll">
          {lines.map((lineText, idx) => {
            const ln = idx + 1;
            const inFocus =
              targetRange !== null &&
              ln >= targetRange.startLine &&
              ln <= targetRange.endLine;
            const isHit = hitLines.has(ln);
            const dim = focusMode && targetRange !== null && !inFocus && !isHit;
            const isAnchor = targetRange !== null && ln === anchorLine;

            return (
              <div
                key={ln}
                ref={isAnchor ? focusLineRef : undefined}
                className={`code-line ${inFocus ? "focus" : ""} ${
                  isHit ? "hit-line" : ""
                } ${dim ? "dim" : ""}`}
              >
                <span className="code-ln">{ln}</span>
                <span className="code-src">{highlightLine(lineText)}</span>
                {isAnchor && isViewingStepPrimary && activeStep?.narrator?.title && (
                  <span className="code-inline-note">
                    💡 {activeStep.narrator.title}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {touchingSteps.length > 0 && (
        <div className="code-drawer-footer">
          <span>触及此文件的步骤：</span>
          {touchingSteps.slice(0, 6).map(({ s, idx }) => (
            <button
              key={s.id}
              type="button"
              className={`btn btn-sm ${
                session && idx === session.activeStepIndex ? "btn-primary" : ""
              }`}
              onClick={() => onSelectStep(idx)}
            >
              #{idx + 1}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}
