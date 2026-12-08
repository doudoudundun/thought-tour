import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode
} from "react";
import {
  ArrowDown,
  Brain,
  Check,
  ChevronRight,
  Columns2,
  Compass,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FilePlus,
  FileUp,
  FolderSearch,
  ImagePlus,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  Rows2,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  Wrench,
  X
} from "lucide-react";
import type {
  ChatAttachment,
  ChatChannel,
  ChatMessage,
  DissectionSkillSummary,
  LanguageKind,
  SessionDossier,
  TourSession,
  TourStep,
  WorkspaceFileEntry
} from "@thought-tour/shared";
import {
  createCodeAttachment,
  formatAttachmentSize,
  MAX_CHAT_ATTACHMENTS,
  readBrowserFilesAsAttachments
} from "../lib/chatAttachments.js";
import { useSmartAutoScroll } from "../lib/chatAutoScroll.js";
import { parseChatMarkdown, type ChatMdBlock, type ChatMdInline } from "../lib/chatMarkdown.js";
import { downloadTourMarkdown } from "../lib/exportTour.js";
import { tokenizeDocumentCached } from "../lib/syntaxHighlight.js";

export type ChatLayoutMode = "tabs" | "split";

interface ChatPanelProps {
  open: boolean;
  docked?: boolean;
  mode: ChatLayoutMode;
  activeTab: ChatChannel;
  focusTrigger: number;
  session: TourSession | null;
  activeStep: TourStep | null;
  displayedFile: string | null;
  inspectedLine: number | null;
  knownFiles?: ReadonlySet<string>;
  workspaceFiles?: WorkspaceFileEntry[];
  isVsCodeEmbed?: boolean;
  hasGraph: boolean;
  actorModelName?: string;
  narratorModelName?: string;
  skills: DissectionSkillSummary[];
  runningTask: boolean;
  sendingActor: boolean;
  sendingNarrator: boolean;
  pendingNarratorQuestion: string | null;
  analyzingDossier: boolean;
  actorAttachments?: readonly ChatAttachment[];
  narratorAttachments?: readonly ChatAttachment[];
  onChangeMode: (mode: ChatLayoutMode) => void;
  onChangeTab: (tab: ChatChannel) => void;
  onDockAsPane?: () => void;
  onClose: () => void;
  onSendActor: (message: string, reset?: boolean, attachments?: ChatAttachment[]) => Promise<void>;
  onStopActor: () => Promise<void>;
  onSendNarrator: (message: string, skillId: string, attachments?: ChatAttachment[]) => Promise<void>;
  onAnalyzeSession: (skillId: string, forceLlm?: boolean) => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onResetSession: () => Promise<void>;
  onOpenHandoffDrawer?: () => void;
  onAddAttachments?: (target: ChatChannel, incoming: readonly ChatAttachment[]) => void;
  onRemoveAttachment?: (target: ChatChannel, attachmentId: string) => void;
  onSendLeftToNarrator?: () => void;
  onRequestVsCodePick?: (target: ChatChannel, kind: "image" | "file" | "any") => boolean;
}

