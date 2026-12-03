import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, KeyRound, ShieldCheck, X } from "lucide-react";
import type {
  DshProviderPreset,
  DualModelConfigSummary,
  ReasoningEffort
} from "@thought-tour/shared";
import type { ConfigUpdatePayload } from "../hooks/useWorkbench.js";

interface ConfigDrawerProps {
  open: boolean;
  config: DualModelConfigSummary | null;
  dshProviders: DshProviderPreset[];
  runMode?: "auto" | "open-cot-api" | "local-guided";
  onChangeRunMode?: (mode: "auto" | "open-cot-api" | "local-guided") => void;
  onClose: () => void;
  onSave: (payload: ConfigUpdatePayload) => Promise<void>;
}

const EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "off", label: "off（关闭推理参数）" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium（推荐）" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" }
];

export function ConfigDrawer({
  open,
  config,
  dshProviders,
  runMode = "auto",
  onChangeRunMode,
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

  useEffect(() => {
    if (!config || !open) return;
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
  }, [config, dshProviders, open]);

  if (!open) return null;

  const sortedProviders = [...dshProviders].sort(
    (a, b) => Number(b.hasCredential) - Number(a.hasCredential)
  );
  const activeActorPreset = dshProviders.find((p) => p.providerId === actorProviderId);
  const activeNarratorPreset = dshProviders.find(
    (p) => p.providerId === narratorProviderId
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

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <form
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="drawer-header">
          <div>
            <div className="drawer-title">双模型与本机 DSH 凭证配置</div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              仅在本地服务端按需读取 ~/.dsh/.credentials.yaml，明文密钥永不传到前端
            </div>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="drawer-body">
          {/* Discovered DSH Credentials Summary */}
          <div className="info-card">
            <div className="info-card-title">
              <span>已发现的本机 DSH 凭证通道</span>
              <ShieldCheck size={14} style={{ color: "var(--emerald)" }} />
            </div>
            {dshProviders.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                未检测到 ~/.dsh 配置，可切换到下方「手动填入端点」或使用零 Key 本地图谱演练。
              </div>
            ) : (
              <div className="chip-list">
                {dshProviders.map((p) => (
                  <span
                    key={p.providerId}
                    className={`badge ${p.hasCredential ? "badge-ok" : ""}`}
                    title={`${p.baseUrl} (${p.apiStyle})`}
                  >
                    <KeyRound size={11} />
                    {p.providerId} · {p.hasCredential ? "凭证就绪" : "缺环境变量"} (
                    {p.models.length} 模型)
                  </span>
                ))}
              </div>
            )}
          </div>

          {onChangeRunMode && (
            <div className="info-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="info-card-title">
                <span>任务执行模式</span>
              </div>
              <div className="field-group">
                <label className="field-label">回车运行任务时优先采用</label>
                <select
                  className="select"
                  value={runMode}
                  onChange={(e) =>
                    onChangeRunMode(e.target.value as "auto" | "open-cot-api" | "local-guided")
                  }
                >
                  <option value="auto">自动（优先复用 DSH 凭证运行开放思维链）</option>
                  <option value="open-cot-api">强制使用开放思维链 API</option>
                  <option value="local-guided">本地图谱快速演练（零 Key）</option>
                </select>
              </div>
            </div>
          )}

          {/* Actor Model Config */}
          <div className="info-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="info-card-title">
              <span>1. 主执行模型（Actor · 负责开放思维链探索代码）</span>
              <span className="badge badge-accent">
                {config?.actor.hasApiKey ? `已认证 ${config.actor.maskedApiKey}` : "未认证"}
              </span>
            </div>

            <div className="field-group">
              <label className="field-label">凭证来源</label>
              <select
                className="select"
                value={actorSource}
                onChange={(e) => setActorSource(e.target.value as "dsh" | "manual")}
              >
                <option value="dsh">自动复用本机 DSH 凭证</option>
                <option value="manual">手动输入 OpenAI 兼容端点</option>
              </select>
            </div>

            {actorSource === "dsh" ? (
              <>
                <div className="field-group">
                  <label className="field-label">DSH Provider</label>
                  <select
                    className="select"
                    value={actorProviderId}
                    onChange={(e) => handleActorPresetChange(e.target.value)}
                  >
                    {sortedProviders.map((p) => (
                      <option key={p.providerId} value={p.providerId}>
                        {p.displayName} ({p.providerId} · {p.apiStyle}){" "}
                        {p.hasCredential ? "✓" : "⚠ 缺Key"}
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
                </div>
              </>
            ) : (
              <>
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
                  <label className="field-label">API Key（留空则保留当前已存密钥）</label>
                  <input
                    type="password"
                    className="input input-mono"
                    value={actorApiKey}
                    onChange={(e) => setActorApiKey(e.target.value)}
                    placeholder={config?.actor.maskedApiKey || "sk-..."}
                  />
                </div>
              </>
            )}

            <div className="field-group">
              <label className="field-label">Reasoning Effort（思维链强度）</label>
              <select
                className="select"
                value={actorEffort}
                onChange={(e) => setActorEffort(e.target.value as ReasoningEffort)}
              >
                {EFFORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Narrator Plugin Model Config */}
          <div className="info-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="info-card-title">
              <span>2. 插件解说模型（Narrator Plugin · 解释「为什么要这么做」）</span>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={narratorEnabled}
                  onChange={(e) => setNarratorEnabled(e.target.checked)}
                />
                <span>启用精讲</span>
              </label>
            </div>

            <div className="field-group">
              <label className="field-label">解说语言</label>
              <select
                className="select"
                value={narratorLang}
                onChange={(e) => setNarratorLang(e.target.value as "zh" | "en")}
              >
                <option value="zh">简体中文</option>
                <option value="en">English</option>
              </select>
            </div>

            <div className="field-group">
              <label className="field-label">凭证来源</label>
              <select
                className="select"
                value={narratorSource}
                onChange={(e) => setNarratorSource(e.target.value as "dsh" | "manual")}
              >
                <option value="dsh">自动复用本机 DSH 凭证</option>
                <option value="manual">手动输入 OpenAI 兼容端点</option>
              </select>
            </div>

            {narratorSource === "dsh" ? (
              <>
                <div className="field-group">
                  <label className="field-label">DSH Provider</label>
                  <select
                    className="select"
                    value={narratorProviderId}
                    onChange={(e) => handleNarratorPresetChange(e.target.value)}
                  >
                    {sortedProviders.map((p) => (
                      <option key={p.providerId} value={p.providerId}>
                        {p.displayName} ({p.providerId} · {p.apiStyle}){" "}
                        {p.hasCredential ? "✓" : "⚠ 缺Key"}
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
                </div>
              </>
            ) : (
              <>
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
                  <label className="field-label">API Key（留空保留旧值）</label>
                  <input
                    type="password"
                    className="input input-mono"
                    value={narratorApiKey}
                    onChange={(e) => setNarratorApiKey(e.target.value)}
                    placeholder={config?.narrator.maskedApiKey || "sk-..."}
                  />
                </div>
              </>
            )}

            <div className="field-group">
              <label className="field-label">解说插件 Reasoning Effort</label>
              <select
                className="select"
                value={narratorEffort}
                onChange={(e) => setNarratorEffort(e.target.value as ReasoningEffort)}
              >
                {EFFORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="drawer-footer">
          {savedTip && (
            <span className="badge badge-ok" style={{ marginRight: "auto" }}>
              <CheckCircle2 size={13} />
              已保存到 ~/.thought-tour/config.json
            </span>
          )}
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "保存中…" : "保存配置"}
          </button>
        </div>
      </form>
    </div>
  );
}
