import { useState } from "react";
import {
  BrainCircuit,
  Check,
  Copy,
  Flame,
  HelpCircle,
  Search,
  Sparkles
} from "lucide-react";
import type { TourSession, TourStep } from "@thought-tour/shared";

interface NarratorPanelProps {
  session: TourSession | null;
  activeStep: TourStep | null;
  onRenarrate: (stepIndex: number) => Promise<void>;
  onInspectFile: (relPath: string, line?: number) => void;
}

export function NarratorPanel({
  session,
  activeStep,
  onRenarrate,
  onInspectFile
}: NarratorPanelProps) {
  const [renarrating, setRenarrating] = useState(false);
  const [copiedCot, setCopiedCot] = useState(false);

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

  return (
    <aside className="panel column-panel" aria-label="插件解说模型指南">
      <div className="column-header">
        <div className="column-title">
          <Sparkles size={15} style={{ color: "var(--accent)" }} />
          <span>插件解说模型 · Narrator Guide</span>
        </div>

        {activeStep && (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span
              className={`badge ${
                activeStep.narrator.source === "llm" ? "badge-accent" : ""
              }`}
            >
              {activeStep.narrator.source === "llm"
                ? `插件精讲 · ${activeStep.narrator.model || "LLM"}`
                : activeStep.narrator.status === "pending"
                  ? "插件精讲生成中…"
                  : "即时规则解说"}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={renarrating}
              onClick={() => void handleRenarrate()}
              title="用当前配置的插件解说模型重新生成这一步解释"
            >
              {renarrating ? "精讲中…" : "重新精讲"}
            </button>
          </div>
        )}
      </div>

      {!activeStep ? (
        <div className="empty-state">
          <BrainCircuit size={28} style={{ color: "var(--text-dim)" }} />
          <div>
            模型每思考一步、每搜索或读一段代码，这里会立刻告诉你「为什么要这么做」，并可展开查看原始开放思维链。
          </div>
        </div>
      ) : (
        <div className="column-body narrator-scroll">
          {/* Why Box */}
          <div className="why-card">
            <div className="why-kicker">
              <span>为什么要这么做 · {activeStep.toolSummary}</span>
              <span>
                步骤 {activeStep.index + 1} / {session?.steps.length ?? 1}
              </span>
            </div>
            <div className="why-title">{activeStep.narrator.title}</div>
            <div className="why-text">{activeStep.narrator.why}</div>
          </div>

          {/* What Found + Search Hits */}
          <div className="info-card">
            <div className="info-card-title">
              <span>这一步做了什么 & 发现了什么</span>
              <span className="input-mono" style={{ fontSize: 10.5 }}>
                {activeStep.toolName || activeStep.actionKind}
              </span>
            </div>
            <div style={{ fontSize: 12, color: "var(--text)" }}>
              {activeStep.narrator.whatFound}
            </div>

            {activeStep.searchHits && activeStep.searchHits.length > 0 && (
              <div className="chip-list">
                {activeStep.searchHits.slice(0, 8).map((hit, i) => (
                  <button
                    key={`${hit.file}:${hit.line ?? i}`}
                    type="button"
                    className="file-chip file-chip-teal"
                    onClick={() => onInspectFile(hit.file, hit.line)}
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

          {/* Architecture & Blast Radius */}
          {(activeStep.narrator.architectureNote ||
            activeStep.blastRadiusFiles.length > 0) && (
            <div className="info-card">
              <div className="info-card-title">
                <span>架构位置 & 下游影响面（Blast Radius）</span>
                <Flame size={13} style={{ color: "var(--amber)" }} />
              </div>
              {activeStep.narrator.architectureNote && (
                <div style={{ fontSize: 12, color: "var(--text)" }}>
                  {activeStep.narrator.architectureNote}
                </div>
              )}
              {activeStep.blastRadiusFiles.length > 0 && (
                <div className="chip-list">
                  {activeStep.blastRadiusFiles.slice(0, 10).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className="file-chip file-chip-amber"
                      onClick={() => onInspectFile(f)}
                    >
                      波及: {f}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Discarded Hypothesis */}
          {activeStep.narrator.discardedHypothesis && (
            <div className="info-card">
              <div className="info-card-title">
                <span>思维链里排除/修正的思路</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--amber)" }}>
                {activeStep.narrator.discardedHypothesis}
              </div>
            </div>
          )}

          {/* Socratic Question */}
          {activeStep.narrator.socraticQuestion && (
            <details className="fold-card">
              <summary>
                <HelpCircle
                  size={13}
                  style={{
                    color: "var(--violet)",
                    marginRight: 5,
                    verticalAlign: "-2px"
                  }}
                />
                苏格拉底小自测：{activeStep.narrator.socraticQuestion}
              </summary>
              <div
                style={{
                  marginTop: 7,
                  fontSize: 12,
                  color: "var(--text-muted)",
                  lineHeight: 1.55
                }}
              >
                {activeStep.narrator.socraticHint ||
                  "可以结合左侧结构图的上下游连线先猜一步，再点击「下一步 →」对照模型真实路线。"}
              </div>
            </details>
          )}

          {/* Raw Open CoT */}
          <details className="fold-card">
            <summary>
              展开原始开放思维链（Raw CoT ·{" "}
              {activeStep.rawReasoning ? `${activeStep.rawReasoning.length} 字符` : "无"}）
            </summary>
            {activeStep.rawReasoning ? (
              <>
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopyCot()}
                  >
                    {copiedCot ? <Check size={12} /> : <Copy size={12} />}
                    {copiedCot ? "已复制" : "复制思维链"}
                  </button>
                </div>
                <pre className="cot-body">{activeStep.rawReasoning}</pre>
              </>
            ) : (
              <div className="cot-body">该步骤未附带额外推理文本（纯工具/摘要节点）。</div>
            )}
          </details>

          {/* Tool Output Preview if present */}
          {activeStep.toolOutputPreview && (
            <details className="fold-card">
              <summary>查看本步工具原始返回片段</summary>
              <pre className="cot-body">{activeStep.toolOutputPreview}</pre>
            </details>
          )}
        </div>
      )}
    </aside>
  );
}
