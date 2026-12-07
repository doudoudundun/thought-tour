import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Brain,
  Check,
  ChevronRight,
  Columns2,
  Compass,
  Copy,
  Download,
  FileCode2,
  FileUp,
  Play,
  Plus,
  RefreshCw,
  Rows2,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Wrench,
  X
} from "lucide-react";
import type {
  ChatChannel,
  ChatMessage,
  DissectionSkillSummary,
  LanguageKind,
  SessionDossier,
  TourSession,
  TourStep
} from "@thought-tour/shared";
import { parseChatMarkdown, type ChatMdInline } from "../lib/chatMarkdown.js";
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
  hasGraph: boolean;
  actorModelName?: string;
  narratorModelName?: string;
  skills: DissectionSkillSummary[];
  runningTask: boolean;
  sendingActor: boolean;
  sendingNarrator: boolean;
  pendingNarratorQuestion: string | null;
  analyzingDossier: boolean;
  onChangeMode: (mode: ChatLayoutMode) => void;
  onChangeTab: (tab: ChatChannel) => void;
  onDockAsPane?: () => void;
  onClose: () => void;
  onSendActor: (message: string, reset?: boolean) => Promise<void>;
  onStopActor: () => Promise<void>;
  onSendNarrator: (message: string, skillId: string) => Promise<void>;
  onAnalyzeSession: (skillId: string, forceLlm?: boolean) => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onResetSession: () => Promise<void>;
  onOpenHandoffDrawer?: () => void;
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
        return <strong key={idx}>{item.text}</strong>;
      case "code":
        return (
          <code key={idx} className="chat-inline-code">
            {item.text}
          </code>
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
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [reasoning]);

  return (
    <div className="chat-stream-thinking">
      <div className="chat-stream-thinking-head">
        <Brain size={11} />
        <span>实时思维链</span>
      </div>
      <pre ref={preRef}>{reasoning}</pre>
    </div>
  );
}

function ChatMarkdownBody({
  content,
  streaming,
  knownFiles,
  stepCount,
  onInspectFile,
  onSelectStep
}: {
  content: string;
  streaming?: boolean;
  knownFiles?: ReadonlySet<string>;
  stepCount: number;
  onInspectFile: (relPath: string, line?: number) => void;
  onSelectStep: (stepIndex: number) => void;
}) {
  const blocks = parseChatMarkdown(content, { knownFiles, stepCount });
  return (
    <div className="chat-md">
      {blocks.map((block, i) => {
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
          case "bullet":
            return (
              <div key={i} className="chat-md-bullet">
                <span aria-hidden="true">·</span>
                <span>
                  {renderInlines(block.inlines, onInspectFile, onSelectStep)}
                  {caret}
                </span>
              </div>
            );
          case "numbered":
            return (
              <div key={i} className="chat-md-bullet">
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
      })}
    </div>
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
  hasGraph,
  actorModelName,
  narratorModelName,
  skills,
  runningTask,
  sendingActor,
  sendingNarrator,
  pendingNarratorQuestion,
  analyzingDossier,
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
  onOpenHandoffDrawer
}: ChatPanelProps) {
  const [selectedSkillId, setSelectedSkillId] = useState<string>(
    session?.activeSkillId || skills[0]?.id || "intent-dissector"
  );
  const [dossierOpen, setDossierOpen] = useState(false);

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
            hasGraph={hasGraph}
            isRunning={isRunning}
            sending={sendingActor}
            modelName={session?.actorModel || actorModelName}
            onSend={onSendActor}
            onStop={onStopActor}
            onSelectStep={onSelectStep}
            onInspectFile={onInspectFile}
            onResetSession={onResetSession}
            onOpenHandoffDrawer={onOpenHandoffDrawer}
          />
        )}

        {(mode === "split" || activeTab === "narrator") && (
          <NarratorBox
            session={session}
            activeStep={activeStep}
            displayedFile={displayedFile}
            knownFiles={knownFiles}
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
            onSend={(text) => onSendNarrator(text, selectedSkillId)}
            onSelectStep={onSelectStep}
            onInspectFile={onInspectFile}
          />
        )}
      </div>
    </aside>
  );
}

function ActorBox({
  session,
  messages,
  knownFiles,
  hasGraph,
  isRunning,
  sending,
  modelName,
  onSend,
  onStop,
  onSelectStep,
  onInspectFile,
  onResetSession,
  onOpenHandoffDrawer
}: {
  session: TourSession | null;
  messages: ChatMessage[];
  knownFiles?: ReadonlySet<string>;
  hasGraph: boolean;
  isRunning: boolean;
  sending: boolean;
  modelName?: string;
  onSend: (message: string, reset?: boolean) => Promise<void>;
  onStop: () => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onResetSession: () => Promise<void>;
  onOpenHandoffDrawer?: () => void;
}) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [
    messages.length,
    messages[messages.length - 1]?.status,
    messages[messages.length - 1]?.content,
    messages[messages.length - 1]?.reasoning
  ]);

  const submit = () => {
    const trimmed = input.trim();
    if (!trimmed || !hasGraph || isRunning || sending) return;
    setInput("");
    void onSend(trimmed, false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <section className="chat-channel-box" aria-label="干活模型聊天框">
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

      <div className="chat-scroll" ref={scrollRef}>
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

      <div className="chat-composer">
        <textarea
          className="chat-textarea"
          rows={2}
          value={input}
          disabled={!hasGraph}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={
            !hasGraph
              ? "请先在左上角选择本地仓库…"
              : session?.steps.length
                ? "继续追问或下达下一步探索要求 (Enter 发送)…"
                : "输入探索任务 (Enter 发送)…"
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
            disabled={!hasGraph || !input.trim() || sending}
            onClick={submit}
            title="发送给干活模型 (Enter)"
            aria-label="发送给干活模型"
          >
            <Play size={12} />
          </button>
        )}
      </div>
    </section>
  );
}

function NarratorBox({
  session,
  activeStep,
  displayedFile,
  knownFiles,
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
  onChangeSkill,
  onToggleDossier,
  onReanalyze,
  onSend,
  onSelectStep,
  onInspectFile
}: {
  session: TourSession | null;
  activeStep: TourStep | null;
  displayedFile: string | null;
  knownFiles?: ReadonlySet<string>;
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
  onChangeSkill: (skillId: string) => void;
  onToggleDossier: () => void;
  onReanalyze: () => void;
  onSend: (message: string) => Promise<void>;
  onSelectStep: (stepIndex: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
}) {
  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (focusTrigger > 0) {
      textareaRef.current?.focus();
    }
  }, [focusTrigger]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [
    messages.length,
    messages[messages.length - 1]?.content,
    messages[messages.length - 1]?.status,
    pendingQuestion,
    sending
  ]);

  const submit = () => {
    const trimmed = input.trim();
    if (!trimmed || !hasGraph || sending) return;
    setInput("");
    void onSend(trimmed);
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

      <div className="chat-scroll" ref={scrollRef}>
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

      <div className="chat-composer">
        <textarea
          ref={textareaRef}
          className="chat-textarea"
          rows={2}
          value={input}
          disabled={!hasGraph}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={
            !hasGraph
              ? "请先选择本地仓库…"
              : "问拆解助手：模型为什么这么做 / 某行代码的作用 (Enter)…"
          }
          aria-label="向拆解助手提问"
        />
        <button
          type="button"
          className="btn btn-primary chat-send-btn"
          disabled={!hasGraph || !input.trim() || sending}
          onClick={submit}
          title="发送问题 (Enter)"
          aria-label="发送给拆解助手"
        >
          <Send size={12} />
        </button>
      </div>
    </section>
  );
}
