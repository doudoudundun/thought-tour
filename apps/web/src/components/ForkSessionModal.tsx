import { useEffect, useState, type FormEvent } from "react";
import { GitBranch, Play, X } from "lucide-react";
import type { ReasoningEffort, TourSession } from "@thought-tour/shared";
import type { ActorRunMode } from "../hooks/useWorkbench.js";

export interface ForkSessionModalProps {
  open: boolean;
  session: TourSession;
  initialStepIndex: number;
  defaultGuidance?: string;
  actorModel?: string;
  defaultRunMode: ActorRunMode;
  defaultMaxSteps: number;
  forking: boolean;
  onSubmit: (options: {
    forkStepIndex: number;
    guidance?: string;
    mode: ActorRunMode;
    maxSteps: number;
    actorModel?: string;
    reasoningEffort?: ReasoningEffort;
  }) => Promise<void> | void;
  onClose: () => void;
}

const EFFORT_OPTIONS: ReadonlyArray<{ value: "" | ReasoningEffort; label: string }> = [
  { value: "", label: "沿用当前配置" },
  { value: "off", label: "off" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" }
];

/**
 * Compact progressive-disclosure modal for launching a counterfactual time-travel fork from step K.
 */
export function ForkSessionModal({
  open,
  session,
  initialStepIndex,
  defaultGuidance = "",
  actorModel,
  defaultRunMode,
  defaultMaxSteps,
  forking,
  onSubmit,
  onClose
}: ForkSessionModalProps) {
  const maxIdx = Math.max(0, session.steps.length - 1);
  const clampedStepIndex = Math.max(0, Math.min(initialStepIndex, maxIdx));
  const targetStep = session.steps[clampedStepIndex];

  const [prefixMode, setPrefixMode] = useState<"replace" | "keep">("replace");
  const [guidance, setGuidance] = useState(defaultGuidance);
  const [mode, setMode] = useState<ActorRunMode>(defaultRunMode);
  const [maxSteps, setMaxSteps] = useState(defaultMaxSteps);
  const [modelOverride, setModelOverride] = useState("");
  const [effortOverride, setEffortOverride] = useState<"" | ReasoningEffort>("");

  useEffect(() => {
    if (!open) return;
    setPrefixMode("replace");
    setGuidance(defaultGuidance);
    setMode(defaultRunMode);
    setMaxSteps(defaultMaxSteps);
    setModelOverride("");
    setEffortOverride("");
  }, [open, initialStepIndex, defaultGuidance, defaultRunMode, defaultMaxSteps]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !forking) {
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, forking, onClose]);

  if (!open || !targetStep) return null;

  const computedForkIndex =
    prefixMode === "replace"
      ? clampedStepIndex
      : Math.min(session.steps.length, clampedStepIndex + 1);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (forking) return;
    const trimmedGuidance = guidance.trim();
    const trimmedModel = modelOverride.trim();
    void onSubmit({
      forkStepIndex: computedForkIndex,
      ...(trimmedGuidance ? { guidance: trimmedGuidance } : {}),
      mode,
      maxSteps,
      ...(trimmedModel ? { actorModel: trimmedModel } : {}),
      ...(effortOverride ? { reasoningEffort: effortOverride } : {})
    });
  };

  return (
    <div
      className="fork-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !forking) onClose();
      }}
    >
      <div
        className="fork-modal-panel"
        role="dialog"
        aria-modal="true"
        aria-label="步骤级时间旅行分叉重跑"
      >
        <div className="fork-modal-head">
          <div className="fork-modal-title-wrap">
            <span className="fork-modal-title">
              <GitBranch size={14} />
              <span>从步骤 #{clampedStepIndex + 1} 分叉重跑</span>
            </span>
            <small className="fork-modal-sub input-mono">
              {targetStep.narrator.title || targetStep.toolSummary}
            </small>
          </div>
          <button
            type="button"
            className="btn-icon"
            disabled={forking}
            onClick={onClose}
            aria-label="关闭分叉弹窗"
          >
            <X size={14} />
          </button>
        </div>

        <form className="fork-modal-body" onSubmit={handleSubmit}>
          <div className="fork-field-group">
            <span className="fork-field-label">分叉切入点</span>
            <div className="seg-control">
              <button
                type="button"
                className={`seg-option${prefixMode === "replace" ? " active" : ""}`}
                onClick={() => setPrefixMode("replace")}
              >
                从 #{clampedStepIndex + 1} 重跑（替换该步起分支）
              </button>
              <button
                type="button"
                className={`seg-option${prefixMode === "keep" ? " active" : ""}`}
                onClick={() => setPrefixMode("keep")}
              >
                保留 #{clampedStepIndex + 1} 并在之后分叉
              </button>
            </div>
            <p className="fork-field-hint input-mono">
              {`将冻结前 ${computedForkIndex} 步历史与缓存，从新分支第 #${computedForkIndex + 1} 步继续探索`}
            </p>
          </div>

          <label className="fork-field-group">
            <span className="fork-field-label">反事实纠偏指令（可选）</span>
            <textarea
              className="input fork-guidance-input"
              rows={3}
              value={guidance}
              onChange={(e) => setGuidance(e.target.value)}
              placeholder="例如：跳过整文件翻页，直接用 find_references 核查调用方，或聚焦检查 src/..."
            />
          </label>

          <div className="fork-overrides-grid">
            <label className="fork-field-group">
              <span className="fork-field-label">执行模式</span>
              <select
                className="select"
                value={mode}
                onChange={(e) => setMode(e.target.value as ActorRunMode)}
              >
                <option value="auto">自动（优先当前配置通道）</option>
                <option value="acp-agent">仅 ACP Agent</option>
                <option value="open-cot-api">仅 Open-CoT API</option>
                <option value="local-guided">本地静态图谱引导</option>
              </select>
            </label>

            <label className="fork-field-group">
              <span className="fork-field-label">新增步数上限</span>
              <select
                className="select input-mono"
                value={maxSteps}
                onChange={(e) => setMaxSteps(Number(e.target.value))}
              >
                <option value={8}>8 步</option>
                <option value={16}>16 步</option>
                <option value={32}>32 步</option>
                <option value={60}>60 步</option>
              </select>
            </label>

            <label className="fork-field-group">
              <span className="fork-field-label">模型覆盖（可选）</span>
              <input
                type="text"
                className="input input-mono"
                value={modelOverride}
                onChange={(e) => setModelOverride(e.target.value)}
                placeholder={actorModel || "沿用当前 Actor 模型"}
                disabled={mode === "local-guided"}
              />
            </label>

            <label className="fork-field-group">
              <span className="fork-field-label">推理强度</span>
              <select
                className="select input-mono"
                value={effortOverride}
                onChange={(e) => setEffortOverride(e.target.value as "" | ReasoningEffort)}
                disabled={mode === "local-guided"}
              >
                {EFFORT_OPTIONS.map((opt) => (
                  <option key={opt.label} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="fork-modal-foot">
            <button
              type="button"
              className="btn"
              disabled={forking}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={forking}
            >
              <Play size={12} />
              <span>{forking ? "分叉启动中…" : "开始分叉探索"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
