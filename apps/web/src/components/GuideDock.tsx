import { useEffect, useState } from "react";
import {
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  FileCode2,
  Flame,
  HelpCircle,
  PencilLine,
  Radio,
  Search,
  Sparkles,
  Terminal,
  X
} from "lucide-react";
import type { StepActionKind, TourSession, TourStep } from "@thought-tour/shared";

interface GuideDockProps {
  session: TourSession | null;
  activeStep: TourStep | null;
  codeDrawerOpen: boolean;
  showBlast: boolean;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (index: number) => void;
  onToggleLiveFollow: (liveFollow: boolean) => void;
  onToggleCodeDrawer: () => void;
  onSetShowBlast: (next: boolean) => void;
  onRenarrate: (stepIndex: number) => Promise<void>;
  onInspectFile: (relPath: string, line?: number) => void;
}

type PopoverKind = "none" | "steps" | "context" | "cot";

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
  codeDrawerOpen,
  showBlast,
  onPrev,
  onNext,
  onSelect,
  onToggleLiveFollow,
  onToggleCodeDrawer,
  onSetShowBlast,
  onRenarrate,
  onInspectFile
}: GuideDockProps) {
  const [popover, setPopover] = useState<PopoverKind>("none");
  const [pinBlast, setPinBlast] = useState(false);
  const [renarrating, setRenarrating] = useState(false);
  const [copiedCot, setCopiedCot] = useState(false);

  const steps = session?.steps ?? [];
  const activeIndex = session?.activeStepIndex ?? 0;
  const isStreaming = session?.status === "running" || session?.status === "watching";

  // Keep blast highlight synced if user steps while context popover or pin is active
  useEffect(() => {
    if (!activeStep) return;
    if (popover === "context") {
      onSetShowBlast(activeStep.blastRadiusFiles.length > 0 || pinBlast);
    } else if (!pinBlast && showBlast) {
      onSetShowBlast(false);
    }
  }, [activeStep?.id, activeStep?.blastRadiusFiles.length, pinBlast, popover]);

  useEffect(() => {
    if (popover === "none") return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        setPopover("none");
        if (!pinBlast) onSetShowBlast(false);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onSetShowBlast, pinBlast, popover]);

  const togglePopover = (next: Exclude<PopoverKind, "none">) => {
    setPopover((cur) => {
      const resolved = cur === next ? "none" : next;
      if (resolved === "context") {
        onSetShowBlast((activeStep?.blastRadiusFiles.length ?? 0) > 0 || pinBlast);
      } else {
        onSetShowBlast(pinBlast);
      }
      return resolved;
    });
  };

  const closePopover = () => {
    setPopover("none");
    if (!pinBlast) onSetShowBlast(false);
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
    if (!activeStep?.rawReasoning) return;
    try {
      await navigator.clipboard.writeText(activeStep.rawReasoning);
      setCopiedCot(true);
      setTimeout(() => setCopiedCot(false), 1600);
    } catch {
      // Ignore clipboard permission failure
    }
  };

  if (!activeStep) {
    return (
      <div className="guide-dock-wrap">
        <div className="glass-pill guide-empty-pill">
          点击结构图节点查看代码 · 在顶部输入任务或导入 DSH 会话开始导读
        </div>
      </div>
    );
  }

  const blastCount = activeStep.blastRadiusFiles.length;
  const hitCount = activeStep.searchHits?.length ?? 0;
  const primaryBase = fileBasename(activeStep.primaryFile);

  return (
    <div className="guide-dock-wrap" aria-label="步骤解说引导">
      {/* On-Demand Anchored Popover */}
      {popover !== "none" && (
        <div className="guide-popover" role="dialog" aria-label="步骤详情浮层">
          {popover === "steps" && (
            <>
              <div className="guide-popover-head">
                <span>全部思考步骤 ({steps.length})</span>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={closePopover}
                  aria-label="关闭"
                >
                  <X size={13} />
                </button>
              </div>
              <div className="guide-step-list">
                {steps.map((step, idx) => {
                  const shortTitle = step.narrator?.title
                    ? step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "")
                    : step.toolSummary;
                  return (
                    <button
                      key={step.id}
                      type="button"
                      className={`guide-step-row ${idx === activeIndex ? "active" : ""}`}
                      onClick={() => {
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
                        {shortTitle}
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
                <span>这一步的线索与影响面</span>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {blastCount > 0 && (
                    <button
                      type="button"
                      className={`guide-chip-btn ${pinBlast ? "active" : ""}`}
                      onClick={() => {
                        const next = !pinBlast;
                        setPinBlast(next);
                        onSetShowBlast(next || popover === "context");
                      }}
                      title="关闭浮层后仍在结构图高亮影响面"
                    >
                      <Flame size={11} />
                      {pinBlast ? "已常驻图高亮" : "在结构图保持高亮"}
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
                    {activeStep.searchHits!.slice(0, 8).map((hit, i) => (
                      <button
                        key={`${hit.file}:${hit.line ?? i}`}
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
                      {activeStep.blastRadiusFiles.slice(0, 10).map((f) => (
                        <button
                          key={f}
                          type="button"
                          className="file-chip file-chip-amber"
                          onClick={() => {
                            onInspectFile(f);
                            closePopover();
                          }}
                        >
                          波及: {f}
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
                      "先结合结构图连线猜一步，再点击「下一步」对照模型真实路线。"}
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
                  {activeStep.rawReasoning && (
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

      {/* Minimal Floating Bottom Guide Card */}
      <section className="guide-card" aria-label="当前步骤精讲卡片">
        {steps.length > 1 && (
          <div className="guide-progress-strip" aria-label="步骤进度条">
            {steps.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                className={`guide-progress-seg ${
                  idx === activeIndex ? "active" : idx < activeIndex ? "visited" : ""
                }`}
                onClick={() => onSelect(idx)}
                title={`#${idx + 1} ${s.narrator?.title || s.toolSummary}`}
                aria-label={`跳转到第 ${idx + 1} 步`}
              />
            ))}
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
              <div className="guide-title" title={activeStep.narrator.title}>
                {activeStep.narrator.title}
              </div>
            </div>

            <div className="guide-stepper">
              <button
                type="button"
                className="btn btn-sm"
                disabled={activeIndex <= 0}
                onClick={onPrev}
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
              >
                {activeIndex + 1} / {steps.length}
              </button>

              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={activeIndex >= steps.length - 1}
                onClick={onNext}
                title="下一步 (→)"
                aria-label="下一步"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>

          <p className="guide-why">{activeStep.narrator.why}</p>

          <div className="guide-footer">
            <div className="guide-actions">
              <button
                type="button"
                className={`guide-chip-btn ${codeDrawerOpen ? "active" : ""}`}
                disabled={!activeStep.primaryFile && !codeDrawerOpen}
                onClick={onToggleCodeDrawer}
                title="展开或收起右侧聚焦代码抽屉"
              >
                <Code2 size={12} />
                <span>{primaryBase ? `看代码 · ${primaryBase}` : "看代码"}</span>
              </button>

              <button
                type="button"
                className={`guide-chip-btn ${popover === "context" ? "active" : ""}`}
                onClick={() => togglePopover("context")}
                title="按需查看本步搜索命中与下游影响面"
              >
                <Flame size={12} />
                <span>影响与线索</span>
                {blastCount > 0 ? (
                  <span className="chip-count-amber">· {blastCount}</span>
                ) : hitCount > 0 ? (
                  <span className="chip-count-teal">· {hitCount}</span>
                ) : null}
              </button>

              <button
                type="button"
                className={`guide-chip-btn ${popover === "cot" ? "active" : ""}`}
                onClick={() => togglePopover("cot")}
                title="按需查看原始开放思维链与重新精讲"
              >
                <Brain size={12} />
                <span>原始思考</span>
              </button>
            </div>

            {isStreaming && (
              <button
                type="button"
                className={`guide-chip-btn ${session?.liveFollow ? "active" : ""}`}
                onClick={() => onToggleLiveFollow(!(session?.liveFollow ?? true))}
                title="新步骤到达时自动跟随到最新一步"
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
