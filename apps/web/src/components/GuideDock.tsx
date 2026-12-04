import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileCode2,
  Flame,
  HelpCircle,
  MessageSquare,
  Pause,
  PencilLine,
  Play,
  Radio,
  Search,
  Sparkles,
  Terminal,
  X
} from "lucide-react";
import type { StepActionKind, TourSession, TourStep } from "@thought-tour/shared";
import { downloadTourMarkdown } from "../lib/exportTour.js";

const AUTOPLAY_SPEEDS = [
  { label: "2s", ms: 2000 },
  { label: "3.5s", ms: 3500 },
  { label: "5s", ms: 5000 }
] as const;

interface GuideDockProps {
  session: TourSession | null;
  activeStep: TourStep | null;
  popover: GuidePopover;
  pinBlast: boolean;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (index: number) => void;
  onToggleLiveFollow: (liveFollow: boolean) => void;
  onSetPopover: (popover: GuidePopover) => void;
  onTogglePin: () => void;
  onRenarrate: (stepIndex: number) => Promise<void>;
  onInspectFile: (relPath: string, line?: number) => void;
  onAskStep?: () => void;
}

export type GuidePopover = "none" | "steps" | "context" | "cot";

function stepTitle(step: TourStep) {
  return step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "") || step.toolSummary;
}

function ActionIcon({ kind }: { kind: StepActionKind }) {
  switch (kind) {
    case "grep":
    case "glob":
      return <Search size={12} />;
    case "read":
    case "deps":
      return <Eye size={12} />;
    case "edit":
    case "write":
      return <PencilLine size={12} />;
    case "bash":
      return <Terminal size={12} />;
    case "summary":
      return <FileCode2 size={12} />;
    default:
      return <Brain size={12} />;
  }
}

