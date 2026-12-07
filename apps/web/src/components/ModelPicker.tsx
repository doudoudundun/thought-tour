import { useMemo, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Cpu,
  RefreshCw,
  Search,
  Shield,
  Terminal,
  Wrench
} from "lucide-react";
import type {
  AcpAgentPreset,
  AcpPermissionMode,
  AcpTransportKind,
  DshModelOption,
  DshProviderPreset,
  ModelApiStyle,
  ModelEndpointConfigSummary,
  ProviderSourceKind,
  ReasoningEffort
} from "@thought-tour/shared";
import { formatArgsText, formatContextWindow, formatHost } from "../lib/drawerFormat.js";

export interface ManualProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  apiStyle: ModelApiStyle;
}

export interface ModelPickerProps {
  role: "actor" | "narrator";
  source: "dsh" | "manual" | "acp";
  acpAgentId: string;
  acpCommand: string;
  acpArgsText: string;
  acpPermissionMode: AcpPermissionMode;
  providerId: string;
  apiStyle: ModelApiStyle;
  baseUrl: string;
  apiKey: string;
  model: string;
  effort: ReasoningEffort;
  savedSummary?: ModelEndpointConfigSummary | null;
  dshProviders: readonly DshProviderPreset[];
  acpAgents: readonly AcpAgentPreset[];
  manualPresets: readonly ManualProviderPreset[];
  effortOptions: ReadonlyArray<{ value: ReasoningEffort; label: string }>;
  mergedProviderModels: readonly DshModelOption[];
  acpRemoteModels: readonly DshModelOption[];
  manualRemoteModels: readonly DshModelOption[];
  fetching: boolean;
  fetchStatus?: { ok: boolean; text: string };
  onChangeSource: (next: "dsh" | "manual" | "acp") => void;
  onSelectAcpAgent: (agentId: string) => void;
  onChangeAcpCommand: (cmd: string) => void;
  onChangeAcpArgsText: (argsText: string) => void;
  onChangeAcpPermissionMode: (mode: AcpPermissionMode) => void;
  onSelectProvider: (providerId: string) => void;
  onApplyManualPreset: (preset: ManualProviderPreset) => void;
  onChangeApiStyle: (style: ModelApiStyle) => void;
  onChangeBaseUrl: (url: string) => void;
  onChangeApiKey: (key: string) => void;
  onChangeModel: (model: string) => void;
  onChangeEffort: (effort: ReasoningEffort) => void;
  onFetchModels: () => void;
}

const SOURCE_LABELS: Record<ProviderSourceKind, string> = {
  dsh: "DSH",
  "claude-code": "Claude Code",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  env: "环境变量",
  preset: "内置预设"
};

const TRANSPORT_LABELS: Record<AcpTransportKind, string> = {
  "acp-stdio": "ACP",
  "claude-stream-json": "Stream-JSON",
  "codex-exec-jsonl": "Exec-JSONL"
};

const PERMISSION_OPTIONS: Array<{
  value: AcpPermissionMode;
  label: string;
  hint: string;
}> = [
  { value: "read-only", label: "只读探索", hint: "仅放行读文件/搜索请求，自动拒绝编辑与命令写入" },
  { value: "approve-reads", label: "放行读取", hint: "允许只读工作区文件访问，阻断写入请求" },
  { value: "yolo", label: "全放行", hint: "放行 Agent 请求的权限（仍禁止写文件 RPC）" }
];

const API_STYLE_OPTIONS: Array<{ value: ModelApiStyle; label: string }> = [
  { value: "openai-completions", label: "OpenAI Chat" },
  { value: "openai-responses", label: "Responses" },
  { value: "anthropic-messages", label: "Anthropic" }
];

