import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, ShieldCheck, X } from "lucide-react";
import type {
  DshProviderPreset,
  DualModelConfigSummary,
  ProviderSourceKind,
  ReasoningEffort
} from "@thought-tour/shared";
import type { ConfigUpdatePayload } from "../hooks/useWorkbench.js";
import { formatContextWindow, formatHost } from "../lib/drawerFormat.js";

interface ConfigDrawerProps {
  open: boolean;
  config: DualModelConfigSummary | null;
  dshProviders: DshProviderPreset[];
  runMode?: "auto" | "open-cot-api" | "local-guided";
  actorMaxSteps?: number;
  onChangeRunMode?: (mode: "auto" | "open-cot-api" | "local-guided") => void;
  onChangeActorMaxSteps?: (maxSteps: number) => void;
  onClose: () => void;
  onSave: (payload: ConfigUpdatePayload) => Promise<void>;
}

const MAX_STEP_OPTIONS = [16, 32, 60] as const;

type ConfigTab = "actor" | "narrator" | "credentials";

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "off", label: "关闭" },
  { value: "low", label: "low" },
  { value: "medium", label: "med" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" }
];

const RUN_MODE_OPTIONS: Array<{
  value: "auto" | "open-cot-api" | "local-guided";
  label: string;
  hint: string;
}> = [
  {
    value: "auto",
    label: "自动优选",
    hint: "优先复用已发现的 Agent 资源或自定义端点运行开放思维链，无凭证时自动回退本地图谱演练。"
  },
  {
    value: "open-cot-api",
    label: "开放思维链",
    hint: "严格通过远程模型 API 实时获取开放思维链，未配密钥或端点不可用时将直接提示错误。"
  },
  {
    value: "local-guided",
    label: "本地零 Key",
    hint: "仅使用本机图谱分析器演练核心链路，不发起外部 API 请求，也无需配置密钥。"
  }
];