function fileBasename(relPath?: string): string {
  if (!relPath) return "";
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export function GuideDock({
  session,
  activeStep,
  popover,
  pinBlast,
  onPrev,
  onNext,
  onSelect,
  onToggleLiveFollow,
  onSetPopover,
  onTogglePin,
  onRenarrate,
  onInspectFile,
  onAskStep
}: GuideDockProps) {
  const [renarrating, setRenarrating] = useState(false);
  const [copiedStep, setCopiedStep] = useState<string | null>(null);
  const [autoPlaying, setAutoPlaying] = useState(false);
  const [speedIndex, setSpeedIndex] = useState(1);

  const steps = session?.steps ?? [];
  const activeIndex = session?.activeStepIndex ?? 0;
  const remainingSteps = Math.max(0, steps.length - 1 - activeIndex);
  const isStreaming = session?.status === "running" || session?.status === "watching";
  const speed = AUTOPLAY_SPEEDS[speedIndex] ?? AUTOPLAY_SPEEDS[1];
  const prevIndexRef = useRef<number>(activeIndex);
  const stepDirection: "forward" | "backward" =
    activeIndex < prevIndexRef.current ? "backward" : "forward";
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;

  useEffect(() => {
    prevIndexRef.current = activeIndex;
  }, [activeIndex]);

  useEffect(() => {
    setAutoPlaying(false);
  }, [session?.id]);

  useEffect(() => {
    if (!autoPlaying) return;
    if (steps.length <= 1 || popover !== "none" || activeIndex >= steps.length - 1) {
      setAutoPlaying(false);
      return;
    }
    const timer = setTimeout(() => {
      onNextRef.current();
    }, speed.ms);
    return () => clearTimeout(timer);
  }, [activeIndex, autoPlaying, popover, speed.ms, steps.length]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) {
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        setAutoPlaying(false);
        return;
      }
      if (e.code === "Space" && steps.length > 1) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.tagName === "BUTTON" ||
            target.tagName === "A" ||
            target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        setAutoPlaying((playing) => {
          if (playing) return false;
          if (activeIndex >= steps.length - 1) onSelect(0);
          return true;
        });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, onSelect, steps.length]);

  useEffect(() => {
    if (popover === "none") return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        onSetPopover("none");
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onSetPopover, popover]);

  const togglePopover = (next: Exclude<GuidePopover, "none">) => {
    setAutoPlaying(false);
    onSetPopover(popover === next ? "none" : next);
  };
  const closePopover = () => onSetPopover("none");

  const handleToggleAutoPlay = () => {
    if (steps.length <= 1) return;
    if (autoPlaying) {
      setAutoPlaying(false);
      return;
    }
    if (popover !== "none") onSetPopover("none");
    if (activeIndex >= steps.length - 1) onSelect(0);
    setAutoPlaying(true);
  };

  const handleRenarrate = async () => {
    if (!activeStep || renarrating) return;
    setRenarrating(true);
    try {
      await onRenarrate(activeStep.index);
    } finally {
      setRenarrating(false);
    }
  };

  const handleCopyCot = async () => {
    const text = activeStep?.rawReasoning || activeStep?.toolOutputPreview;
    if (!activeStep || !text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedStep(activeStep.id);
    } catch {
      // Ignore clipboard permission failure
    }
  };

  if (!activeStep) return null;

  const blastCount = activeStep.blastRadiusFiles.length;
  const hitCount = activeStep.searchHits?.length ?? 0;
  const copiedCot = copiedStep === activeStep.id;

  return (
    <div className="guide-dock-wrap" aria-label="步骤解说引导">
      {popover !== "none" && (
        <div className="guide-popover" role="dialog" aria-label={popover === "steps" ? "步骤列表" : popover === "context" ? "线索与影响" : "原始思考"}>
          {popover === "steps" && (
            <>
              <div className="guide-popover-head">
                <span>全部思考步骤 ({steps.length})</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {session && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => downloadTourMarkdown(session)}
                      title="导出当前完整导览报告 (.md)"
                    >
                      <Download size={12} />
                      <span>导出 .md</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon"
                    onClick={closePopover}
                    aria-label="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
              <div className="guide-step-list">
                {steps.map((step, idx) => {
                  return (
                    <button
                      key={step.id}
                      type="button"
                      className={`guide-step-row ${idx === activeIndex ? "active" : ""}`}
                      aria-current={idx === activeIndex ? "step" : undefined}
                      onClick={() => {
                        setAutoPlaying(false);
                        onSelect(idx);
                        closePopover();
                      }}
                    >
                      <span className="input-mono" style={{ fontSize: 11, opacity: 0.7 }}>
                        #{idx + 1}
                      </span>
                      <ActionIcon kind={step.actionKind} />
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          flex: 1
                        }}
                      >
                        {stepTitle(step)}
                      </span>
                      {step.primaryFile && (
                        <span
                          className="input-mono"
                          style={{ fontSize: 10.5, color: "var(--text-dim)" }}
                        >
                          {fileBasename(step.primaryFile)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {popover === "context" && (
            <>
              <div className="guide-popover-head">
                <span>线索与影响</span>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {(blastCount > 0 || pinBlast) && (
                    <button
                      type="button"
                      className={`guide-chip-btn ${pinBlast ? "active" : ""}`}
                      onClick={onTogglePin}
                      aria-pressed={pinBlast}
                      title="关闭浮层后保留探索图中的影响范围"
                    >
                      <Flame size={11} />
                      {pinBlast ? "取消固定" : "固定到图上"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon"
                    onClick={closePopover}
                    aria-label="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              <div className="info-card">
                <div className="info-card-title">
                  <span>做了什么 & 发现</span>
                  <span className="input-mono" style={{ fontSize: 10.5 }}>
                    {activeStep.toolName || activeStep.actionKind}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: "var(--text)" }}>
                  {activeStep.narrator.whatFound}
                </div>
                {hitCount > 0 && (
                  <div className="chip-list">
                    {activeStep.searchHits!.map((hit, i) => (
                      <button
                        key={`${i}:${hit.file}:${hit.line ?? ""}`}
                        type="button"
                        className="file-chip file-chip-teal"
                        onClick={() => {
                          onInspectFile(hit.file, hit.line);
                          closePopover();
                        }}
                        title={hit.preview || hit.file}
                      >
                        <Search size={10} style={{ marginRight: 4, verticalAlign: "-1px" }} />
                        {hit.file}
                        {hit.line ? `:${hit.line}` : ""}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {(activeStep.narrator.architectureNote || blastCount > 0) && (
                <div className="info-card">
                  <div className="info-card-title">
                    <span>架构位置 & 下游影响面 (Blast Radius)</span>
                    <Flame size={12} style={{ color: "var(--amber)" }} />
                  </div>
                  {activeStep.narrator.architectureNote && (
                    <div style={{ fontSize: 12, color: "var(--text)" }}>
                      {activeStep.narrator.architectureNote}
                    </div>
                  )}
                  {blastCount > 0 && (
                    <div className="chip-list">
                      {activeStep.blastRadiusFiles.map((f) => (
                        <button
                          key={f}
                          type="button"
                          className="file-chip file-chip-amber"
                          onClick={() => {
                            onInspectFile(f);
                            closePopover();
                          }}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeStep.narrator.discardedHypothesis && (
                <div className="info-card">
                  <div className="info-card-title">
                    <span>排除的思路</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--amber)" }}>
                    {activeStep.narrator.discardedHypothesis}
                  </div>
                </div>
              )}

              {activeStep.narrator.socraticQuestion && (
                <details className="fold-card">
                  <summary>
                    <HelpCircle
                      size={12}
                      style={{ color: "var(--violet)", marginRight: 5, verticalAlign: "-2px" }}
                    />
                    小自测：{activeStep.narrator.socraticQuestion}
                  </summary>
                  <div
                    style={{
                      marginTop: 6,
                      fontSize: 12,
                      color: "var(--text-muted)",
                      lineHeight: 1.5
                    }}
                  >
                    {activeStep.narrator.socraticHint ||
                      "先结合右侧探索图连线猜一步，再点击「下一步」对照模型真实路线。"}
                  </div>
                </details>
              )}
            </>
          )}

          {popover === "cot" && (
            <>
              <div className="guide-popover-head">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Sparkles size={13} style={{ color: "var(--accent)" }} />
                  <span>
                    {activeStep.narrator.source === "llm"
                      ? `插件精讲 · ${activeStep.narrator.model || "LLM"}`
                      : activeStep.narrator.status === "pending"
                        ? "插件精讲生成中…"
                        : "即时规则解说"}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={renarrating}
                    onClick={() => void handleRenarrate()}
                  >
                    {renarrating ? "精讲中…" : "重新精讲"}
                  </button>
                  {(activeStep.rawReasoning || activeStep.toolOutputPreview) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCopyCot()}
                    >
                      {copiedCot ? <Check size={12} /> : <Copy size={12} />}
                      {copiedCot ? "已复制" : "复制"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-icon"
                    onClick={closePopover}
                    aria-label="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              {activeStep.rawReasoning ? (
                <pre className="cot-body">{activeStep.rawReasoning}</pre>
              ) : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  该步骤未附带额外原始思维链文本（纯工具或摘要节点）。
                </div>
              )}

              {activeStep.toolOutputPreview && (
                <details className="fold-card">
                  <summary>查看工具原始返回片段</summary>
                  <pre className="cot-body">{activeStep.toolOutputPreview}</pre>
                </details>
              )}
            </>
          )}
        </div>
      )}

      <section className="guide-card" aria-label="当前步骤精讲卡片">
        {steps.length > 0 && (
          <div className="guide-progress-strip" aria-label="步骤进度条">
            {steps.map((s, idx) => {
              const isAutoSeg = autoPlaying && idx === activeIndex && idx < steps.length - 1;
              return (
                <button
                  key={isAutoSeg ? `${s.id}-auto-${speed.ms}` : s.id}
                  type="button"
                  style={
                    isAutoSeg
                      ? ({ "--autoplay-ms": `${speed.ms}ms` } as CSSProperties)
                      : undefined
                  }
                  className={`guide-progress-seg ${
                    idx === activeIndex ? "active" : idx < activeIndex ? "visited" : ""
                  }${isAutoSeg ? " is-autoplay" : ""}`}
                  onClick={() => {
                    setAutoPlaying(false);
                    onSelect(idx);
                  }}
                  title={`#${idx + 1} ${s.narrator?.title || s.toolSummary}`}
                  aria-label={`跳转到第 ${idx + 1} 步`}
                  aria-current={idx === activeIndex ? "step" : undefined}
                  tabIndex={-1}
                />
              );
            })}
          </div>
        )}

        <div className="guide-card-body">
          <div className="guide-header">
            <div className="guide-title-wrap">
              {(isStreaming || activeStep.narrator.status === "pending") && (
                <span
                  className="live-dot"
                  title={isStreaming ? "思考推进中…" : "插件解说精讲中…"}
                />
              )}
              <div
                key={`${activeStep.id}-title`}
                className={`guide-title guide-step-enter is-${stepDirection}`}
                title={stepTitle(activeStep)}
              >
                {stepTitle(activeStep)}
              </div>
            </div>

            <div className="guide-stepper">
              {steps.length > 1 && (
                <>
                  <button
                    type="button"
                    className={`btn btn-sm guide-autoplay-btn${autoPlaying ? " active" : ""}`}
                    onClick={handleToggleAutoPlay}
                    aria-pressed={autoPlaying}
                    title={autoPlaying ? "暂停自动导览 (Space)" : "自动播放导览步骤 (Space)"}
                    aria-label={autoPlaying ? "暂停自动播放" : "开始自动播放"}
                  >
                    {autoPlaying ? <Pause size={13} /> : <Play size={13} />}
                  </button>
                  {autoPlaying && (
                    <button
                      type="button"
                      className="btn btn-sm guide-speed-btn"
                      onClick={() => setSpeedIndex((i) => (i + 1) % AUTOPLAY_SPEEDS.length)}
                      title="切换自动播放间隔"
                    >
                      {speed.label}
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={activeIndex <= 0}
                onClick={() => {
                  setAutoPlaying(false);
                  onPrev();
                }}
                title="上一步 (←)"
                aria-label="上一步"
              >
                <ChevronLeft size={14} />
              </button>

              <button
                type="button"
                className={`step-count-btn ${popover === "steps" ? "open" : ""}`}
                onClick={() => togglePopover("steps")}
                title="查看全部步骤"
                aria-haspopup="dialog"
                aria-expanded={popover === "steps"}
              >
                {activeIndex + 1} / {steps.length}
              </button>

              <button
                type="button"
                className={`btn btn-sm btn-primary guide-next-btn${remainingSteps > 0 ? " has-more" : ""}`}
                disabled={activeIndex >= steps.length - 1}
                onClick={() => {
                  setAutoPlaying(false);
                  onNext();
                }}
                title="下一步 (→)"
                aria-label="下一步"
              >
                {remainingSteps > 0 && (
                  <>
                    <span className="guide-next-label">下一步</span>
                    <span className="guide-next-count">+{remainingSteps}</span>
                  </>
                )}
                <ChevronRight size={14} />
              </button>
            </div>
          </div>

          <p
            key={`${activeStep.id}-why`}
            className={`guide-why guide-step-enter is-${stepDirection}`}
            aria-live="polite"
          >
            {activeStep.narrator.why}
          </p>

          <div className="guide-footer">
            <div className="guide-actions">
              <button
                type="button"
                className={`guide-chip-btn ${popover === "context" ? "active" : ""}`}
                onClick={() => togglePopover("context")}
                aria-haspopup="dialog"
                aria-expanded={popover === "context"}
                title="按需查看本步搜索命中与下游影响面"
              >
                <Flame size={12} />
                <span>线索与影响</span>
                {pinBlast && <span className="pinned-dot" title="影响范围已固定" />}
              </button>

              <button
                type="button"
                className={`guide-chip-btn ${popover === "cot" ? "active" : ""}`}
                onClick={() => togglePopover("cot")}
                aria-haspopup="dialog"
                aria-expanded={popover === "cot"}
                title="按需查看原始开放思维链与重新精讲"
              >
                <Brain size={12} />
                <span>原始思考</span>
              </button>

              {onAskStep && (
                <button
                  type="button"
                  className="guide-chip-btn"
                  onClick={onAskStep}
                  title="打开拆解对话并针对这一步继续追问"
                >
                  <MessageSquare size={12} />
                  <span>追问这一步</span>
                </button>
              )}
            </div>

            {isStreaming && (
              <button
                type="button"
                className={`guide-chip-btn ${session?.liveFollow ? "active" : ""}`}
                onClick={() => onToggleLiveFollow(!(session?.liveFollow ?? true))}
                aria-pressed={session?.liveFollow ?? false}
                title="开启后将自动跳到最新一步"
              >
                <Radio size={11} />
                <span>Live</span>
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
