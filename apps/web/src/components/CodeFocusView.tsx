import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Code2, ExternalLink, Eye, Lightbulb, RotateCcw } from "lucide-react";
import type { FileContentResponse, TourStep } from "@thought-tour/shared";

interface CodeFocusViewProps {
  activeStep: TourStep | null;
  fileContent: FileContentResponse | null;
  loadingFile: boolean;
  inspectedFilePath: string | null;
  inspectedLine: number | null;
  onResetToStepFile: () => void;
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

export function CodeFocusView({
  activeStep,
  fileContent,
  loadingFile,
  inspectedFilePath,
  inspectedLine,
  onResetToStepFile
}: CodeFocusViewProps) {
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
    focusLineRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [fileContent?.relPath, targetRange?.startLine, activeStep?.id]);

  const lines = useMemo(() => {
    if (!fileContent) return [];
    return fileContent.content.split(/\r?\n/);
  }, [fileContent]);

  const vscodeHref = fileContent
    ? `vscode://file${fileContent.absPath.startsWith("/") ? "" : "/"}${encodeURI(
        fileContent.absPath
      )}:${targetRange?.startLine ?? 1}`
    : undefined;

  const anchorLine = targetRange?.startLine ?? 1;

  return (
    <section className="panel column-panel" aria-label="聚焦代码视图">
      <div className="column-header">
        <div className="column-title" style={{ minWidth: 0, flex: 1 }}>
          <Code2 size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <span
            className="input-mono"
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap"
            }}
            title={fileContent?.relPath}
          >
            {fileContent?.relPath ?? "未选择代码文件"}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {!isViewingStepPrimary && activeStep?.primaryFile && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onResetToStepFile}
              title="回到当前步骤聚焦文件"
            >
              <RotateCcw size={12} />
              回到步骤文件
            </button>
          )}

          {targetRange && (
            <span className="badge badge-accent">
              第 {targetRange.startLine}–{targetRange.endLine} 行
            </span>
          )}

          <button
            type="button"
            className={`btn btn-sm ${focusMode ? "btn-primary" : ""}`}
            onClick={() => setFocusMode((v) => !v)}
            title="开启时仅突出聚焦行，弱化其余上下文代码"
          >
            <Eye size={12} />
            {focusMode ? "聚焦中" : "全景"}
          </button>

          {vscodeHref && (
            <a
              className="btn btn-sm"
              href={vscodeHref}
              style={{ textDecoration: "none" }}
              title="通过 vscode:// 协议跳转到本地 VS Code 对应行"
            >
              <ExternalLink size={12} />
              VS Code 打开
            </a>
          )}
        </div>
      </div>

      {isViewingStepPrimary && activeStep?.narrator?.focusHint && (
        <div className="code-callout">
          <Lightbulb size={15} style={{ color: "var(--amber)", flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>重点阅读提示：</strong>
            {activeStep.narrator.focusHint}
          </div>
        </div>
      )}

      {loadingFile ? (
        <div className="empty-state">正在读取源码…</div>
      ) : !fileContent ? (
        <div className="empty-state">
          <Code2 size={28} style={{ color: "var(--text-dim)" }} />
          <div>点击结构图节点或执行导读步骤，代码将自动定位到这里并高亮核心行。</div>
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
    </section>
  );
}
