import { useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink, FileCode2 } from "lucide-react";
import type { LanguageKind } from "@thought-tour/shared";
import {
  parseChatMarkdown,
  type ChatMdBlock,
  type ChatMdInline
} from "../lib/chatMarkdown.js";
import { tokenizeDocumentCached } from "../lib/syntaxHighlight.js";

function CodeFenceBlock({
  code,
  language,
  rawLang,
  closed
}: {
  code: string;
  language: LanguageKind;
  rawLang: string;
  closed: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const lines = tokenizeDocumentCached(code, language);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div className="chat-code-block">
      <div className="chat-code-head">
        <span className="chat-code-lang">
          {rawLang}
          {!closed && <span className="chat-code-streaming">· 输出中</span>}
        </span>
        <button
          type="button"
          className="chat-code-copy"
          onClick={() => void handleCopy()}
          title="复制代码"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="chat-code-pre">
        <code>
          {lines.map((tokens, idx) => (
            <div key={idx} className="chat-code-line">
              {tokens.length === 0
                ? " "
                : tokens.map((tok, tokIdx) =>
                    tok.kind === "plain" ? (
                      tok.text
                    ) : (
                      <span key={tokIdx} className={`tok-${tok.kind}`}>
                        {tok.text}
                      </span>
                    )
                  )}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

function renderInlines(
  inlines: ChatMdInline[],
  onInspectFile: (relPath: string, line?: number) => void,
  onSelectStep: (stepIndex: number) => void
): ReactNode {
  return inlines.map((item, idx) => {
    switch (item.type) {
      case "bold":
        return <strong key={idx}>{renderInlines(item.children, onInspectFile, onSelectStep)}</strong>;
      case "italic":
        return <em key={idx}>{renderInlines(item.children, onInspectFile, onSelectStep)}</em>;
      case "strike":
        return <del key={idx}>{renderInlines(item.children, onInspectFile, onSelectStep)}</del>;
      case "code":
        return (
          <code key={idx} className="chat-inline-code">
            {item.text}
          </code>
        );
      case "link":
        return (
          <a
            key={idx}
            className="chat-external-link"
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            title={item.url}
          >
            <span>{item.label}</span>
            <ExternalLink size={10} />
          </a>
        );
      case "fileRef":
        return (
          <button
            key={idx}
            type="button"
            className={`chat-file-link${item.inCode ? " is-code" : ""}`}
            onClick={() => onInspectFile(item.relPath, item.line)}
            title={`跳转到 ${item.relPath}${item.line ? `:${item.line}` : ""}`}
          >
            <FileCode2 size={11} />
            <span>{item.label}</span>
          </button>
        );
      case "stepRef":
        return (
          <button
            key={idx}
            type="button"
            className="chat-step-ref"
            onClick={() => onSelectStep(item.stepIndex)}
            title={`跳转到第 ${item.stepIndex + 1} 步`}
          >
            {item.label}
          </button>
        );
      default:
        return <span key={idx}>{item.text}</span>;
    }
  });
}

function renderMarkdownBlocks(
  blocks: ChatMdBlock[],
  streaming: boolean,
  onInspectFile: (relPath: string, line?: number) => void,
  onSelectStep: (stepIndex: number) => void
): ReactNode {
  return blocks.map((block, i) => {
    const isLastText = streaming && i === blocks.length - 1 && block.type !== "code";
    const caret = isLastText ? <span className="chat-stream-caret" aria-hidden="true" /> : null;
    switch (block.type) {
      case "heading":
        return (
          <div key={i} className={`chat-md-h is-h${block.level}`}>
            {renderInlines(block.inlines, onInspectFile, onSelectStep)}
            {caret}
          </div>
        );
      case "code":
        return (
          <CodeFenceBlock
            key={i}
            code={block.code}
            language={block.language}
            rawLang={block.rawLang}
            closed={block.closed}
          />
        );
      case "blockquote":
        return (
          <blockquote key={i} className="chat-md-quote">
            {renderMarkdownBlocks(block.blocks, false, onInspectFile, onSelectStep)}
            {caret}
          </blockquote>
        );
      case "table":
        return (
          <div key={i} className="chat-md-table-wrap">
            <table className="chat-md-table">
              <thead>
                <tr>
                  {block.headers.map((cell, cIdx) => (
                    <th key={cIdx} style={{ textAlign: block.alignments[cIdx] ?? "left" }}>
                      {renderInlines(cell, onInspectFile, onSelectStep)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => (
                      <td key={cIdx} style={{ textAlign: block.alignments[cIdx] ?? "left" }}>
                        {renderInlines(cell, onInspectFile, onSelectStep)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {caret}
          </div>
        );
      case "bullet":
        return (
          <div
            key={i}
            className="chat-md-bullet"
            style={block.indent ? { marginLeft: block.indent * 14 } : undefined}
          >
            {block.checked !== undefined ? (
              <span
                className={`chat-md-check${block.checked ? " is-checked" : ""}`}
                aria-label={block.checked ? "已完成" : "待完成"}
              >
                {block.checked ? <Check size={9} /> : null}
              </span>
            ) : (
              <span aria-hidden="true">·</span>
            )}
            <span>
              {renderInlines(block.inlines, onInspectFile, onSelectStep)}
              {caret}
            </span>
          </div>
        );
      case "numbered":
        return (
          <div
            key={i}
            className="chat-md-bullet"
            style={block.indent ? { marginLeft: block.indent * 14 } : undefined}
          >
            <span className="chat-md-num">{block.num}</span>
            <span>
              {renderInlines(block.inlines, onInspectFile, onSelectStep)}
              {caret}
            </span>
          </div>
        );
      case "hr":
        return <hr key={i} className="chat-md-hr" />;
      default:
        return (
          <p key={i} className="chat-md-p">
            {renderInlines(block.inlines, onInspectFile, onSelectStep)}
            {caret}
          </p>
        );
    }
  });
}

export function ChatMarkdownBody({
  content,
  streaming,
  knownFiles,
  repoRoot,
  stepCount,
  onInspectFile,
  onSelectStep
}: {
  content: string;
  streaming?: boolean;
  knownFiles?: ReadonlySet<string>;
  repoRoot?: string;
  stepCount: number;
  onInspectFile: (relPath: string, line?: number) => void;
  onSelectStep: (stepIndex: number) => void;
}) {
  const blocks = parseChatMarkdown(content, { knownFiles, stepCount, repoRoot });
  return (
    <div className="chat-md">
      {renderMarkdownBlocks(blocks, Boolean(streaming), onInspectFile, onSelectStep)}
    </div>
  );
}