const MANUAL_PRESETS: Array<{ id: string; label: string; baseUrl: string; model: string }> = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4" },
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner" },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-r1" },
  { id: "gemini", label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-pro" },
  { id: "dashscope", label: "百炼 Qwen", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwq-plus" },
  { id: "ollama", label: "Ollama 本地", baseUrl: "http://127.0.0.1:11434/v1", model: "deepseek-r1:14b" }
];

const SOURCE_FILTERS: Array<{ kind: ProviderSourceKind; label: string }> = [
  { kind: "dsh", label: "DSH" },
  { kind: "codex", label: "Codex" },
  { kind: "env", label: "环境变量" },
  { kind: "preset", label: "内置预设" }
];

function buildModelSpecLine(
  preset: DshProviderPreset | undefined,
  modelId: string
): string | null {
  if (!preset) return null;
  const selectedModel = preset.models.find((m) => m.id === modelId);
  const ctx = formatContextWindow(selectedModel?.contextWindow);
  const parts = [
    preset.sourceLabel || null,
    ctx ? `${ctx} 上下文` : null,
    selectedModel?.supportsReasoning ? "支持原生推理" : null,
    preset.apiStyle,
    preset.apiKeyEnv ? `环境变量 ${preset.apiKeyEnv}` : null
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function ConfigDrawer({
  open,
  config,
  dshProviders,
  runMode = "auto",
  actorMaxSteps = 16,
  onChangeRunMode,
  onChangeActorMaxSteps,
  onClose,
  onSave
}: ConfigDrawerProps) {
  const [actorSource, setActorSource] = useState<"dsh" | "manual">("dsh");
  const [actorProviderId, setActorProviderId] = useState("");
  const [actorModel, setActorModel] = useState("");
  const [actorBaseUrl, setActorBaseUrl] = useState("");
  const [actorApiKey, setActorApiKey] = useState("");
  const [actorEffort, setActorEffort] = useState<ReasoningEffort>("medium");

  const [narratorEnabled, setNarratorEnabled] = useState(true);
  const [narratorLang, setNarratorLang] = useState<"zh" | "en">("zh");
  const [narratorSource, setNarratorSource] = useState<"dsh" | "manual">("dsh");
  const [narratorProviderId, setNarratorProviderId] = useState("");
  const [narratorModel, setNarratorModel] = useState("");
  const [narratorBaseUrl, setNarratorBaseUrl] = useState("");
  const [narratorApiKey, setNarratorApiKey] = useState("");
  const [narratorEffort, setNarratorEffort] = useState<ReasoningEffort>("off");

  const [saving, setSaving] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [activeTab, setActiveTab] = useState<ConfigTab>("actor");
  const [resourceFilter, setResourceFilter] = useState<"all" | ProviderSourceKind>("all");
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!config || !open) return;
    setActiveTab("actor");
    setResourceFilter("all");
    setActorSource(config.actor.source);
    setActorProviderId(config.actor.dshProviderId ?? dshProviders[0]?.providerId ?? "");
    setActorModel(config.actor.model);
    setActorBaseUrl(config.actor.baseUrl);
    setActorApiKey("");
    setActorEffort(config.actor.reasoningEffort ?? "medium");

    setNarratorEnabled(config.narrator.enabled);
    setNarratorLang(config.narrator.language);
    setNarratorSource(config.narrator.source);
    setNarratorProviderId(
      config.narrator.dshProviderId ?? dshProviders[0]?.providerId ?? ""
    );
    setNarratorModel(config.narrator.model);
    setNarratorBaseUrl(config.narrator.baseUrl);
    setNarratorApiKey("");
    setNarratorEffort(config.narrator.reasoningEffort ?? "off");
    setSavedTip(false);
    setExpandedProviders({});
  }, [config, dshProviders, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const sortedProviders = [...dshProviders].sort(
    (a, b) => Number(b.hasCredential) - Number(a.hasCredential)
  );
  const readyProviderCount = dshProviders.filter((p) => p.hasCredential).length;
  const activeActorPreset = dshProviders.find((p) => p.providerId === actorProviderId);
  const activeNarratorPreset = dshProviders.find(
    (p) => p.providerId === narratorProviderId
  );

  const sourceCounts: Record<ProviderSourceKind, number> = {
    dsh: 0,
    codex: 0,
    env: 0,
    preset: 0
  };
  for (const p of dshProviders) {
    sourceCounts[p.sourceKind ?? "preset"] += 1;
  }
  const availableSources = SOURCE_FILTERS.filter((s) => sourceCounts[s.kind] > 0);
  const filteredResources = sortedProviders.filter(
    (p) => resourceFilter === "all" || (p.sourceKind ?? "preset") === resourceFilter
  );

  const handleActorPresetChange = (providerId: string) => {
    setActorProviderId(providerId);
    const preset = dshProviders.find((p) => p.providerId === providerId);
    if (preset) {
      setActorBaseUrl(preset.baseUrl);
      if (preset.models.length > 0) {
        setActorModel(preset.models[0].id);
      }
    }
  };

  const handleNarratorPresetChange = (providerId: string) => {
    setNarratorProviderId(providerId);
    const preset = dshProviders.find((p) => p.providerId === providerId);
    if (preset) {
      setNarratorBaseUrl(preset.baseUrl);
      if (preset.models.length > 0) {
        setNarratorModel(preset.models[0].id);
      }
    }
  };

  const applyProviderToRole = (provider: DshProviderPreset, role: "actor" | "narrator") => {
    const useManualForPreset = !provider.hasCredential && provider.sourceKind === "preset";
    if (role === "actor") {
      if (useManualForPreset) {
        setActorSource("manual");
        setActorBaseUrl(provider.baseUrl);
        if (provider.models[0]?.id) setActorModel(provider.models[0].id);
      } else {
        setActorSource("dsh");
        handleActorPresetChange(provider.providerId);
      }
      setActiveTab("actor");
    } else {
      if (useManualForPreset) {
        setNarratorSource("manual");
        setNarratorBaseUrl(provider.baseUrl);
        if (provider.models[0]?.id) setNarratorModel(provider.models[0].id);
      } else {
        setNarratorSource("dsh");
        handleNarratorPresetChange(provider.providerId);
      }
      setActiveTab("narrator");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave({
        actor:
          actorSource === "dsh"
            ? {
                source: "dsh",
                dshProviderId: actorProviderId,
                model: actorModel,
                reasoningEffort: actorEffort
              }
            : {
                source: "manual",
                baseUrl: actorBaseUrl,
                model: actorModel,
                apiKey: actorApiKey || undefined,
                reasoningEffort: actorEffort
              },
        narrator: {
          enabled: narratorEnabled,
          language: narratorLang,
          ...(narratorSource === "dsh"
            ? {
                source: "dsh",
                dshProviderId: narratorProviderId,
                model: narratorModel,
                reasoningEffort: narratorEffort
              }
            : {
                source: "manual",
                baseUrl: narratorBaseUrl,
                model: narratorModel,
                apiKey: narratorApiKey || undefined,
                reasoningEffort: narratorEffort
              })
        }
      });
      setSavedTip(true);
      setTimeout(() => onClose(), 450);
    } finally {
      setSaving(false);
    }
  };

  const actorReady =
    actorSource === "dsh"
      ? Boolean(activeActorPreset?.hasCredential)
      : Boolean(
          actorBaseUrl.trim() &&
            actorModel.trim() &&
            (actorApiKey.trim() || config?.actor.hasApiKey)
        );
  const narratorReady =
    narratorSource === "dsh"
      ? Boolean(activeNarratorPreset?.hasCredential)
      : Boolean(
          narratorBaseUrl.trim() &&
            narratorModel.trim() &&
            (narratorApiKey.trim() || config?.narrator.hasApiKey)
        );

  const actorSpecLine =
    actorSource === "dsh" ? buildModelSpecLine(activeActorPreset, actorModel) : null;
  const narratorSpecLine =
    narratorSource === "dsh" ? buildModelSpecLine(activeNarratorPreset, narratorModel) : null;
  const activeRunModeMeta =
    RUN_MODE_OPTIONS.find((item) => item.value === runMode) ?? RUN_MODE_OPTIONS[0];

  const isDirty = Boolean(
    config &&
      (actorSource !== config.actor.source ||
        (actorSource === "dsh" &&
          actorProviderId !== (config.actor.dshProviderId ?? dshProviders[0]?.providerId ?? "")) ||
        (actorSource === "manual" && actorBaseUrl !== config.actor.baseUrl) ||
        actorModel !== config.actor.model ||
        actorApiKey.trim() !== "" ||
        actorEffort !== (config.actor.reasoningEffort ?? "medium") ||
        narratorEnabled !== config.narrator.enabled ||
        narratorLang !== config.narrator.language ||
        narratorSource !== config.narrator.source ||
        (narratorSource === "dsh" &&
          narratorProviderId !==
            (config.narrator.dshProviderId ?? dshProviders[0]?.providerId ?? "")) ||
        (narratorSource === "manual" && narratorBaseUrl !== config.narrator.baseUrl) ||
        narratorModel !== config.narrator.model ||
        narratorApiKey.trim() !== "" ||
        narratorEffort !== (config.narrator.reasoningEffort ?? "off"))
  );

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <form
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="config-drawer-title"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="drawer-header">
          <div className="drawer-header-text">
            <h2 id="config-drawer-title" className="drawer-title">
              模型与资源配置
            </h2>
            <p className="drawer-subtitle">
              自动汇聚本机 Agent 配置（DSH / Codex）与环境变量，明文密钥仅留服务端
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost drawer-close-btn"
            onClick={onClose}
            aria-label="关闭设置抽屉"
          >
            <X size={15} />
          </button>
        </div>

        <div className="config-summary-strip">
          <button
            type="button"
            className={`config-summary-cell${activeTab === "actor" ? " is-active" : ""}`}
            onClick={() => setActiveTab("actor")}
          >
            <div className="config-summary-top">
              <span className="summary-role-label">主执行 · Actor</span>
              <span className={`status-indicator ${actorReady ? "is-ok" : "is-warn"}`}>
                <span
                  className={`status-dot ${actorReady ? "is-ok" : "is-warn"}`}
                  aria-hidden="true"
                />
                {actorReady ? "已就绪" : "未配密钥"}
              </span>
            </div>
            <div className="config-summary-model input-mono">
              {actorModel || "未选择模型"}
            </div>
            <div className="config-summary-sub">
              {actorSource === "dsh"
                ? activeActorPreset?.displayName || actorProviderId || "已发现资源"
                : formatHost(actorBaseUrl) || "自定义端点"}
            </div>
          </button>

          <button
            type="button"
            className={`config-summary-cell${activeTab === "narrator" ? " is-active" : ""}`}
            onClick={() => setActiveTab("narrator")}
          >
            <div className="config-summary-top">
              <span className="summary-role-label">插件解说 · Narrator</span>
              {narratorEnabled ? (
                <span className={`status-indicator ${narratorReady ? "is-ok" : "is-warn"}`}>
                  <span
                    className={`status-dot ${narratorReady ? "is-ok" : "is-warn"}`}
                    aria-hidden="true"
                  />
                  {narratorReady ? "已就绪" : "未配密钥"}
                </span>
              ) : (
                <span className="status-indicator is-dim">
                  <span className="status-dot is-dim" aria-hidden="true" />
                  已关闭
                </span>
              )}
            </div>
            <div className="config-summary-model input-mono">
              {narratorEnabled ? narratorModel || "未选择模型" : "仅本地启发式摘要"}
            </div>
            <div className="config-summary-sub">
              {narratorEnabled
                ? `${narratorLang === "zh" ? "中文" : "EN"} · ${
                    narratorSource === "dsh"
                      ? activeNarratorPreset?.displayName || narratorProviderId || "已发现资源"
                      : formatHost(narratorBaseUrl) || "自定义端点"
                  }`
                : "不消耗模型调用额度"}
            </div>
          </button>
        </div>

        <div className="drawer-tabs" role="tablist" aria-label="配置分组">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "actor"}
            className={`drawer-tab-btn${activeTab === "actor" ? " active" : ""}`}
            onClick={() => setActiveTab("actor")}
          >
            <span>执行与模型</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "narrator"}
            className={`drawer-tab-btn${activeTab === "narrator" ? " active" : ""}`}
            onClick={() => setActiveTab("narrator")}
          >
            <span>插件解说</span>
            <span className="drawer-tab-count">{narratorEnabled ? "开" : "关"}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "credentials"}
            className={`drawer-tab-btn${activeTab === "credentials" ? " active" : ""}`}
            onClick={() => setActiveTab("credentials")}
          >
            <span>资源与凭证</span>
            <span className="drawer-tab-count">
              {readyProviderCount}/{dshProviders.length}
            </span>
          </button>
        </div>

        <div className="drawer-body">
          {activeTab === "actor" && (
            <>
              {onChangeRunMode && (
                <section className="drawer-section">
                  <div className="drawer-section-head">
                    <h3 className="drawer-section-title">任务执行模式</h3>
                  </div>

                  <div className="field-group">
                    <label className="field-label">回车发起探索时优先采用</label>
                    <div
                      className="seg-control"
                      role="radiogroup"
                      aria-label="任务执行模式"
                    >
                      {RUN_MODE_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={runMode === opt.value}
                          className={`seg-option${runMode === opt.value ? " active" : ""}`}
                          onClick={() => onChangeRunMode(opt.value)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <p className="field-hint">{activeRunModeMeta.hint}</p>
                  </div>

                  {onChangeActorMaxSteps && (
                    <div className="field-group">
                      <label className="field-label">单轮最大探索步数（长任务深度）</label>
                      <div
                        className="seg-control"
                        role="radiogroup"
                        aria-label="单轮最大探索步数"
                      >
                        {MAX_STEP_OPTIONS.map((count) => (
                          <button
                            key={count}
                            type="button"
                            role="radio"
                            aria-checked={actorMaxSteps === count}
                            className={`seg-option${actorMaxSteps === count ? " active" : ""}`}
                            onClick={() => onChangeActorMaxSteps(count)}
                          >
                            {count} 步
                          </button>
                        ))}
                      </div>
                      <p className="field-hint">
                        较复杂仓库可选 32 或 60 步，系统会在超长上下文时自动折叠早期工具输出。
                      </p>
                    </div>
                  )}
                </section>
              )}

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">主执行模型（Actor · 开放思维链探索）</h3>
                  <span
                    className={`status-indicator ${
                      config?.actor.hasApiKey ? "is-ok" : "is-dim"
                    }`}
                  >
                    <span
                      className={`status-dot ${
                        config?.actor.hasApiKey ? "is-ok" : "is-dim"
                      }`}
                      aria-hidden="true"
                    />
                    {config?.actor.hasApiKey
                      ? `已认证 ${config.actor.maskedApiKey}`
                      : "未认证"}
                  </span>
                </div>

                <div className="field-group">
                  <label className="field-label">凭证来源</label>
                  <div
                    className="seg-control"
                    role="radiogroup"
                    aria-label="主执行模型凭证来源"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={actorSource === "dsh"}
                      className={`seg-option${actorSource === "dsh" ? " active" : ""}`}
                      onClick={() => setActorSource("dsh")}
                    >
                      已发现资源
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={actorSource === "manual"}
                      className={`seg-option${actorSource === "manual" ? " active" : ""}`}
                      onClick={() => setActorSource("manual")}
                    >
                      自定义端点
                    </button>
                  </div>
                </div>

                {actorSource === "dsh" ? (
                  <>
                    <div className="field-group">
                      <label className="field-label">模型服务商（Provider）</label>
                      <select
                        className="select"
                        value={actorProviderId}
                        onChange={(e) => handleActorPresetChange(e.target.value)}
                      >
                        {sortedProviders.map((p) => (
                          <option key={p.providerId} value={p.providerId}>
                            {p.sourceLabel ? `[${p.sourceLabel}] ` : ""}
                            {p.displayName} ({p.providerId} · {p.apiStyle}){" "}
                            {p.hasCredential ? "✓" : "未配Key"}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="field-group">
                      <label className="field-label">模型 ID</label>
                      {activeActorPreset && activeActorPreset.models.length > 0 ? (
                        <select
                          className="select input-mono"
                          value={actorModel}
                          onChange={(e) => setActorModel(e.target.value)}
                        >
                          {activeActorPreset.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name} ({m.id})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          className="input input-mono"
                          value={actorModel}
                          onChange={(e) => setActorModel(e.target.value)}
                          placeholder="deepseek-v4.1-flash"
                        />
                      )}
                      {actorSpecLine && <div className="model-spec-line">{actorSpecLine}</div>}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="preset-quick-row">
                      <span className="preset-quick-label">快速填充：</span>
                      {MANUAL_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className="preset-quick-btn"
                          onClick={() => {
                            setActorBaseUrl(preset.baseUrl);
                            setActorModel(preset.model);
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="field-group">
                      <label className="field-label">Base URL</label>
                      <input
                        className="input input-mono"
                        value={actorBaseUrl}
                        onChange={(e) => setActorBaseUrl(e.target.value)}
                        placeholder="https://api.deepseek.com/v1"
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">模型 ID</label>
                      <input
                        className="input input-mono"
                        value={actorModel}
                        onChange={(e) => setActorModel(e.target.value)}
                        placeholder="deepseek-reasoner"
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">API Key</label>
                      <input
                        type="password"
                        className="input input-mono"
                        value={actorApiKey}
                        onChange={(e) => setActorApiKey(e.target.value)}
                        placeholder={config?.actor.maskedApiKey || "sk-..."}
                      />
                      <p className="field-hint">留空保留当前已存密钥</p>
                    </div>
                  </>
                )}

                <div className="field-group">
                  <label className="field-label">思维链强度（Reasoning Effort）</label>
                  <div
                    className="seg-control seg-control-effort"
                    role="radiogroup"
                    aria-label="主执行思维链强度"
                  >
                    {EFFORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={actorEffort === opt.value}
                        className={`seg-option${actorEffort === opt.value ? " active" : ""}`}
                        onClick={() => setActorEffort(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            </>
          )}

          {activeTab === "narrator" && (
            <section className="drawer-section">
              <div className="drawer-section-head">
                <h3 className="drawer-section-title">插件解说模型（Narrator · 契约与避坑）</h3>
                <div className="toggle-switch-wrap">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={narratorEnabled}
                    aria-label="启用精讲"
                    className={`toggle-switch${narratorEnabled ? " is-on" : ""}`}
                    onClick={() => setNarratorEnabled((v) => !v)}
                  >
                    <span className="toggle-thumb" />
                  </button>
                  <span className="toggle-label">启用精讲</span>
                </div>
              </div>

              {!narratorEnabled && (
                <div className="drawer-muted-banner">
                  关闭后将仅使用本地启发式规则生成步骤摘要，不消耗额外模型额度。
                </div>
              )}

              <div className={`drawer-fields${!narratorEnabled ? " is-dimmed" : ""}`}>
                <div className="field-group">
                  <label className="field-label">解说语言</label>
                  <div
                    className="seg-control"
                    role="radiogroup"
                    aria-label="解说语言"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={narratorLang === "zh"}
                      className={`seg-option${narratorLang === "zh" ? " active" : ""}`}
                      onClick={() => setNarratorLang("zh")}
                    >
                      简体中文
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={narratorLang === "en"}
                      className={`seg-option${narratorLang === "en" ? " active" : ""}`}
                      onClick={() => setNarratorLang("en")}
                    >
                      English
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <label className="field-label">凭证来源</label>
                  <div
                    className="seg-control"
                    role="radiogroup"
                    aria-label="解说模型凭证来源"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={narratorSource === "dsh"}
                      className={`seg-option${narratorSource === "dsh" ? " active" : ""}`}
                      onClick={() => setNarratorSource("dsh")}
                    >
                      已发现资源
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={narratorSource === "manual"}
                      className={`seg-option${narratorSource === "manual" ? " active" : ""}`}
                      onClick={() => setNarratorSource("manual")}
                    >
                      自定义端点
                    </button>
                  </div>
                </div>

                {narratorSource === "dsh" ? (
                  <>
                    <div className="field-group">
                      <label className="field-label">模型服务商（Provider）</label>
                      <select
                        className="select"
                        value={narratorProviderId}
                        onChange={(e) => handleNarratorPresetChange(e.target.value)}
                      >
                        {sortedProviders.map((p) => (
                          <option key={p.providerId} value={p.providerId}>
                            {p.sourceLabel ? `[${p.sourceLabel}] ` : ""}
                            {p.displayName} ({p.providerId} · {p.apiStyle}){" "}
                            {p.hasCredential ? "✓" : "未配Key"}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="field-group">
                      <label className="field-label">解说模型 ID</label>
                      {activeNarratorPreset && activeNarratorPreset.models.length > 0 ? (
                        <select
                          className="select input-mono"
                          value={narratorModel}
                          onChange={(e) => setNarratorModel(e.target.value)}
                        >
                          {activeNarratorPreset.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name} ({m.id})
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          className="input input-mono"
                          value={narratorModel}
                          onChange={(e) => setNarratorModel(e.target.value)}
                          placeholder="deepseek-v4.1-flash"
                        />
                      )}
                      {narratorSpecLine && (
                        <div className="model-spec-line">{narratorSpecLine}</div>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="preset-quick-row">
                      <span className="preset-quick-label">快速填充：</span>
                      {MANUAL_PRESETS.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className="preset-quick-btn"
                          onClick={() => {
                            setNarratorBaseUrl(preset.baseUrl);
                            setNarratorModel(preset.model);
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="field-group">
                      <label className="field-label">Base URL</label>
                      <input
                        className="input input-mono"
                        value={narratorBaseUrl}
                        onChange={(e) => setNarratorBaseUrl(e.target.value)}
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">模型 ID</label>
                      <input
                        className="input input-mono"
                        value={narratorModel}
                        onChange={(e) => setNarratorModel(e.target.value)}
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">API Key</label>
                      <input
                        type="password"
                        className="input input-mono"
                        value={narratorApiKey}
                        onChange={(e) => setNarratorApiKey(e.target.value)}
                        placeholder={config?.narrator.maskedApiKey || "sk-..."}
                      />
                      <p className="field-hint">留空保留旧值</p>
                    </div>
                  </>
                )}

                <div className="field-group">
                  <label className="field-label">解说推理强度</label>
                  <div
                    className="seg-control seg-control-effort"
                    role="radiogroup"
                    aria-label="解说推理强度"
                  >
                    {EFFORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={narratorEffort === opt.value}
                        className={`seg-option${narratorEffort === opt.value ? " active" : ""}`}
                        onClick={() => setNarratorEffort(opt.value)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}

          {activeTab === "credentials" && (
            <section className="drawer-section">
              <div className="drawer-section-head">
                <h3 className="drawer-section-title">模型资源与凭证通道</h3>
                <span className="status-indicator is-ok">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>
                    {readyProviderCount}/{dshProviders.length} 就绪
                  </span>
                </span>
              </div>

              {dshProviders.length === 0 ? (
                <div className="drawer-empty-inline">
                  <p>
                    未检测到 ~/.dsh、~/.codex 或环境变量中的模型通道，可直接配置 OpenAI 兼容端点或使用零 Key 本地图谱演练。
                  </p>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setActorSource("manual");
                      setActiveTab("actor");
                    }}
                  >
                    去配置自定义端点
                  </button>
                </div>
              ) : (
                <>
                  {availableSources.length > 1 && (
                    <div
                      className="seg-control resource-source-filter"
                      role="radiogroup"
                      aria-label="按资源来源筛选"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={resourceFilter === "all"}
                        className={`seg-option${resourceFilter === "all" ? " active" : ""}`}
                        onClick={() => setResourceFilter("all")}
                      >
                        全部 ({dshProviders.length})
                      </button>
                      {availableSources.map((src) => (
                        <button
                          key={src.kind}
                          type="button"
                          role="radio"
                          aria-checked={resourceFilter === src.kind}
                          className={`seg-option${resourceFilter === src.kind ? " active" : ""}`}
                          onClick={() => setResourceFilter(src.kind)}
                        >
                          {src.label} ({sourceCounts[src.kind]})
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="resource-list">
                    {filteredResources.map((p) => {
                      const isExpanded = Boolean(expandedProviders[p.providerId]);
                      const visibleModels = isExpanded ? p.models : p.models.slice(0, 4);
                      const hiddenCount = p.models.length - visibleModels.length;
                      const isActorCurrent =
                        actorSource === "dsh" && actorProviderId === p.providerId;
                      const isNarratorCurrent =
                        narratorSource === "dsh" && narratorProviderId === p.providerId;

                      const metaParts = [
                        p.sourceLabel || null,
                        formatHost(p.baseUrl),
                        p.apiStyle,
                        p.apiKeyEnv || null,
                        `${p.models.length} 个模型`,
                        p.hasCustomHeaders ? "含自定义头" : null
                      ]
                        .filter(Boolean)
                        .join(" · ");

                      return (
                        <div key={p.providerId} className="resource-row">
                          <div className="resource-row-head">
                            <div className="resource-name-wrap">
                              <span className="resource-title">{p.displayName}</span>
                              <code className="resource-id input-mono">{p.providerId}</code>
                            </div>
                            <span
                              className={`status-indicator ${p.hasCredential ? "is-ok" : "is-warn"}`}
                            >
                              <span
                                className={`status-dot ${p.hasCredential ? "is-ok" : "is-warn"}`}
                                aria-hidden="true"
                              />
                              {p.hasCredential ? "凭证就绪" : "缺环境变量"}
                            </span>
                          </div>

                          <div className="resource-meta input-mono" title={p.baseUrl}>
                            {metaParts}
                          </div>

                          {p.models.length > 0 && (
                            <div className="resource-models">
                              {visibleModels.map((m) => {
                                const ctx = formatContextWindow(m.contextWindow);
                                return (
                                  <div key={m.id} className="resource-model-row">
                                    <span className="resource-model-id input-mono" title={m.name}>
                                      {m.id}
                                    </span>
                                    <span className="resource-model-attrs">
                                      {ctx && <span className="resource-model-ctx">{ctx}</span>}
                                      {m.supportsReasoning && (
                                        <span className="resource-model-reason">推理</span>
                                      )}
                                    </span>
                                  </div>
                                );
                              })}
                              {p.models.length > 4 && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost resource-expand-btn"
                                  onClick={() =>
                                    setExpandedProviders((prev) => ({
                                      ...prev,
                                      [p.providerId]: !isExpanded
                                    }))
                                  }
                                >
                                  {isExpanded ? "收起模型列表" : `+${hiddenCount} 更多`}
                                </button>
                              )}
                            </div>
                          )}

                          <div className="resource-actions">
                            <button
                              type="button"
                              className={`btn btn-sm${isActorCurrent ? " is-selected-role" : ""}`}
                              onClick={() => applyProviderToRole(p, "actor")}
                            >
                              {isActorCurrent ? "已为主模型" : "设为主模型"}
                            </button>
                            <button
                              type="button"
                              className={`btn btn-sm${isNarratorCurrent ? " is-selected-role" : ""}`}
                              onClick={() => applyProviderToRole(p, "narrator")}
                            >
                              {isNarratorCurrent ? "已为解说" : "设为解说"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>
          )}
        </div>

        <div className="drawer-footer">
          <div className="drawer-footer-status">
            {savedTip ? (
              <span className="status-indicator is-ok">
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>已保存到 ~/.thought-tour/config.json</span>
              </span>
            ) : isDirty ? (
              <span className="status-indicator is-warn">
                <span className="status-dot is-warn" aria-hidden="true" />
                <span>有未保存的更改</span>
              </span>
            ) : null}
          </div>
          <div className="drawer-footer-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "保存中…" : "保存配置"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