function basename(path?: string | null): string {
  if (!path) return "";
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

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

function StreamingThinkingBox({ reasoning }: { reasoning: string }) {
  const scroll = useSmartAutoScroll<HTMLPreElement>({ contentKey: reasoning.length });

  return (
    <div className="chat-stream-thinking">
      <div className="chat-stream-thinking-head">
        <Brain size={11} />
        <span>实时思维链</span>
      </div>
      <pre
        ref={scroll.scrollRef}
        onScroll={scroll.onScroll}
        onWheel={scroll.onWheel}
      >
        {reasoning}
      </pre>
    </div>
  );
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

function ChatMarkdownBody({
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

function attachmentSourceBadge(source?: ChatAttachment["source"]): string | null {
  switch (source) {
    case "left-pane":
      return "左侧";
    case "vscode":
      return "VS Code";
    case "workspace":
      return "工作区";
    case "paste":
      return "粘贴";
    case "drop":
      return "拖入";
    default:
      return null;
  }
}

function attachmentLineLabel(att: ChatAttachment): string {
  if (att.startLine === undefined) return "";
  return att.endLine && att.endLine !== att.startLine
    ? `:L${att.startLine}–${att.endLine}`
    : `:L${att.startLine}`;
}

function MessageAttachmentsList({
  attachments,
  onInspectFile,
  onPreviewImage
}: {
  attachments?: readonly ChatAttachment[];
  onInspectFile: (relPath: string, line?: number) => void;
  onPreviewImage: (src: string, name: string) => void;
}) {
  if (!attachments?.length) return null;
  return (
    <div className="chat-msg-attachments">
      {attachments.map((att) =>
        att.kind === "image" && att.dataUrl ? (
          <button
            key={att.id}
            type="button"
            className="chat-msg-img-thumb"
            onClick={() => onPreviewImage(att.dataUrl!, att.name)}
            title={`查看大图：${att.name}`}
          >
            <img src={att.dataUrl} alt={att.name} />
          </button>
        ) : att.relPath ? (
          <button
            key={att.id}
            type="button"
            className="chat-msg-file-chip is-clickable"
            onClick={() => onInspectFile(att.relPath!, att.startLine)}
            title={`打开 ${att.relPath}${attachmentLineLabel(att)}`}
          >
            <FileCode2 size={11} />
            <span>
              {att.name}
              {attachmentLineLabel(att)}
            </span>
          </button>
        ) : (
          <span key={att.id} className="chat-msg-file-chip" title={att.name}>
            <Paperclip size={11} />
            <span>{att.name}</span>
          </span>
        )
      )}
    </div>
  );
}

function useChatAttachmentsController(options: {
  channel: ChatChannel;
  disabled: boolean;
  workspaceFiles: readonly WorkspaceFileEntry[];
  exploredFiles: ReadonlySet<string>;
  isVsCodeEmbed: boolean;
  onAddAttachments?: (target: ChatChannel, incoming: readonly ChatAttachment[]) => void;
  onRequestVsCodePick?: (target: ChatChannel, kind: "image" | "file" | "any") => boolean;
}) {
  const {
    channel,
    disabled,
    workspaceFiles,
    exploredFiles,
    isVsCodeEmbed,
    onAddAttachments,
    onRequestVsCodePick
  } = options;
  const [dragActive, setDragActive] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [wsOpen, setWsOpen] = useState(false);
  const [wsQuery, setWsQuery] = useState("");
  const [wsScope, setWsScope] = useState<"all" | "unseen">("all");
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const showWarning = useCallback((msg: string) => {
    setWarning(msg);
    window.setTimeout(() => {
      setWarning((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const addBrowserFiles = useCallback(
    async (files: FileList | readonly File[], source: "upload" | "paste" | "drop") => {
      if (disabled || !onAddAttachments) return;
      const { attachments, warnings } = await readBrowserFilesAsAttachments(files, source);
      if (warnings.length) showWarning(warnings[0]);
      if (attachments.length) onAddAttachments(channel, attachments);
    },
    [channel, disabled, onAddAttachments, showWarning]
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      if (disabled) return;
      const clipboardFiles = Array.from(e.clipboardData?.files ?? []);
      const itemFiles: File[] = [];
      if (!clipboardFiles.length && e.clipboardData?.items) {
        for (const item of Array.from(e.clipboardData.items)) {
          if (item.kind === "file") {
            const file = item.getAsFile();
            if (file) itemFiles.push(file);
          }
        }
      }
      const files = clipboardFiles.length ? clipboardFiles : itemFiles;
      if (files.length > 0) {
        e.preventDefault();
        void addBrowserFiles(files, "paste");
      }
    },
    [addBrowserFiles, disabled]
  );

  const handleDragEnter = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (disabled || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [disabled]
  );

  const handleDragOver = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (disabled || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    [disabled]
  );

  const handleDragLeave = useCallback((e: DragEvent<HTMLElement>) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLElement>) => {
      if (disabled || !e.dataTransfer?.files?.length) {
        dragDepthRef.current = 0;
        setDragActive(false);
        return;
      }
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      void addBrowserFiles(e.dataTransfer.files, "drop");
    },
    [addBrowserFiles, disabled]
  );

  const pickImages = useCallback(() => {
    if (disabled) return;
    if (isVsCodeEmbed && onRequestVsCodePick?.(channel, "image")) return;
    imageInputRef.current?.click();
  }, [channel, disabled, isVsCodeEmbed, onRequestVsCodePick]);

  const pickFiles = useCallback(() => {
    if (disabled) return;
    if (isVsCodeEmbed && onRequestVsCodePick?.(channel, "file")) return;
    fileInputRef.current?.click();
  }, [channel, disabled, isVsCodeEmbed, onRequestVsCodePick]);

  const unseenCount = useMemo(
    () => workspaceFiles.filter((f) => !exploredFiles.has(f.relPath)).length,
    [exploredFiles, workspaceFiles]
  );

  const filteredWorkspaceFiles = useMemo(() => {
    const q = wsQuery.trim().toLowerCase();
    const out: WorkspaceFileEntry[] = [];
    for (const file of workspaceFiles) {
      if (wsScope === "unseen" && exploredFiles.has(file.relPath)) continue;
      if (q && !file.relPath.toLowerCase().includes(q)) continue;
      out.push(file);
      if (out.length >= 60) break;
    }
    return out;
  }, [exploredFiles, workspaceFiles, wsQuery, wsScope]);

  const addWorkspaceFile = useCallback(
    (entry: WorkspaceFileEntry) => {
      onAddAttachments?.(
        channel,
        [createCodeAttachment({ relPath: entry.relPath, size: entry.size, source: "workspace" })]
      );
      setWsOpen(false);
    },
    [channel, onAddAttachments]
  );

  return {
    dragActive,
    warning,
    wsOpen,
    setWsOpen,
    wsQuery,
    setWsQuery,
    wsScope,
    setWsScope,
    imageInputRef,
    fileInputRef,
    unseenCount,
    filteredWorkspaceFiles,
    isUnseenFile: (relPath: string) => !exploredFiles.has(relPath),
    addBrowserFiles,
    addWorkspaceFile,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    pickImages,
    pickFiles
  };
}

function ComposerAttachmentControls({
  ctrl,
  channel,
  drafts,
  disabled,
  workspaceFilesCount,
  hasLeftButton,
  onRemoveAttachment,
  onPreviewImage,
  onSendLeftToNarrator
}: {
  ctrl: ReturnType<typeof useChatAttachmentsController>;
  channel: ChatChannel;
  drafts: readonly ChatAttachment[];
  disabled: boolean;
  workspaceFilesCount: number;
  hasLeftButton?: boolean;
  onRemoveAttachment?: (target: ChatChannel, id: string) => void;
  onPreviewImage: (src: string, name: string) => void;
  onSendLeftToNarrator?: () => void;
}) {
  return (
    <>
      <input
        ref={ctrl.imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void ctrl.addBrowserFiles(e.target.files, "upload");
          e.target.value = "";
        }}
      />
      <input
        ref={ctrl.fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void ctrl.addBrowserFiles(e.target.files, "upload");
          e.target.value = "";
        }}
      />

      {ctrl.wsOpen && (
        <div className="chat-ws-picker-popover" role="dialog" aria-label="选择工作区文件">
          <div className="chat-ws-picker-head">
            <input
              type="search"
              className="input input-mono"
              placeholder="筛选工作区文件（含未探索目录/脚本）…"
              value={ctrl.wsQuery}
              autoFocus
              onChange={(e) => ctrl.setWsQuery(e.target.value)}
            />
            <div className="chat-ws-picker-tabs">
              <button
                type="button"
                className={`chat-tool-btn${ctrl.wsScope === "all" ? " active" : ""}`}
                onClick={() => ctrl.setWsScope("all")}
              >
                全部 ({workspaceFilesCount})
              </button>
              <button
                type="button"
                className={`chat-tool-btn${ctrl.wsScope === "unseen" ? " active" : ""}`}
                onClick={() => ctrl.setWsScope("unseen")}
              >
                未探索 ({ctrl.unseenCount})
              </button>
            </div>
            <button
              type="button"
              className="btn-icon"
              onClick={() => ctrl.setWsOpen(false)}
              aria-label="关闭文件选择器"
            >
              <X size={13} />
            </button>
          </div>
          <div className="chat-ws-picker-list">
            {ctrl.filteredWorkspaceFiles.map((file) => {
              const unseen = ctrl.isUnseenFile(file.relPath);
              return (
                <button
                  key={file.relPath}
                  type="button"
                  className="chat-ws-picker-row"
                  onClick={() => ctrl.addWorkspaceFile(file)}
                  title={file.relPath}
                >
                  <span className="chat-ws-picker-path">{file.relPath}</span>
                  {unseen && <span className="chat-ws-picker-badge is-unseen">未探索</span>}
                </button>
              );
            })}
            {!ctrl.filteredWorkspaceFiles.length && (
              <div className="symbol-empty">没有匹配的工作区文件</div>
            )}
          </div>
        </div>
      )}

      {drafts.length > 0 && (
        <div className="chat-attachment-strip" aria-label="待发送附件">
          {drafts.map((att) => {
            const badge = attachmentSourceBadge(att.source);
            const size = formatAttachmentSize(att.size);
            return (
              <div key={att.id} className="chat-draft-att" title={att.relPath || att.name}>
                {att.kind === "image" && att.dataUrl ? (
                  <img
                    className="chat-draft-att-thumb"
                    src={att.dataUrl}
                    alt={att.name}
                    onClick={() => onPreviewImage(att.dataUrl!, att.name)}
                    style={{ cursor: "zoom-in" }}
                  />
                ) : (
                  <FileCode2 size={12} />
                )}
                <span className="chat-draft-att-name">
                  {att.name}
                  {attachmentLineLabel(att)}
                </span>
                {badge ? (
                  <span className="chat-draft-att-tag">{badge}</span>
                ) : size ? (
                  <span className="chat-draft-att-tag">{size}</span>
                ) : null}
                {onRemoveAttachment && (
                  <button
                    type="button"
                    className="chat-draft-att-rm"
                    onClick={() => onRemoveAttachment(channel, att.id)}
                    aria-label={`移除附件 ${att.name}`}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="chat-composer-toolbar">
        <button
          type="button"
          className="chat-tool-btn"
          disabled={disabled || drafts.length >= MAX_CHAT_ATTACHMENTS}
          onClick={ctrl.pickImages}
          title="上传或截图粘贴图片（也支持直接粘贴/拖拽）"
        >
          <ImagePlus size={11} />
          <span>图片</span>
        </button>
        <button
          type="button"
          className="chat-tool-btn"
          disabled={disabled || drafts.length >= MAX_CHAT_ATTACHMENTS}
          onClick={ctrl.pickFiles}
          title="上传本地代码/文本文件（或拖入对话框）"
        >
          <FilePlus size={11} />
          <span>文件</span>
        </button>
        {workspaceFilesCount > 0 && (
          <button
            type="button"
            className={`chat-tool-btn${ctrl.wsOpen ? " active" : ""}`}
            disabled={disabled || drafts.length >= MAX_CHAT_ATTACHMENTS}
            onClick={() => ctrl.setWsOpen((v) => !v)}
            title="从工作区选取文件（包括未被模型探索到的文件）"
          >
            <FolderSearch size={11} />
            <span>工作区</span>
          </button>
        )}
        {hasLeftButton && onSendLeftToNarrator && (
          <button
            type="button"
            className="chat-tool-btn"
            disabled={disabled || drafts.length >= MAX_CHAT_ATTACHMENTS}
            onClick={onSendLeftToNarrator}
            title="一键把左侧当前文件/选区/打开的图片放入拆解附件"
          >
            <Paperclip size={11} />
            <span>引入左侧</span>
          </button>
        )}
        {ctrl.warning && <span className="chat-att-warn">{ctrl.warning}</span>}
      </div>
    </>
  );
}

export function ChatPanel({
  open,
  docked = false,
  mode,
  activeTab,
  focusTrigger,
  session,
  activeStep,
  displayedFile,
  knownFiles,
  workspaceFiles = [],
  isVsCodeEmbed = false,
  hasGraph,
  actorModelName,
  narratorModelName,
  skills,
  runningTask,
  sendingActor,
  sendingNarrator,
  pendingNarratorQuestion,
  analyzingDossier,
  actorAttachments = [],
  narratorAttachments = [],
  onChangeMode,
  onChangeTab,
  onDockAsPane,
  onClose,
  onSendActor,
  onStopActor,
  onSendNarrator,
  onAnalyzeSession,
  onSelectStep,
  onInspectFile,
  onResetSession,
  onOpenHandoffDrawer,
  onAddAttachments,
  onRemoveAttachment,
  onSendLeftToNarrator,
  onRequestVsCodePick
}: ChatPanelProps) {
  const [selectedSkillId, setSelectedSkillId] = useState<string>(
    session?.activeSkillId || skills[0]?.id || "intent-dissector"
  );
  const [dossierOpen, setDossierOpen] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setLightboxImage(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxImage]);

  const exploredFiles = useMemo(() => {
    const set = new Set<string>();
    for (const step of session?.steps ?? []) {
      if (step.primaryFile) set.add(step.primaryFile);
      for (const file of step.targetFiles) set.add(file);
    }
    return set;
  }, [session?.steps]);

  useEffect(() => {
    if (session?.activeSkillId) {
      setSelectedSkillId(session.activeSkillId);
    }
  }, [session?.activeSkillId]);

  if (!open) return null;

  const isRunning =
    runningTask || session?.status === "running" || session?.status === "watching";
  const actorMessages = session?.actorMessages ?? [];
  const narratorMessages = session?.narratorMessages ?? [];
  const activeSkill =
    skills.find((s) => s.id === selectedSkillId) ?? skills[0];

  return (
    <aside className={`chat-panel${docked ? " is-docked" : ""}`} aria-label="双模型工作台对话">
      <div className="pane-header chat-panel-header">
        {mode === "tabs" ? (
          <div className="chat-tabs" role="tablist" aria-label="对话频道切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "actor"}
              className={`chat-tab-btn${activeTab === "actor" ? " active" : ""}`}
              onClick={() => onChangeTab("actor")}
            >
              <Wrench size={13} />
              <span>干活模型</span>
              {(isRunning || sendingActor) && <i className="chat-pulse-dot" />}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "narrator"}
              className={`chat-tab-btn${activeTab === "narrator" ? " active" : ""}`}
              onClick={() => onChangeTab("narrator")}
            >
              <Sparkles size={13} />
              <span>拆解对话</span>
              {sendingNarrator && <i className="chat-pulse-dot" />}
            </button>
          </div>
        ) : (
          <div className="chat-split-heading">
            <Sparkles size={14} />
            <span>干活 + 拆解双框</span>
          </div>
        )}

        <div className="chat-header-actions">
          {!docked && onDockAsPane && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={onDockAsPane}
              title="将双模型对话停靠为可拖拽分屏面板"
            >
              <Columns2 size={11} />
              <span>停靠分屏</span>
            </button>
          )}
          <button
            type="button"
            className={`btn-icon${mode === "split" ? " active" : ""}`}
            onClick={() => onChangeMode(mode === "tabs" ? "split" : "tabs")}
            title={mode === "tabs" ? "切换上下双框同时对话" : "切换为单页签模式"}
            aria-label={mode === "tabs" ? "切换上下双框" : "切换单页签"}
          >
            {mode === "tabs" ? <Rows2 size={14} /> : <Columns2 size={14} />}
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={onClose}
            title="收起对话面板 (Esc)"
            aria-label="收起对话面板"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div className={`chat-channels${mode === "split" ? " is-split" : ""}`}>
        {(mode === "split" || activeTab === "actor") && (
          <ActorBox
            session={session}
            messages={actorMessages}
            knownFiles={knownFiles}
            workspaceFiles={workspaceFiles}
            exploredFiles={exploredFiles}
            isVsCodeEmbed={isVsCodeEmbed}
            hasGraph={hasGraph}
            isRunning={isRunning}
            sending={sendingActor}
            modelName={session?.actorModel || actorModelName}
            draftAttachments={actorAttachments}
            onSend={onSendActor}
            onStop={onStopActor}
            onSelectStep={onSelectStep}
            onInspectFile={onInspectFile}
            onResetSession={onResetSession}
            onOpenHandoffDrawer={onOpenHandoffDrawer}
            onAddAttachments={onAddAttachments}
            onRemoveAttachment={onRemoveAttachment}
            onRequestVsCodePick={onRequestVsCodePick}
            onPreviewImage={(src, name) => setLightboxImage({ src, name })}
          />
        )}

        {(mode === "split" || activeTab === "narrator") && (
          <NarratorBox
            session={session}
            activeStep={activeStep}
            displayedFile={displayedFile}
            knownFiles={knownFiles}
            workspaceFiles={workspaceFiles}
            exploredFiles={exploredFiles}
            isVsCodeEmbed={isVsCodeEmbed}
            messages={narratorMessages}
            hasGraph={hasGraph}
            skills={skills}
            activeSkill={activeSkill}
            selectedSkillId={selectedSkillId}
            dossierOpen={dossierOpen}
            analyzingDossier={analyzingDossier}
            sending={sendingNarrator}
            pendingQuestion={pendingNarratorQuestion}
            modelName={session?.narratorModel || narratorModelName}
            focusTrigger={focusTrigger}
            draftAttachments={narratorAttachments}
            onChangeSkill={(id) => {
              setSelectedSkillId(id);
              if (session?.steps.length) {
                void onAnalyzeSession(id, false);
              }
            }}
            onToggleDossier={() => {
              const next = !dossierOpen;
              setDossierOpen(next);
              if (next && session?.steps.length && !session.dossier) {
                void onAnalyzeSession(selectedSkillId, false);
              }
            }}
            onReanalyze={() => void onAnalyzeSession(selectedSkillId, true)}
            onSend={(text, attachments) => onSendNarrator(text, selectedSkillId, attachments)}
            onSelectStep={onSelectStep}
            onInspectFile={onInspectFile}
            onAddAttachments={onAddAttachments}
            onRemoveAttachment={onRemoveAttachment}
            onSendLeftToNarrator={onSendLeftToNarrator}
            onRequestVsCodePick={onRequestVsCodePick}
            onPreviewImage={(src, name) => setLightboxImage({ src, name })}
          />
        )}
      </div>

      {lightboxImage && (
        <div
          className="chat-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`预览图片 ${lightboxImage.name}`}
          onClick={() => setLightboxImage(null)}
        >
          <div className="chat-image-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <img src={lightboxImage.src} alt={lightboxImage.name} />
            <div className="chat-image-lightbox-bar">
              <span>{lightboxImage.name}</span>
              <button type="button" className="btn btn-sm" onClick={() => setLightboxImage(null)}>
                关闭 (Esc)
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

function ActorBox({
  session,
  messages,
  knownFiles,
  workspaceFiles,
  exploredFiles,
  isVsCodeEmbed,
  hasGraph,
  isRunning,
  sending,
  modelName,
  draftAttachments,
  onSend,
  onStop,
  onSelectStep,
  onInspectFile,
  onResetSession,
  onOpenHandoffDrawer,
  onAddAttachments,
  onRemoveAttachment,
  onRequestVsCodePick,
  onPreviewImage
}: {
  session: TourSession | null;
  messages: ChatMessage[];
  knownFiles?: ReadonlySet<string>;
  workspaceFiles: readonly WorkspaceFileEntry[];
  exploredFiles: ReadonlySet<string>;
  isVsCodeEmbed: boolean;
  hasGraph: boolean;
  isRunning: boolean;
  sending: boolean;
  modelName?: string;
  draftAttachments: readonly ChatAttachment[];
  onSend: (message: string, reset?: boolean, attachments?: ChatAttachment[]) => Promise<void>;
  onStop: () => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onResetSession: () => Promise<void>;
  onOpenHandoffDrawer?: () => void;
  onAddAttachments?: (target: ChatChannel, incoming: readonly ChatAttachment[]) => void;
  onRemoveAttachment?: (target: ChatChannel, id: string) => void;
  onRequestVsCodePick?: (target: ChatChannel, kind: "image" | "file" | "any") => boolean;
  onPreviewImage: (src: string, name: string) => void;
}) {
  const [input, setInput] = useState("");
  const lastMsg = messages[messages.length - 1];
  const scroll = useSmartAutoScroll({
    contentKey: `${messages.length}:${lastMsg?.status ?? ""}:${lastMsg?.content.length ?? 0}:${lastMsg?.reasoning?.length ?? 0}`,
    resetKey: session?.id
  });
  const attCtrl = useChatAttachmentsController({
    channel: "actor",
    disabled: !hasGraph || isRunning || sending,
    workspaceFiles,
    exploredFiles,
    isVsCodeEmbed,
    onAddAttachments,
    onRequestVsCodePick
  });

  const submit = () => {
    const trimmed = input.trim();
    if ((!trimmed && !draftAttachments.length) || !hasGraph || isRunning || sending) return;
    const toSend = draftAttachments.length ? [...draftAttachments] : undefined;
    setInput("");
    scroll.jumpToBottom("auto");
    void onSend(trimmed, false, toSend);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <section
      className="chat-channel-box"
      aria-label="干活模型聊天框"
      onDragEnter={attCtrl.handleDragEnter}
      onDragOver={attCtrl.handleDragOver}
      onDragLeave={attCtrl.handleDragLeave}
      onDrop={attCtrl.handleDrop}
    >
      {attCtrl.dragActive && (
        <div className="chat-drop-overlay">
          <Upload size={22} />
          <span>松开即可添加图片或文件给干活模型</span>
        </div>
      )}
      <div className="chat-subbar">
        <div className="chat-subbar-meta">
          <Wrench size={12} />
          <span className="chat-subbar-title">干活模型</span>
          {modelName && <span className="chat-model-tag">{modelName}</span>}
        </div>
        <div className="drawer-header-actions">
          {onOpenHandoffDrawer && (
            <button
              type="button"
              className="chat-mini-btn"
              disabled={isRunning}
              onClick={onOpenHandoffDrawer}
              title="导入外部历史对话文件整理任务并交给 Kimi / Agent 执行"
            >
              <FileUp size={11} />
              <span>导入对话任务</span>
            </button>
          )}
          {(messages.length > 0 || (session?.steps.length ?? 0) > 0) && (
            <button
              type="button"
              className="chat-mini-btn"
              disabled={isRunning}
              onClick={() => void onResetSession()}
              title="开启全新空白探索会话"
            >
              <Plus size={11} />
              <span>新会话</span>
            </button>
          )}
        </div>
      </div>

      <div className="chat-scroll-host">
        <div
          className="chat-scroll"
          ref={scroll.scrollRef}
          tabIndex={-1}
          onScroll={scroll.onScroll}
          onWheel={scroll.onWheel}
          onPointerDown={scroll.onPointerDown}
          onTouchStart={scroll.onTouchStart}
          onTouchMove={scroll.onTouchMove}
          onKeyDown={scroll.onKeyDown}
        >
          {messages.length === 0 ? (
          <div className="chat-empty-hint">
            <p>向执行模型下达探索或排查指令。</p>
            <span>在同一会话继续追问，右侧探索图会沿着既有发现继续向外生长。</span>
          </div>
        ) : (
          messages.map((msg) => {
            const rangeCount = msg.stepRange
              ? msg.stepRange.to - msg.stepRange.from + 1
              : 0;
            return (
              <div
                key={msg.id}
                className={`chat-bubble is-${msg.role}${
                  msg.status === "pending" ? " is-pending" : ""
                }${msg.status === "error" ? " is-error" : ""}`}
              >
                <div className="chat-bubble-body">
                  <MessageAttachmentsList
                    attachments={msg.attachments}
                    onInspectFile={onInspectFile}
                    onPreviewImage={onPreviewImage}
                  />
                  {msg.status === "pending" && msg.reasoning && (
                    <StreamingThinkingBox reasoning={msg.reasoning} />
                  )}
                  {msg.status === "pending" && !msg.content ? (
                    <span className="chat-typing">
                      {msg.reasoning ? "正在调用工具或归纳结论…" : "正在阅读代码并执行步骤…"}
                    </span>
                  ) : (
                    <ChatMarkdownBody
                      content={msg.content}
                      streaming={msg.status === "pending"}
                      knownFiles={knownFiles}
                      repoRoot={session?.repoRoot}
                      stepCount={session?.steps.length ?? 0}
                      onInspectFile={onInspectFile}
                      onSelectStep={onSelectStep}
                    />
                  )}
                </div>

                {msg.stepRange && msg.stepRange.to >= msg.stepRange.from && (
                  <div className="chat-step-chips">
                    {rangeCount <= 5 ? (
                      Array.from({ length: rangeCount }, (_, i) => {
                        const idx = msg.stepRange!.from + i;
                        const active = session?.activeStepIndex === idx;
                        return (
                          <button
                            key={idx}
                            type="button"
                            className={`chat-step-pill${active ? " active" : ""}`}
                            onClick={() => onSelectStep(idx)}
                          >
                            #{idx + 1}
                          </button>
                        );
                      })
                    ) : (
                      <>
                        <button
                          type="button"
                          className="chat-step-pill"
                          onClick={() => onSelectStep(msg.stepRange!.from)}
                        >
                          查看步骤 #{msg.stepRange.from + 1}–#{msg.stepRange.to + 1}
                        </button>
                        <button
                          type="button"
                          className="chat-step-pill"
                          onClick={() => onSelectStep(msg.stepRange!.to)}
                        >
                          跳到 #{msg.stepRange.to + 1}
                        </button>
                      </>
                    )}
                  </div>
                )}

                {msg.reasoning && msg.status !== "pending" && (
                  <details className="chat-reasoning-fold">
                    <summary>
                      <Brain size={11} />
                      <span>思维过程摘录</span>
                    </summary>
                    <pre>{msg.reasoning}</pre>
                  </details>
                )}
              </div>
            );
          })
        )}
        </div>
        {!scroll.isPinned && scroll.isScrollable && (
          <button
            type="button"
            className="chat-jump-bottom-btn"
            onClick={() => scroll.jumpToBottom("smooth")}
            title="恢复自动滚动并回到底部"
          >
            {scroll.hasNewContentBelow && <span className="chat-jump-dot" />}
            <ArrowDown size={11} />
            <span>{scroll.hasNewContentBelow ? "有新输出 · 回到底部" : "回到底部"}</span>
          </button>
        )}
      </div>

      <div className="chat-composer-wrap">
        <ComposerAttachmentControls
          ctrl={attCtrl}
          channel="actor"
          drafts={draftAttachments}
          disabled={!hasGraph || isRunning || sending}
          workspaceFilesCount={workspaceFiles.length}
          onRemoveAttachment={onRemoveAttachment}
          onPreviewImage={onPreviewImage}
        />
        <div className="chat-composer">
          <textarea
            className="chat-textarea"
            rows={2}
            value={input}
            disabled={!hasGraph}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={attCtrl.handlePaste}
            placeholder={
              !hasGraph
                ? "请先在左上角选择本地仓库…"
                : session?.steps.length
                  ? "继续追问或下达下一步探索要求（可粘贴/拖入图片或文件，Enter 发送）…"
                  : "输入探索任务（可粘贴/拖入图片或文件，Enter 发送）…"
            }
            aria-label="向干活模型发送消息"
          />
          {isRunning ? (
            <button
              type="button"
              className="btn btn-danger chat-send-btn"
              onClick={() => void onStop()}
              title="停止当前执行"
              aria-label="停止执行"
            >
              <Square size={12} />
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary chat-send-btn"
              disabled={!hasGraph || (!input.trim() && !draftAttachments.length) || sending}
              onClick={submit}
              title="发送给干活模型 (Enter)"
              aria-label="发送给干活模型"
            >
              <Play size={12} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function NarratorBox({
  session,
  activeStep,
  displayedFile,
  knownFiles,
  workspaceFiles,
  exploredFiles,
  isVsCodeEmbed,
  messages,
  hasGraph,
  skills,
  activeSkill,
  selectedSkillId,
  dossierOpen,
  analyzingDossier,
  sending,
  pendingQuestion,
  modelName,
  focusTrigger,
  draftAttachments,
  onChangeSkill,
  onToggleDossier,
  onReanalyze,
  onSend,
  onSelectStep,
  onInspectFile,
  onAddAttachments,
  onRemoveAttachment,
  onSendLeftToNarrator,
  onRequestVsCodePick,
  onPreviewImage
}: {
  session: TourSession | null;
  activeStep: TourStep | null;
  displayedFile: string | null;
  knownFiles?: ReadonlySet<string>;
  workspaceFiles: readonly WorkspaceFileEntry[];
  exploredFiles: ReadonlySet<string>;
  isVsCodeEmbed: boolean;
  messages: ChatMessage[];
  hasGraph: boolean;
  skills: DissectionSkillSummary[];
  activeSkill?: DissectionSkillSummary;
  selectedSkillId: string;
  dossierOpen: boolean;
  analyzingDossier: boolean;
  sending: boolean;
  pendingQuestion: string | null;
  modelName?: string;
  focusTrigger: number;
  draftAttachments: readonly ChatAttachment[];
  onChangeSkill: (skillId: string) => void;
  onToggleDossier: () => void;
  onReanalyze: () => void;
  onSend: (message: string, attachments?: ChatAttachment[]) => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onAddAttachments?: (target: ChatChannel, incoming: readonly ChatAttachment[]) => void;
  onRemoveAttachment?: (target: ChatChannel, id: string) => void;
  onSendLeftToNarrator?: () => void;
  onRequestVsCodePick?: (target: ChatChannel, kind: "image" | "file" | "any") => boolean;
  onPreviewImage: (src: string, name: string) => void;
}) {
  const [input, setInput] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastMsg = messages[messages.length - 1];
  const scroll = useSmartAutoScroll({
    contentKey: `${messages.length}:${lastMsg?.status ?? ""}:${lastMsg?.content.length ?? 0}:${lastMsg?.toolTraces?.length ?? 0}:${pendingQuestion ?? ""}:${sending ? 1 : 0}`,
    resetKey: session?.id
  });
  const attCtrl = useChatAttachmentsController({
    channel: "narrator",
    disabled: !hasGraph || sending,
    workspaceFiles,
    exploredFiles,
    isVsCodeEmbed,
    onAddAttachments,
    onRequestVsCodePick
  });

  useEffect(() => {
    if (focusTrigger > 0) {
      textareaRef.current?.focus();
    }
  }, [focusTrigger]);

  const submit = () => {
    const trimmed = input.trim();
    if ((!trimmed && !draftAttachments.length) || !hasGraph || sending) return;
    const toSend = draftAttachments.length ? [...draftAttachments] : undefined;
    setInput("");
    scroll.jumpToBottom("auto");
    void onSend(trimmed, toSend);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const dossier: SessionDossier | undefined = session?.dossier;
  const hasSteps = (session?.steps.length ?? 0) > 0;
  const showOrphanPending =
    sending &&
    Boolean(pendingQuestion) &&
    !messages.some((m) => m.id.startsWith("optimistic:") || m.status === "pending");
  const suggested =
    activeSkill?.suggestedQuestions?.length
      ? activeSkill.suggestedQuestions
      : [
          "之前的模型整体想解决什么问题？",
          "为什么当前这一步要看这个文件？",
          "这段逻辑有什么依赖或边界风险？"
        ];

  return (
    <section className="chat-channel-box" aria-label="拆解对话聊天框">
      <div className="chat-subbar">
        <div className="chat-subbar-meta">
          <Sparkles size={12} />
          <span className="chat-subbar-title">拆解对话</span>
          {modelName && <span className="chat-model-tag">{modelName}</span>}
        </div>

        <div className="chat-skill-controls">
          <select
            className="chat-skill-select"
            value={selectedSkillId}
            onChange={(e) => onChangeSkill(e.target.value)}
            aria-label="选择拆解剧本 (Skill)"
            title={activeSkill?.description ?? "选择拆解思路与 Workflow 剧本"}
          >
            {skills.map((skill) => (
              <option key={skill.id} value={skill.id}>
                {skill.name}
              </option>
            ))}
          </select>

          {hasSteps && (
            <button
              type="button"
              className={`chat-mini-btn${dossierOpen ? " active" : ""}`}
              onClick={onToggleDossier}
              title="查看基于 Skill + Workflow 解析的模型全局意图与阶段脉络"
            >
              <Compass size={11} />
              <span>{analyzingDossier ? "解析中…" : "意图总览"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Anchored Step / File Context Strip */}
      {(activeStep || displayedFile) && (
        <div className="chat-anchor-strip">
          <span>
            {activeStep
              ? `锚点 #${activeStep.index + 1}${displayedFile ? ` · ${basename(displayedFile)}` : ""}`
              : `浏览 · ${basename(displayedFile)}`}
          </span>
          {dossier && (
            <button
              type="button"
              className="chat-anchor-link"
              onClick={onToggleDossier}
              title={dossier.goal}
            >
              <span>总意图：{dossier.goal}</span>
              <ChevronRight size={11} />
            </button>
          )}
        </div>
      )}

      {/* On-Demand Session Intent Workflow Dossier */}
      {dossierOpen && hasSteps && (
        <div className="chat-dossier-drawer">
          <div className="chat-dossier-head">
            <span>
              会话意图解析 · {dossier?.source === "llm" ? "Skill 模型复盘" : "即时脉络解析"}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {session && (
                <button
                  type="button"
                  className="chat-mini-btn"
                  onClick={() => downloadTourMarkdown(session)}
                  title="导出完整导览报告为 Markdown"
                >
                  <Download size={10} />
                  <span>导出</span>
                </button>
              )}
              <button
                type="button"
                className="chat-mini-btn"
                disabled={analyzingDossier}
                onClick={onReanalyze}
                title="结合当前 Skill 重新解析模型全程意图"
              >
                <RefreshCw size={10} className={analyzingDossier ? "spin" : ""} />
                <span>{analyzingDossier ? "解析中…" : "深度复盘"}</span>
              </button>
            </div>
          </div>
          {dossier ? (
            <>
              <p className="chat-dossier-summary">{dossier.summary || dossier.goal}</p>
              {dossier.phases.length > 0 && (
                <div className="chat-dossier-phases">
                  {dossier.phases.map((phase, idx) => (
                    <button
                      key={`${phase.startStep}-${idx}`}
                      type="button"
                      className="chat-phase-row"
                      onClick={() => onSelectStep(phase.startStep)}
                    >
                      <span className="chat-step-pill">
                        #{phase.startStep + 1}
                        {phase.endStep > phase.startStep ? `–${phase.endStep + 1}` : ""}
                      </span>
                      <span className="chat-phase-text">
                        <strong>{phase.title}</strong>
                        <small>{phase.summary}</small>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {dossier.pivots.length > 0 && (
                <div className="chat-dossier-pivots">
                  <strong>关键转折：</strong>
                  {dossier.pivots.join("；")}
                </div>
              )}
              {dossier.subGoals && dossier.subGoals.length > 0 && (
                <div className="chat-dossier-subgoals">
                  <strong>子目标进度：</strong>
                  {dossier.subGoals.map((goal) => (
                    <button
                      key={goal.id}
                      type="button"
                      className={`chat-goal-pill is-${goal.status}`}
                      onClick={() => {
                        if (goal.stepIndices[0] !== undefined) onSelectStep(goal.stepIndices[0]);
                        else if (goal.files[0]) onInspectFile(goal.files[0]);
                      }}
                      title={goal.summary || goal.title}
                    >
                      {goal.title}
                    </button>
                  ))}
                </div>
              )}
              {dossier.hypotheses && dossier.hypotheses.length > 0 && (
                <div className="chat-dossier-hypotheses">
                  <strong>假设账本：</strong>
                  {dossier.hypotheses
                    .slice(0, 4)
                    .map((h) => `[${h.status === "confirmed" ? "已证实" : h.status === "refuted" ? "已推翻" : "待验证"}] ${h.claim}`)
                    .join("；")}
                </div>
              )}
              {dossier.coverageGaps && dossier.coverageGaps.length > 0 && (
                <div className="chat-dossier-gaps">
                  <strong>未覆盖缺口：</strong>
                  {dossier.coverageGaps.map((g) => `${g.area}（${g.reason}）`).join("；")}
                </div>
              )}
            </>
          ) : (
            <div className="chat-dossier-summary">正在整理历史步骤意图…</div>
          )}
        </div>
      )}

      <div
        className="chat-scroll-host"
        onDragEnter={attCtrl.handleDragEnter}
        onDragOver={attCtrl.handleDragOver}
        onDragLeave={attCtrl.handleDragLeave}
        onDrop={attCtrl.handleDrop}
      >
        {attCtrl.dragActive && (
          <div className="chat-drop-overlay">
            <Upload size={22} />
            <span>松开即可添加图片或文件给拆解模型</span>
          </div>
        )}
        <div
          className="chat-scroll"
          ref={scroll.scrollRef}
          tabIndex={-1}
          onScroll={scroll.onScroll}
          onWheel={scroll.onWheel}
          onPointerDown={scroll.onPointerDown}
          onTouchStart={scroll.onTouchStart}
          onTouchMove={scroll.onTouchMove}
          onKeyDown={scroll.onKeyDown}
        >
        {messages.length === 0 && !showOrphanPending ? (
          <div className="chat-empty-hint">
            <p>{activeSkill?.description ?? "随时追问任何步骤动机、依赖或代码细节。"}</p>
            {hasGraph && (
              <div className="chat-starter-list">
                {suggested.map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="chat-starter-btn"
                    onClick={() => void onSend(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`chat-bubble is-${msg.role}${
                  msg.status === "pending" ? " is-pending" : ""
                }${msg.status === "error" ? " is-error" : ""}`}
              >
                <div className="chat-bubble-body">
                  <MessageAttachmentsList
                    attachments={msg.attachments}
                    onInspectFile={onInspectFile}
                    onPreviewImage={onPreviewImage}
                  />
                  {msg.role === "assistant" && msg.toolTraces && msg.toolTraces.length > 0 && (
                    <details className="chat-tool-traces">
                      <summary className="chat-tool-traces-summary">
                        <Wrench size={11} />
                        <span>已主动取证 {msg.toolTraces.length} 次</span>
                      </summary>
                      <div className="chat-tool-trace-list">
                        {msg.toolTraces.map((trace) => (
                          <div key={trace.id} className={`chat-tool-trace-item is-${trace.status}`}>
                            <code>{trace.toolName}</code>
                            <span className="chat-tool-trace-desc">{trace.summary}</span>
                            <span className="chat-tool-trace-ms input-mono">{trace.durationMs}ms</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                  {msg.status === "pending" && !msg.content ? (
                    <span className="chat-typing">正在结合上下文与剧本拆解…</span>
                  ) : (
                    <ChatMarkdownBody
                      content={msg.content}
                      streaming={msg.status === "pending"}
                      knownFiles={knownFiles}
                      repoRoot={session?.repoRoot}
                      stepCount={session?.steps.length ?? 0}
                      onInspectFile={onInspectFile}
                      onSelectStep={onSelectStep}
                    />
                  )}
                </div>
                {msg.role === "assistant" &&
                  (msg.contextStepIndex !== undefined || msg.contextFile || msg.grounding) && (
                    <div className="chat-step-chips">
                      {msg.grounding && (
                        <span
                          className={`chat-grounding-badge is-${msg.grounding.status}`}
                          title={
                            msg.grounding.status === "flagged"
                              ? `检测到 ${msg.grounding.issues.length} 处待核验引用`
                              : `引用核验通过 (${Math.round(msg.grounding.score * 100)}%)`
                          }
                        >
                          {msg.grounding.status === "flagged" ? (
                            <ShieldAlert size={10} />
                          ) : (
                            <ShieldCheck size={10} />
                          )}
                          <span>
                            {msg.grounding.status === "repaired"
                              ? "引用已修复"
                              : msg.grounding.status === "flagged"
                                ? `待核验 ${msg.grounding.issues.length}`
                                : "引用已核验"}
                          </span>
                        </span>
                      )}
                      {msg.contextStepIndex !== undefined && (
                        <button
                          type="button"
                          className="chat-step-pill"
                          onClick={() => onSelectStep(msg.contextStepIndex!)}
                        >
                          基于 #{msg.contextStepIndex + 1}
                        </button>
                      )}
                      {msg.contextFile && (
                        <button
                          type="button"
                          className="chat-step-pill"
                          onClick={() => onInspectFile(msg.contextFile!)}
                        >
                          {basename(msg.contextFile)}
                        </button>
                      )}
                    </div>
                  )}
              </div>
            ))}
            {showOrphanPending && (
              <div className="chat-bubble is-user">
                <div className="chat-bubble-body">{pendingQuestion}</div>
              </div>
            )}
            {sending && !messages.some((m) => m.status === "pending") && (
              <div className="chat-bubble is-assistant is-pending">
                <div className="chat-bubble-body">
                  <span className="chat-typing">正在结合上下文与剧本拆解…</span>
                </div>
              </div>
            )}
          </>
        )}
        </div>
        {!scroll.isPinned && scroll.isScrollable && (
          <button
            type="button"
            className="chat-jump-bottom-btn"
            onClick={() => scroll.jumpToBottom("smooth")}
            title="恢复自动滚动并回到底部"
          >
            {scroll.hasNewContentBelow && <span className="chat-jump-dot" />}
            <ArrowDown size={11} />
            <span>{scroll.hasNewContentBelow ? "有新输出 · 回到底部" : "回到底部"}</span>
          </button>
        )}
      </div>

      <div className="chat-composer-wrap">
        <ComposerAttachmentControls
          ctrl={attCtrl}
          channel="narrator"
          drafts={draftAttachments}
          disabled={!hasGraph || sending}
          workspaceFilesCount={workspaceFiles.length}
          hasLeftButton={Boolean(onSendLeftToNarrator && (isVsCodeEmbed || displayedFile))}
          onRemoveAttachment={onRemoveAttachment}
          onPreviewImage={onPreviewImage}
          onSendLeftToNarrator={onSendLeftToNarrator}
        />
        <div className="chat-composer">
          <textarea
            ref={textareaRef}
            className="chat-textarea"
            rows={2}
            value={input}
            disabled={!hasGraph}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={attCtrl.handlePaste}
            placeholder={
              !hasGraph
                ? "请先选择本地仓库…"
                : "问拆解助手：支持粘贴/拖入图片或代码，或点左侧「放入拆解」(Enter)…"
            }
            aria-label="向拆解助手提问"
          />
          <button
            type="button"
            className="btn btn-primary chat-send-btn"
            disabled={!hasGraph || (!input.trim() && !draftAttachments.length) || sending}
            onClick={submit}
            title="发送问题 (Enter)"
            aria-label="发送给拆解助手"
          >
            <Send size={12} />
          </button>
        </div>
      </div>
    </section>
  );
}