export function ModelPicker({
  role,
  source,
  acpAgentId,
  acpCommand,
  acpArgsText,
  acpPermissionMode,
  providerId,
  apiStyle,
  baseUrl,
  apiKey,
  model,
  effort,
  savedSummary,
  dshProviders,
  acpAgents,
  manualPresets,
  effortOptions,
  mergedProviderModels,
  acpRemoteModels,
  manualRemoteModels,
  fetching,
  fetchStatus,
  onChangeSource,
  onSelectAcpAgent,
  onChangeAcpCommand,
  onChangeAcpArgsText,
  onChangeAcpPermissionMode,
  onSelectProvider,
  onApplyManualPreset,
  onChangeApiStyle,
  onChangeBaseUrl,
  onChangeApiKey,
  onChangeModel,
  onChangeEffort,
  onFetchModels
}: ModelPickerProps) {
  const [acpSearch, setAcpSearch] = useState("");
  const [acpFilter, setAcpFilter] = useState<"all" | "installed" | "t3">("all");
  const [showAdvancedAcp, setShowAdvancedAcp] = useState(false);

  const [apiSearch, setApiSearch] = useState("");
  const [apiSourceFilter, setApiSourceFilter] = useState<"all" | "ready" | ProviderSourceKind>("all");

  const activeAgent = useMemo(
    () => acpAgents.find((a) => a.id === acpAgentId) ?? acpAgents[0],
    [acpAgents, acpAgentId]
  );

  const activeProvider = useMemo(
    () => dshProviders.find((p) => p.providerId === providerId) ?? dshProviders[0],
    [dshProviders, providerId]
  );

  const installedAcpCount = useMemo(
    () => acpAgents.filter((a) => a.id !== "custom" && a.available).length,
    [acpAgents]
  );
  const totalNamedAcpCount = useMemo(
    () => acpAgents.filter((a) => a.id !== "custom").length,
    [acpAgents]
  );
  const readyApiCount = useMemo(
    () => dshProviders.filter((p) => p.hasCredential).length,
    [dshProviders]
  );

  const sortedAcpAgents = useMemo(() => {
    const q = acpSearch.trim().toLowerCase();
    return [...acpAgents]
      .filter((a) => {
        if (acpFilter === "installed" && a.id !== "custom" && !a.available) return false;
        if (acpFilter === "t3" && !a.t3ProviderId && a.id !== "custom") return false;
        if (!q) return true;
        return (
          a.name.toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q) ||
          a.vendor.toLowerCase().includes(q) ||
          a.command.toLowerCase().includes(q) ||
          (a.t3ProviderId?.toLowerCase().includes(q) ?? false)
        );
      })
      .sort((a, b) => {
        if (a.id === "custom" && b.id !== "custom") return 1;
        if (b.id === "custom" && a.id !== "custom") return -1;
        return Number(b.available) - Number(a.available);
      });
  }, [acpAgents, acpFilter, acpSearch]);

  const sortedApiProviders = useMemo(() => {
    const q = apiSearch.trim().toLowerCase();
    return [...dshProviders]
      .filter((p) => {
        if (apiSourceFilter === "ready" && !p.hasCredential) return false;
        if (apiSourceFilter !== "all" && apiSourceFilter !== "ready" && (p.sourceKind ?? "preset") !== apiSourceFilter) {
          return false;
        }
        if (!q) return true;
        return (
          p.displayName.toLowerCase().includes(q) ||
          p.providerId.toLowerCase().includes(q) ||
          p.baseUrl.toLowerCase().includes(q) ||
          (p.sourceLabel?.toLowerCase().includes(q) ?? false) ||
          p.models.some((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => Number(b.hasCredential) - Number(a.hasCredential));
  }, [dshProviders, apiSourceFilter, apiSearch]);

  const presentSourceKinds = useMemo(() => {
    const set = new Set<ProviderSourceKind>();
    for (const p of dshProviders) set.add(p.sourceKind ?? "preset");
    return (Object.keys(SOURCE_LABELS) as ProviderSourceKind[]).filter((k) => set.has(k));
  }, [dshProviders]);

  const activeModelMeta = useMemo(() => {
    const targetId = model.trim() || activeProvider?.models[0]?.id || "";
    const pool =
      source === "acp"
        ? [...(activeAgent?.models ?? []), ...acpRemoteModels]
        : source === "dsh"
          ? mergedProviderModels
          : manualRemoteModels;
    return pool.find((m) => m.id === targetId);
  }, [source, model, activeAgent, activeProvider, acpRemoteModels, mergedProviderModels, manualRemoteModels]);

  // Active summary calculation
  const acpEffectiveCommand = acpCommand.trim() || activeAgent?.command || "";
  const acpHasCustomCommand = Boolean(
    acpCommand.trim() && activeAgent && acpCommand.trim() !== activeAgent.command
  );
  const acpReady =
    activeAgent?.id === "custom"
      ? Boolean(acpEffectiveCommand)
      : Boolean(activeAgent?.available || acpHasCustomCommand || (acpEffectiveCommand && acpAgents.length === 0));
  const apiReady = Boolean(activeProvider?.hasCredential);
  const manualReady = Boolean(
    baseUrl.trim() && model.trim() && (apiKey.trim() || savedSummary?.hasApiKey)
  );
  const currentReady = source === "acp" ? acpReady : source === "dsh" ? apiReady : manualReady;
  const ctxLabel = formatContextWindow(activeModelMeta?.contextWindow);

  const summaryTitle =
    source === "acp"
      ? activeAgent?.name || acpAgentId || "ACP Agent"
      : source === "dsh"
        ? activeProvider?.displayName || providerId || "API 通道"
        : formatHost(baseUrl) || "自定义端点";

  const summaryModel =
    model.trim() ||
    (source === "acp"
      ? "使用 CLI 默认模型"
      : source === "dsh"
        ? activeProvider?.models[0]?.id || (providerId === "openrouter" ? "openrouter/auto" : "未指定模型")
        : "未指定模型");

  const acpAllModels = useMemo(() => {
    const map = new Map<string, DshModelOption>();
    for (const m of activeAgent?.models ?? []) map.set(m.id, m);
    for (const m of acpRemoteModels) map.set(m.id, m);
    return [...map.values()];
  }, [activeAgent, acpRemoteModels]);

  return (
    <div className="mp-root">
      {/* Concentrated Selected Summary Banner */}
      <div className={`mp-active-banner ${currentReady ? "is-ready" : "is-warn"}`}>
        <div className="mp-active-main">
          <div className="mp-active-kicker">
            <span className="mp-channel-tag">
              {source === "acp" ? "ACP Agent" : source === "dsh" ? "API 通道" : "自定义端点"}
            </span>
            <span className="mp-active-provider">{summaryTitle}</span>
            <span className={`status-indicator ${currentReady ? "is-ok" : "is-warn"}`}>
              <span className={`status-dot ${currentReady ? "is-ok" : "is-warn"}`} aria-hidden="true" />
              {source === "acp"
                ? currentReady
                  ? !activeAgent?.available && acpHasCustomCommand
                    ? "已覆盖命令"
                    : "CLI 就绪"
                  : "未检测到 CLI"
                : currentReady
                  ? "凭证就绪"
                  : source === "dsh"
                    ? "缺凭证"
                    : "待完善"}
            </span>
          </div>
          <div className="mp-active-model input-mono" title={summaryModel}>
            {summaryModel}
          </div>
        </div>
        <div className="mp-active-badges">
          {source === "acp" ? (
            <>
              {activeAgent?.transport && (
                <span className="mp-badge">{TRANSPORT_LABELS[activeAgent.transport]}</span>
              )}
              {activeAgent?.supportsCot && <span className="mp-badge is-accent">CoT 思维链</span>}
              <span className="mp-badge">
                {PERMISSION_OPTIONS.find((p) => p.value === acpPermissionMode)?.label ?? acpPermissionMode}
              </span>
            </>
          ) : (
            <>
              <span className="mp-badge input-mono">
                {source === "dsh" ? activeProvider?.apiStyle ?? apiStyle : apiStyle}
              </span>
              {ctxLabel && <span className="mp-badge">{ctxLabel}</span>}
              {activeModelMeta?.supportsReasoning && <span className="mp-badge is-accent">推理</span>}
              <span className="mp-badge input-mono">effort: {effort}</span>
            </>
          )}
        </div>
      </div>

      {/* 3-Channel Segmented Tabs */}
      <div
        className="seg-control mp-source-tabs"
        role="radiogroup"
        aria-label={`${role} 连接通道`}
      >
        <button
          type="button"
          role="radio"
          aria-checked={source === "acp"}
          className={`seg-option${source === "acp" ? " active" : ""}`}
          onClick={() => onChangeSource("acp")}
        >
          <Terminal size={12} aria-hidden="true" />
          <span>ACP Agent ({installedAcpCount}/{totalNamedAcpCount})</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={source === "dsh"}
          className={`seg-option${source === "dsh" ? " active" : ""}`}
          onClick={() => onChangeSource("dsh")}
        >
          <Cpu size={12} aria-hidden="true" />
          <span>API 通道 ({readyApiCount}/{dshProviders.length})</span>
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={source === "manual"}
          className={`seg-option${source === "manual" ? " active" : ""}`}
          onClick={() => onChangeSource("manual")}
        >
          <Wrench size={12} aria-hidden="true" />
          <span>自定义端点</span>
        </button>
      </div>

      {/* ACP AGENT MODE */}
      {source === "acp" && (
        <div className="mp-panel">
          <div className="mp-toolbar">
            <label className="mp-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                className="mp-search-input"
                value={acpSearch}
                onChange={(e) => setAcpSearch(e.target.value)}
                placeholder="搜索 T3 Agent（dsh / claude / codex / kimi / agy…）"
              />
            </label>
            <div className="mp-filter-chips">
              <button
                type="button"
                className={`mp-chip${acpFilter === "all" ? " active" : ""}`}
                onClick={() => setAcpFilter("all")}
              >
                全部 ({totalNamedAcpCount})
              </button>
              <button
                type="button"
                className={`mp-chip${acpFilter === "installed" ? " active" : ""}`}
                onClick={() => setAcpFilter("installed")}
              >
                已安装 ({installedAcpCount})
              </button>
              <button
                type="button"
                className={`mp-chip${acpFilter === "t3" ? " active" : ""}`}
                onClick={() => setAcpFilter("t3")}
              >
                T3 集成
              </button>
            </div>
          </div>

          <div className="mp-agent-grid">
            {sortedAcpAgents.map((agent) => {
              const selected = acpAgentId === agent.id;
              const cmdLine = [agent.command, ...agent.args].filter(Boolean).join(" ");
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={`mp-agent-card${selected ? " is-selected" : ""}${!agent.available && agent.id !== "custom" ? " is-missing" : ""}`}
                  onClick={() => onSelectAcpAgent(agent.id)}
                >
                  <div className="mp-agent-head">
                    <span className="mp-agent-name">
                      <Bot size={13} aria-hidden="true" />
                      <span>{agent.name}</span>
                    </span>
                    <span className={`status-dot ${agent.available ? "is-ok" : "is-dim"}`} title={agent.available ? "本机已检测到可执行文件" : "未在 PATH 检测到"} />
                  </div>
                  <div className="mp-agent-meta input-mono" title={cmdLine || "自定义 stdio JSON-RPC"}>
                    {cmdLine || "自定义 stdio JSON-RPC"}
                  </div>
                  <div className="mp-agent-tags">
                    <span className="mp-tag">{TRANSPORT_LABELS[agent.transport]}</span>
                    {agent.t3ProviderId && <span className="mp-tag">T3</span>}
                    {agent.supportsCot && <span className="mp-tag is-accent">CoT</span>}
                  </div>
                </button>
              );
            })}
          </div>

          {activeAgent && (
            <div className="mp-detail-card">
              <div className="mp-detail-head">
                <div className="mp-detail-title-wrap">
                  <strong className="mp-detail-title">{activeAgent.name}</strong>
                  <span className="mp-detail-sub">{activeAgent.cotNote || activeAgent.description}</span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost model-fetch-btn"
                  disabled={fetching}
                  onClick={onFetchModels}
                >
                  <RefreshCw size={12} className={fetching ? "spin" : undefined} aria-hidden="true" />
                  <span>{fetching ? "探测中…" : "探测 ACP 模型"}</span>
                </button>
              </div>

              {fetchStatus && (
                <p className={`model-fetch-status ${fetchStatus.ok ? "is-ok" : "is-warn"}`}>
                  {fetchStatus.text}
                </p>
              )}

              <div className="field-group">
                <span className="field-label">Agent 模型（留空则沿用 Agent CLI 默认配置）</span>
                <div className="mp-model-pills">
                  <button
                    type="button"
                    className={`mp-model-pill${model.trim() === "" ? " active" : ""}`}
                    onClick={() => onChangeModel("")}
                  >
                    CLI 默认
                  </button>
                  {acpAllModels.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`mp-model-pill input-mono${model === m.id ? " active" : ""}`}
                      onClick={() => onChangeModel(m.id)}
                      title={m.name}
                    >
                      {m.id}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  className="input input-mono"
                  value={model}
                  onChange={(e) => onChangeModel(e.target.value)}
                  placeholder="可选：留空默认或输入模型 ID（如 deepseek-reasoner / claude-sonnet-4-6）"
                />
              </div>

              <div className="field-group">
                <span className="field-label">
                  <Shield size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} aria-hidden="true" />
                  工具权限闸门
                </span>
                <div className="seg-control" role="radiogroup" aria-label="ACP 工具权限策略">
                  {PERMISSION_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={acpPermissionMode === opt.value}
                      className={`seg-option${acpPermissionMode === opt.value ? " active" : ""}`}
                      onClick={() => onChangeAcpPermissionMode(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <p className="field-hint">
                  {PERMISSION_OPTIONS.find((p) => p.value === acpPermissionMode)?.hint}
                </p>
              </div>

              <div className="mp-advanced">
                <button
                  type="button"
                  className="mp-advanced-toggle"
                  onClick={() => setShowAdvancedAcp((v) => !v)}
                >
                  {showAdvancedAcp || activeAgent.id === "custom" ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                  <span>启动命令与路径覆盖</span>
                  {activeAgent.resolvedCommand && (
                    <code className="mp-resolved-path input-mono" title={activeAgent.resolvedCommand}>
                      {activeAgent.resolvedCommand}
                    </code>
                  )}
                </button>
                {(showAdvancedAcp || activeAgent.id === "custom") && (
                  <div className="mp-advanced-fields">
                    <div className="field-group">
                      <label className="field-label">可执行命令</label>
                      <input
                        type="text"
                        className="input input-mono"
                        value={acpCommand}
                        onChange={(e) => onChangeAcpCommand(e.target.value)}
                        placeholder={activeAgent.command || "例如 dsh / claude-agent-acp / codex-acp"}
                      />
                    </div>
                    <div className="field-group">
                      <label className="field-label">启动参数（空格分隔）</label>
                      <input
                        type="text"
                        className="input input-mono"
                        value={acpArgsText}
                        onChange={(e) => onChangeAcpArgsText(e.target.value)}
                        placeholder={formatArgsText(activeAgent.args) || "例如 --profile acp"}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* API CHANNEL MODE */}
      {source === "dsh" && (
        <div className="mp-panel">
          <div className="mp-toolbar">
            <label className="mp-search-box">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                className="mp-search-input"
                value={apiSearch}
                onChange={(e) => setApiSearch(e.target.value)}
                placeholder="搜索服务商、来源或模型 ID…"
              />
            </label>
            <div className="mp-filter-chips">
              <button
                type="button"
                className={`mp-chip${apiSourceFilter === "all" ? " active" : ""}`}
                onClick={() => setApiSourceFilter("all")}
              >
                全部 ({dshProviders.length})
              </button>
              <button
                type="button"
                className={`mp-chip${apiSourceFilter === "ready" ? " active" : ""}`}
                onClick={() => setApiSourceFilter("ready")}
              >
                已配凭证 ({readyApiCount})
              </button>
              {presentSourceKinds.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className={`mp-chip${apiSourceFilter === kind ? " active" : ""}`}
                  onClick={() => setApiSourceFilter(kind)}
                >
                  {SOURCE_LABELS[kind]}
                </button>
              ))}
            </div>
          </div>

          <div className="mp-provider-list" role="listbox" aria-label="API 模型服务商列表">
            {sortedApiProviders.map((p) => {
              const selected = providerId === p.providerId;
              return (
                <button
                  key={p.providerId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`mp-provider-item${selected ? " is-selected" : ""}${!p.hasCredential ? " is-missing" : ""}`}
                  onClick={() => onSelectProvider(p.providerId)}
                >
                  <div className="mp-provider-left">
                    <div className="mp-provider-title-row">
                      <span className="mp-provider-name">{p.displayName}</span>
                      {p.sourceLabel && <span className="mp-tag">{p.sourceLabel}</span>}
                    </div>
                    <div className="mp-provider-meta input-mono">
                      <span>{formatHost(p.baseUrl) || p.providerId}</span>
                      <span>{p.apiStyle}</span>
                      <span>{p.models.length} 模型</span>
                    </div>
                  </div>
                  <div className="mp-provider-right">
                    <span className={`status-indicator ${p.hasCredential ? "is-ok" : "is-warn"}`}>
                      <span className={`status-dot ${p.hasCredential ? "is-ok" : "is-warn"}`} aria-hidden="true" />
                      {p.hasCredential ? "就绪" : "缺 Key"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {activeProvider && (
            <div className="mp-detail-card">
              <div className="mp-detail-head">
                <div className="mp-detail-title-wrap">
                  <strong className="mp-detail-title">{activeProvider.displayName}</strong>
                  <span className="mp-detail-sub input-mono">
                    {[
                      activeProvider.baseUrl,
                      activeProvider.apiStyle,
                      activeProvider.apiKeyEnv ? `env:${activeProvider.apiKeyEnv}` : null
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost model-fetch-btn"
                  disabled={fetching || !activeProvider.hasCredential}
                  onClick={onFetchModels}
                  title={activeProvider.hasCredential ? "调用当前服务商 /models 实时加载模型列表" : "请先配置对应凭证"}
                >
                  <RefreshCw size={12} className={fetching ? "spin" : undefined} aria-hidden="true" />
                  <span>{fetching ? "拉取中…" : "拉取 /models"}</span>
                </button>
              </div>

              {fetchStatus && (
                <p className={`model-fetch-status ${fetchStatus.ok ? "is-ok" : "is-warn"}`}>
                  {fetchStatus.text}
                </p>
              )}

              <div className="field-group">
                <span className="field-label">点击选用模型，或直接输入任意第三方模型 ID</span>
                <div className="mp-model-pills">
                  <button
                    type="button"
                    className={`mp-model-pill${model.trim() === "" ? " active" : ""}`}
                    onClick={() => onChangeModel("")}
                  >
                    自动跟随 ({activeProvider.models[0]?.id || "通道默认"})
                  </button>
                  {mergedProviderModels.map((m) => {
                    const ctx = formatContextWindow(m.contextWindow);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={`mp-model-pill input-mono${model === m.id ? " active" : ""}`}
                        onClick={() => onChangeModel(m.id)}
                        title={m.name}
                      >
                        <span>{m.id}</span>
                        {ctx && <span className="mp-pill-meta">{ctx}</span>}
                        {m.supportsReasoning && <span className="mp-pill-meta is-accent">CoT</span>}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  className="input input-mono"
                  value={model}
                  onChange={(e) => onChangeModel(e.target.value)}
                  placeholder={`留空自动跟随（当前默认 ${activeProvider.models[0]?.id || "通道默认"}）`}
                />
              </div>

              <div className="field-group">
                <span className="field-label">推理深度（Reasoning Effort）</span>
                <div className="seg-control seg-control-effort" role="radiogroup" aria-label="推理深度">
                  {effortOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={effort === opt.value}
                      className={`seg-option${effort === opt.value ? " active" : ""}`}
                      onClick={() => onChangeEffort(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* MANUAL ENDPOINT MODE */}
      {source === "manual" && (
        <div className="mp-panel">
          <div className="mp-detail-card">
            <div className="field-group">
              <span className="field-label">快速填充常见接口预设</span>
              <div className="preset-row">
                {manualPresets.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-chip${baseUrl === preset.baseUrl ? " is-current" : ""}`}
                    onClick={() => onApplyManualPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="field-group">
              <span className="field-label">API 协议风格</span>
              <div className="seg-control" role="radiogroup" aria-label="API 协议风格">
                {API_STYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={apiStyle === opt.value}
                    className={`seg-option${apiStyle === opt.value ? " active" : ""}`}
                    onClick={() => onChangeApiStyle(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mp-two-col">
              <div className="field-group">
                <label className="field-label">Base URL</label>
                <input
                  type="url"
                  className="input input-mono"
                  value={baseUrl}
                  onChange={(e) => onChangeBaseUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                />
              </div>

              <div className="field-group">
                <label className="field-label">
                  API Key（{savedSummary?.hasApiKey ? `已存 ${savedSummary.maskedApiKey}，留空沿用` : "仅存于本机"}）
                </label>
                <input
                  type="password"
                  className="input input-mono"
                  value={apiKey}
                  onChange={(e) => onChangeApiKey(e.target.value)}
                  placeholder={savedSummary?.hasApiKey ? savedSummary.maskedApiKey : "sk-..."}
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="field-group">
              <div className="field-label-row">
                <label className="field-label">模型名称（支持从 /models 拉取）</label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost model-fetch-btn"
                  disabled={fetching || !baseUrl.trim()}
                  onClick={onFetchModels}
                >
                  <RefreshCw size={12} className={fetching ? "spin" : undefined} aria-hidden="true" />
                  <span>{fetching ? "拉取中…" : "拉取 /models"}</span>
                </button>
              </div>
              {manualRemoteModels.length > 0 && (
                <div className="mp-model-pills">
                  {manualRemoteModels.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`mp-model-pill input-mono${model === m.id ? " active" : ""}`}
                      onClick={() => onChangeModel(m.id)}
                    >
                      {m.id}
                    </button>
                  ))}
                </div>
              )}
              <input
                type="text"
                className="input input-mono"
                value={model}
                onChange={(e) => onChangeModel(e.target.value)}
                placeholder="例如 gpt-5.4 / claude-sonnet-4-6 / deepseek-reasoner"
              />
              {fetchStatus && (
                <p className={`model-fetch-status ${fetchStatus.ok ? "is-ok" : "is-warn"}`}>
                  {fetchStatus.text}
                </p>
              )}
            </div>

            <div className="field-group">
              <span className="field-label">推理深度（Reasoning Effort）</span>
              <div className="seg-control seg-control-effort" role="radiogroup" aria-label="推理深度">
                {effortOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={effort === opt.value}
                    className={`seg-option${effort === opt.value ? " active" : ""}`}
                    onClick={() => onChangeEffort(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
