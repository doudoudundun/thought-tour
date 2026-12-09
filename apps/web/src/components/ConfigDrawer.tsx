import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot, CheckCircle2, RefreshCw, ShieldCheck, X } from "lucide-react";
import type {
  AcpAgentPreset,
  AcpPermissionMode,
  DshModelOption,
  DshProviderPreset,
  DualModelConfigSummary,
  ModelApiStyle,
  ProviderSourceKind,
  ReasoningEffort,
  RemoteModelListResponse
} from "@thought-tour/shared";
import type { ActorRunMode, ConfigUpdatePayload, FetchProviderModelsPayload } from "../hooks/useWorkbench.js";
import { formatArgsText, formatContextWindow, formatHost, splitArgsText } from "../lib/drawerFormat.js";
import { ModelPicker, type ManualProviderPreset } from "./ModelPicker.js";

interface ConfigDrawerProps {
  open: boolean;
  config: DualModelConfigSummary | null;
  dshProviders: DshProviderPreset[];
  acpAgents?: AcpAgentPreset[];
  runMode?: ActorRunMode;
  actorMaxSteps?: number;
  refreshingConfig?: boolean;
  onRefreshConfig?: () => Promise<void>;
  onFetchProviderModels?: (payload: FetchProviderModelsPayload) => Promise<RemoteModelListResponse>;
  onChangeRunMode?: (mode: ActorRunMode) => void;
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
  value: ActorRunMode;
  label: string;
  hint: string;
}> = [
  {
    value: "auto",
    label: "自动优选",
    hint: "若已切换为 ACP Agent 通道则优先启动 ACP 代理；否则使用 API 开放思维链，无凭证时回退本地图谱。"
  },
  {
    value: "acp-agent",
    label: "仅 ACP Agent",
    hint: "严格拉起配置的本地 T3/CLI Agent（ACP 协议或流式 JSON），接收完整思维链与工具调用轨迹。"
  },
  {
    value: "open-cot-api",
    label: "仅 API 直连",
    hint: "严格通过远程模型 API 实时获取开放思维链，未配密钥或端点不可用时直接报错。"
  },
  {
    value: "local-guided",
    label: "本地零 Key",
    hint: "仅使用本机图谱分析器演练核心链路，不发起外部 API 或 Agent 调用。"
  }
];

const MANUAL_PRESETS: ManualProviderPreset[] = [
  { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4", apiStyle: "openai-completions" },
  { id: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-6", apiStyle: "anthropic-messages" },
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner", apiStyle: "openai-completions" },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "deepseek/deepseek-r1", apiStyle: "openai-completions" },
  { id: "gemini", label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.5-pro", apiStyle: "openai-completions" },
  { id: "dashscope", label: "百炼 Qwen", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwq-plus", apiStyle: "openai-completions" },
  { id: "ollama", label: "Ollama 本地", baseUrl: "http://127.0.0.1:11434/v1", model: "deepseek-r1:14b", apiStyle: "openai-completions" }
];

const SOURCE_FILTERS: Array<{ kind: ProviderSourceKind; label: string }> = [
  { kind: "dsh", label: "DSH" },
  { kind: "claude-code", label: "Claude Code" },
  { kind: "codex", label: "Codex" },
  { kind: "gemini-cli", label: "Gemini CLI" },
  { kind: "env", label: "环境变量" },
  { kind: "preset", label: "内置预设" }
];

function mergeModelOptions(
  presetModels: readonly DshModelOption[],
  remoteModels: readonly DshModelOption[]
): DshModelOption[] {
  const map = new Map<string, DshModelOption>();
  for (const m of presetModels) map.set(m.id, m);
  for (const m of remoteModels) {
    const prev = map.get(m.id);
    map.set(m.id, {
      ...m,
      contextWindow: m.contextWindow ?? prev?.contextWindow,
      maxTokens: m.maxTokens ?? prev?.maxTokens,
      supportsReasoning: m.supportsReasoning ?? prev?.supportsReasoning
    });
  }
  return [...map.values()];
}

function pickDefaultAcpAgentId(acpAgents: readonly AcpAgentPreset[]): string {
  return (
    acpAgents.find((a) => a.id !== "custom" && a.available)?.id ??
    acpAgents[0]?.id ??
    "dsh"
  );
}

export function ConfigDrawer({
  open,
  config,
  dshProviders,
  acpAgents = [],
  runMode = "auto",
  actorMaxSteps = 16,
  refreshingConfig = false,
  onRefreshConfig,
  onFetchProviderModels,
  onChangeRunMode,
  onChangeActorMaxSteps,
  onClose,
  onSave
}: ConfigDrawerProps) {
  const [actorSource, setActorSource] = useState<"dsh" | "manual" | "acp">("dsh");
  const [actorProviderId, setActorProviderId] = useState("");
  const [actorAcpAgentId, setActorAcpAgentId] = useState("dsh");
  const [actorAcpCommand, setActorAcpCommand] = useState("dsh");
  const [actorAcpArgsText, setActorAcpArgsText] = useState("--profile acp");
  const [actorAcpPerm, setActorAcpPerm] = useState<AcpPermissionMode>("read-only");
  const [actorApiStyle, setActorApiStyle] = useState<ModelApiStyle>("openai-completions");
  const [actorModel, setActorModel] = useState("");
  const [actorBaseUrl, setActorBaseUrl] = useState("");
  const [actorApiKey, setActorApiKey] = useState("");
  const [actorEffort, setActorEffort] = useState<ReasoningEffort>("medium");

  const [narratorEnabled, setNarratorEnabled] = useState(true);
  const [narratorLang, setNarratorLang] = useState<"zh" | "en">("zh");
  const [narratorSource, setNarratorSource] = useState<"dsh" | "manual" | "acp">("dsh");
  const [narratorProviderId, setNarratorProviderId] = useState("");
  const [narratorAcpAgentId, setNarratorAcpAgentId] = useState("dsh");
  const [narratorAcpCommand, setNarratorAcpCommand] = useState("dsh");
  const [narratorAcpArgsText, setNarratorAcpArgsText] = useState("--profile acp");
  const [narratorAcpPerm, setNarratorAcpPerm] = useState<AcpPermissionMode>("read-only");
  const [narratorApiStyle, setNarratorApiStyle] = useState<ModelApiStyle>("openai-completions");
  const [narratorModel, setNarratorModel] = useState("");
  const [narratorBaseUrl, setNarratorBaseUrl] = useState("");
  const [narratorApiKey, setNarratorApiKey] = useState("");
  const [narratorEffort, setNarratorEffort] = useState<ReasoningEffort>("off");
  const [stepEffort, setStepEffort] = useState<ReasoningEffort | "">("");
  const [stepModel, setStepModel] = useState("");
  const [autoEffortByStep, setAutoEffortByStep] = useState(true);

  const [saving, setSaving] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [activeTab, setActiveTab] = useState<ConfigTab>("actor");
  const [resourceFilter, setResourceFilter] = useState<"all" | ProviderSourceKind>("all");
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({});
  const [remoteModelsByKey, setRemoteModelsByKey] = useState<Record<string, DshModelOption[]>>({});
  const [fetchingKey, setFetchingKey] = useState<string | null>(null);
  const [fetchStatusByKey, setFetchStatusByKey] = useState<Record<string, { ok: boolean; text: string }>>({});

  const wasOpenRef = useRef(false);
  const isDirtyRef = useRef(false);

  const syncFromConfig = (
    nextConfig: DualModelConfigSummary,
    providers: readonly DshProviderPreset[],
    agents: readonly AcpAgentPreset[]
  ) => {
    const fallbackAcpId = pickDefaultAcpAgentId(agents);
    const actorAcpPreset = agents.find((a) => a.id === (nextConfig.actor.acpAgentId ?? fallbackAcpId));
    setActorSource(nextConfig.actor.source);
    setActorProviderId(nextConfig.actor.dshProviderId ?? providers[0]?.providerId ?? "");
    setActorAcpAgentId(nextConfig.actor.acpAgentId ?? fallbackAcpId);
    setActorAcpCommand(nextConfig.actor.acpCommand ?? actorAcpPreset?.command ?? "");
    setActorAcpArgsText(formatArgsText(nextConfig.actor.acpArgs ?? actorAcpPreset?.args ?? []));
    setActorAcpPerm(nextConfig.actor.acpPermissionMode ?? "read-only");
    setActorApiStyle(nextConfig.actor.apiStyle ?? "openai-completions");
    setActorModel(nextConfig.actor.model);
    setActorBaseUrl(nextConfig.actor.baseUrl);
    setActorApiKey("");
    setActorEffort(nextConfig.actor.reasoningEffort ?? "medium");

    const narratorAcpPreset = agents.find((a) => a.id === (nextConfig.narrator.acpAgentId ?? fallbackAcpId));
    setNarratorEnabled(nextConfig.narrator.enabled);
    setNarratorLang(nextConfig.narrator.language);
    setNarratorSource(nextConfig.narrator.source);
    setNarratorProviderId(nextConfig.narrator.dshProviderId ?? providers[0]?.providerId ?? "");
    setNarratorAcpAgentId(nextConfig.narrator.acpAgentId ?? fallbackAcpId);
    setNarratorAcpCommand(nextConfig.narrator.acpCommand ?? narratorAcpPreset?.command ?? "");
    setNarratorAcpArgsText(formatArgsText(nextConfig.narrator.acpArgs ?? narratorAcpPreset?.args ?? []));
    setNarratorAcpPerm(nextConfig.narrator.acpPermissionMode ?? "read-only");
    setNarratorApiStyle(nextConfig.narrator.apiStyle ?? "openai-completions");
    setNarratorModel(nextConfig.narrator.model);
    setNarratorBaseUrl(nextConfig.narrator.baseUrl);
    setNarratorApiKey("");
    setNarratorEffort(nextConfig.narrator.reasoningEffort ?? "off");
    setStepEffort(nextConfig.narrator.stepReasoningEffort ?? "");
    setStepModel(nextConfig.narrator.stepModel ?? "");
    setAutoEffortByStep(nextConfig.narrator.autoEffortByStep !== false);
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (justOpened) {
      setActiveTab("actor");
      setResourceFilter("all");
      setSavedTip(false);
      setExpandedProviders({});
      setFetchStatusByKey({});
      if (config) syncFromConfig(config, dshProviders, acpAgents);
      void onRefreshConfig?.();
      return;
    }
    if (config && !isDirtyRef.current) {
      syncFromConfig(config, dshProviders, acpAgents);
    }
  }, [acpAgents, config, dshProviders, open, onRefreshConfig]);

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
  const installedAcpCount = acpAgents.filter((a) => a.id !== "custom" && a.available).length;
  const totalNamedAcpCount = acpAgents.filter((a) => a.id !== "custom").length;

  const activeActorPreset = dshProviders.find((p) => p.providerId === actorProviderId);
  const activeNarratorPreset = dshProviders.find((p) => p.providerId === narratorProviderId);
  const activeActorAcp = acpAgents.find((a) => a.id === actorAcpAgentId);
  const activeNarratorAcp = acpAgents.find((a) => a.id === narratorAcpAgentId);

  const sourceCounts: Record<ProviderSourceKind, number> = {
    dsh: 0,
    "claude-code": 0,
    codex: 0,
    "gemini-cli": 0,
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
      setActorApiStyle(preset.apiStyle);
      setActorModel("");
    }
  };

  const handleNarratorPresetChange = (providerId: string) => {
    setNarratorProviderId(providerId);
    const preset = dshProviders.find((p) => p.providerId === providerId);
    if (preset) {
      setNarratorBaseUrl(preset.baseUrl);
      setNarratorApiStyle(preset.apiStyle);
      setNarratorModel("");
    }
  };

  const handleSelectAcpAgent = (role: "actor" | "narrator", agentId: string) => {
    const preset = acpAgents.find((a) => a.id === agentId);
    if (role === "actor") {
      setActorAcpAgentId(agentId);
      setActorAcpCommand(preset?.command ?? "");
      setActorAcpArgsText(formatArgsText(preset?.args ?? []));
      setActorModel("");
    } else {
      setNarratorAcpAgentId(agentId);
      setNarratorAcpCommand(preset?.command ?? "");
      setNarratorAcpArgsText(formatArgsText(preset?.args ?? []));
      setNarratorModel("");
    }
  };

  const handleFetchModels = async (role: "actor" | "narrator") => {
    if (!onFetchProviderModels) return;
    const isActor = role === "actor";
    const source = isActor ? actorSource : narratorSource;
    const providerId = isActor ? actorProviderId : narratorProviderId;
    const acpAgentId = isActor ? actorAcpAgentId : narratorAcpAgentId;
    const acpCommand = isActor ? actorAcpCommand : narratorAcpCommand;
    const acpArgsText = isActor ? actorAcpArgsText : narratorAcpArgsText;
    const baseUrl = isActor ? actorBaseUrl : narratorBaseUrl;
    const apiKey = isActor ? actorApiKey : narratorApiKey;
    const apiStyle = isActor ? actorApiStyle : narratorApiStyle;

    const key =
      source === "acp"
        ? `acp:${acpAgentId}:${acpCommand.trim()}`
        : source === "dsh"
          ? `dsh:${providerId}`
          : `manual:${role}`;

    if (source === "dsh" && !providerId) return;
    if (source === "acp" && !acpCommand.trim()) {
      setFetchStatusByKey((prev) => ({
        ...prev,
        [key]: { ok: false, text: "请先填写 ACP 可执行命令" }
      }));
      return;
    }
    if (source === "manual" && !baseUrl.trim()) {
      setFetchStatusByKey((prev) => ({
        ...prev,
        [key]: { ok: false, text: "请先填写 Base URL" }
      }));
      return;
    }

    setFetchingKey(key);
    try {
      const res = await onFetchProviderModels(
        source === "acp"
          ? {
              source: "acp",
              acpAgentId,
              acpCommand: acpCommand.trim(),
              acpArgs: splitArgsText(acpArgsText),
              role
            }
          : source === "dsh"
            ? { source: "dsh", dshProviderId: providerId }
            : {
                source: "manual",
                baseUrl: baseUrl.trim(),
                apiKey: apiKey.trim() || undefined,
                apiStyle,
                role
              }
      );
      if (res.ok) {
        setRemoteModelsByKey((prev) => ({ ...prev, [key]: res.models }));
        setFetchStatusByKey((prev) => ({
          ...prev,
          [key]: {
            ok: true,
            text:
              res.models.length > 0
                ? `已加载 ${res.models.length} 个模型`
                : source === "acp"
                  ? "ACP 会话就绪；该 Agent 未单独上报模型清单，可留空沿用 CLI 默认或手动输入"
                  : "远端返回空列表，可直接在下方手动输入模型 ID"
          }
        }));
      } else {
        setFetchStatusByKey((prev) => ({
          ...prev,
          [key]: {
            ok: false,
            text: res.error || "探测失败，可检查可执行命令或直接手动输入模型 ID"
          }
        }));
      }
    } catch (err) {
      setFetchStatusByKey((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          text: err instanceof Error ? err.message : "加载失败，请检查配置后重试"
        }
      }));
    } finally {
      setFetchingKey((curr) => (curr === key ? null : curr));
    }
  };

  const applyProviderToRole = (provider: DshProviderPreset, role: "actor" | "narrator") => {
    const useManualForPreset = !provider.hasCredential && provider.sourceKind === "preset";
    if (role === "actor") {
      if (useManualForPreset) {
        setActorSource("manual");
        setActorApiStyle(provider.apiStyle);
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
        setNarratorApiStyle(provider.apiStyle);
        setNarratorBaseUrl(provider.baseUrl);
        if (provider.models[0]?.id) setNarratorModel(provider.models[0].id);
      } else {
        setNarratorSource("dsh");
        handleNarratorPresetChange(provider.providerId);
      }
      setActiveTab("narrator");
    }
  };

  const applyAcpToRole = (agent: AcpAgentPreset, role: "actor" | "narrator") => {
    if (role === "actor") {
      setActorSource("acp");
      handleSelectAcpAgent("actor", agent.id);
      setActiveTab("actor");
    } else {
      setNarratorSource("acp");
      handleSelectAcpAgent("narrator", agent.id);
      setActiveTab("narrator");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSave({
        actor:
          actorSource === "acp"
            ? {
                source: "acp",
                acpAgentId: actorAcpAgentId,
                acpCommand: actorAcpCommand.trim(),
                acpArgs: splitArgsText(actorAcpArgsText),
                acpPermissionMode: actorAcpPerm,
                model: actorModel.trim(),
                reasoningEffort: actorEffort
              }
            : actorSource === "dsh"
              ? {
                  source: "dsh",
                  dshProviderId: actorProviderId,
                  model: actorModel,
                  reasoningEffort: actorEffort
                }
              : {
                  source: "manual",
                  apiStyle: actorApiStyle,
                  baseUrl: actorBaseUrl,
                  model: actorModel,
                  apiKey: actorApiKey || undefined,
                  reasoningEffort: actorEffort
                },
        narrator: {
          enabled: narratorEnabled,
          language: narratorLang,
          stepReasoningEffort: stepEffort,
          stepModel: stepModel.trim(),
          autoEffortByStep,
          ...(narratorSource === "acp"
            ? {
                source: "acp",
                acpAgentId: narratorAcpAgentId,
                acpCommand: narratorAcpCommand.trim(),
                acpArgs: splitArgsText(narratorAcpArgsText),
                acpPermissionMode: narratorAcpPerm,
                model: narratorModel.trim(),
                reasoningEffort: narratorEffort
              }
            : narratorSource === "dsh"
              ? {
                  source: "dsh",
                  dshProviderId: narratorProviderId,
                  model: narratorModel,
                  reasoningEffort: narratorEffort
                }
              : {
                  source: "manual",
                  apiStyle: narratorApiStyle,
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
    actorSource === "acp"
      ? Boolean(activeActorAcp?.available || (actorAcpAgentId === "custom" && actorAcpCommand.trim()))
      : actorSource === "dsh"
        ? Boolean(activeActorPreset?.hasCredential)
        : Boolean(
            actorBaseUrl.trim() &&
              actorModel.trim() &&
              (actorApiKey.trim() || config?.actor.hasApiKey)
          );
  const narratorReady =
    narratorSource === "acp"
      ? Boolean(activeNarratorAcp?.available || (narratorAcpAgentId === "custom" && narratorAcpCommand.trim()))
      : narratorSource === "dsh"
        ? Boolean(activeNarratorPreset?.hasCredential)
        : Boolean(
            narratorBaseUrl.trim() &&
              narratorModel.trim() &&
              (narratorApiKey.trim() || config?.narrator.hasApiKey)
          );

  const actorRemoteKey =
    actorSource === "acp"
      ? `acp:${actorAcpAgentId}:${actorAcpCommand.trim()}`
      : actorSource === "dsh"
        ? `dsh:${actorProviderId}`
        : "manual:actor";
  const narratorRemoteKey =
    narratorSource === "acp"
      ? `acp:${narratorAcpAgentId}:${narratorAcpCommand.trim()}`
      : narratorSource === "dsh"
        ? `dsh:${narratorProviderId}`
        : "manual:narrator";

  const actorRemoteModels = remoteModelsByKey[actorRemoteKey] ?? [];
  const narratorRemoteModels = remoteModelsByKey[narratorRemoteKey] ?? [];
  const actorMergedModels = mergeModelOptions(activeActorPreset?.models ?? [], actorRemoteModels);
  const narratorMergedModels = mergeModelOptions(activeNarratorPreset?.models ?? [], narratorRemoteModels);
  const activeRunModeMeta =
    RUN_MODE_OPTIONS.find((item) => item.value === runMode) ?? RUN_MODE_OPTIONS[0];

  const isDirty = Boolean(
    config &&
      (actorSource !== config.actor.source ||
        (actorSource === "acp" &&
          (actorAcpAgentId !== (config.actor.acpAgentId ?? "") ||
            actorAcpCommand !== (config.actor.acpCommand ?? "") ||
            actorAcpArgsText !== formatArgsText(config.actor.acpArgs ?? []) ||
            actorAcpPerm !== (config.actor.acpPermissionMode ?? "read-only"))) ||
        (actorSource === "dsh" &&
          actorProviderId !== (config.actor.dshProviderId ?? dshProviders[0]?.providerId ?? "")) ||
        (actorSource === "manual" &&
          (actorBaseUrl !== config.actor.baseUrl ||
            actorApiStyle !== (config.actor.apiStyle ?? "openai-completions"))) ||
        actorModel !== config.actor.model ||
        actorApiKey.trim() !== "" ||
        actorEffort !== (config.actor.reasoningEffort ?? "medium") ||
        narratorEnabled !== config.narrator.enabled ||
        narratorLang !== config.narrator.language ||
        narratorSource !== config.narrator.source ||
        (narratorSource === "acp" &&
          (narratorAcpAgentId !== (config.narrator.acpAgentId ?? "") ||
            narratorAcpCommand !== (config.narrator.acpCommand ?? "") ||
            narratorAcpArgsText !== formatArgsText(config.narrator.acpArgs ?? []) ||
            narratorAcpPerm !== (config.narrator.acpPermissionMode ?? "read-only"))) ||
        (narratorSource === "dsh" &&
          narratorProviderId !==
            (config.narrator.dshProviderId ?? dshProviders[0]?.providerId ?? "")) ||
        (narratorSource === "manual" &&
          (narratorBaseUrl !== config.narrator.baseUrl ||
            narratorApiStyle !== (config.narrator.apiStyle ?? "openai-completions"))) ||
        narratorModel !== config.narrator.model ||
        narratorApiKey.trim() !== "" ||
        narratorEffort !== (config.narrator.reasoningEffort ?? "off") ||
        stepEffort !== (config.narrator.stepReasoningEffort ?? "") ||
        stepModel.trim() !== (config.narrator.stepModel ?? "") ||
        autoEffortByStep !== (config.narrator.autoEffortByStep !== false))
  );
  isDirtyRef.current = isDirty;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <form
        className="drawer-panel is-config-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="config-drawer-title"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="drawer-header">
          <div className="drawer-header-text">
            <h2 id="config-drawer-title" className="drawer-title">
              模型与 Agent 通道配置
            </h2>
            <p className="drawer-subtitle">
              统一调度本地 T3 ACP Agent、内置/CLI API 凭证与自定义端点；明文密钥仅留服务端
            </p>
          </div>
          <div className="drawer-header-actions">
            {onRefreshConfig && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={refreshingConfig}
                onClick={() => void onRefreshConfig()}
              >
                <RefreshCw
                  size={13}
                  className={refreshingConfig ? "spin" : undefined}
                  aria-hidden="true"
                />
                <span>{refreshingConfig ? "刷新中…" : "刷新发现"}</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost drawer-close-btn"
              onClick={onClose}
              aria-label="关闭设置抽屉"
            >
              <X size={15} />
            </button>
          </div>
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
                <span className={`status-dot ${actorReady ? "is-ok" : "is-warn"}`} aria-hidden="true" />
                {actorReady ? "已就绪" : actorSource === "acp" ? "未检出 CLI" : "未配密钥"}
              </span>
            </div>
            <div className="config-summary-model input-mono">
              {actorModel ||
                (actorSource === "acp"
                  ? `ACP · ${activeActorAcp?.name || actorAcpAgentId}`
                  : actorSource === "dsh"
                    ? activeActorPreset?.models[0]?.id || "跟随通道默认"
                    : "未选择模型")}
            </div>
            <div className="config-summary-sub">
              {actorSource === "acp"
                ? `${activeActorAcp?.name || actorAcpAgentId} (${actorAcpCommand || "未配置命令"})`
                : actorSource === "dsh"
                  ? activeActorPreset?.displayName || actorProviderId || "API 通道"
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
                  <span className={`status-dot ${narratorReady ? "is-ok" : "is-warn"}`} aria-hidden="true" />
                  {narratorReady ? "已就绪" : narratorSource === "acp" ? "未检出 CLI" : "未配密钥"}
                </span>
              ) : (
                <span className="status-indicator is-dim">
                  <span className="status-dot is-dim" aria-hidden="true" />
                  已关闭
                </span>
              )}
            </div>
            <div className="config-summary-model input-mono">
              {narratorEnabled
                ? narratorModel ||
                  (narratorSource === "acp"
                    ? `ACP · ${activeNarratorAcp?.name || narratorAcpAgentId}`
                    : narratorSource === "dsh"
                      ? activeNarratorPreset?.models[0]?.id || "跟随通道默认"
                      : "未选择模型")
                : "仅本地启发式摘要"}
            </div>
            <div className="config-summary-sub">
              {narratorEnabled
                ? `${narratorLang === "zh" ? "中文" : "EN"} · ${
                    narratorSource === "acp"
                      ? activeNarratorAcp?.name || narratorAcpAgentId
                      : narratorSource === "dsh"
                        ? activeNarratorPreset?.displayName || narratorProviderId || "API 通道"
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
            <span>资源总览</span>
            <span className="drawer-tab-count">
              {installedAcpCount}+{readyProviderCount}
            </span>
          </button>
        </div>

        <div className="drawer-body">
          {activeTab === "actor" && (
            <>
              {onChangeRunMode && (
                <section className="drawer-section">
                  <div className="drawer-section-head">
                    <h3 className="drawer-section-title">任务执行策略</h3>
                  </div>

                  <div className="field-group">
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
                      <label className="field-label">单轮最大探索步数（API / 本地模式）</label>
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
                    </div>
                  )}
                </section>
              )}

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">主执行通道与模型（Actor）</h3>
                </div>
                <ModelPicker
                  role="actor"
                  source={actorSource}
                  acpAgentId={actorAcpAgentId}
                  acpCommand={actorAcpCommand}
                  acpArgsText={actorAcpArgsText}
                  acpPermissionMode={actorAcpPerm}
                  providerId={actorProviderId}
                  apiStyle={actorApiStyle}
                  baseUrl={actorBaseUrl}
                  apiKey={actorApiKey}
                  model={actorModel}
                  effort={actorEffort}
                  savedSummary={config?.actor}
                  dshProviders={dshProviders}
                  acpAgents={acpAgents}
                  manualPresets={MANUAL_PRESETS}
                  effortOptions={EFFORT_OPTIONS}
                  mergedProviderModels={actorMergedModels}
                  acpRemoteModels={actorRemoteModels}
                  manualRemoteModels={actorRemoteModels}
                  fetching={fetchingKey === actorRemoteKey}
                  fetchStatus={fetchStatusByKey[actorRemoteKey]}
                  onChangeSource={setActorSource}
                  onSelectAcpAgent={(id) => handleSelectAcpAgent("actor", id)}
                  onChangeAcpCommand={setActorAcpCommand}
                  onChangeAcpArgsText={setActorAcpArgsText}
                  onChangeAcpPermissionMode={setActorAcpPerm}
                  onSelectProvider={handleActorPresetChange}
                  onApplyManualPreset={(preset) => {
                    setActorApiStyle(preset.apiStyle);
                    setActorBaseUrl(preset.baseUrl);
                    setActorModel(preset.model);
                  }}
                  onChangeApiStyle={setActorApiStyle}
                  onChangeBaseUrl={setActorBaseUrl}
                  onChangeApiKey={setActorApiKey}
                  onChangeModel={setActorModel}
                  onChangeEffort={setActorEffort}
                  onFetchModels={() => void handleFetchModels("actor")}
                />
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
                  <div className="seg-control" role="radiogroup" aria-label="解说语言">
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

                <ModelPicker
                  role="narrator"
                  source={narratorSource}
                  acpAgentId={narratorAcpAgentId}
                  acpCommand={narratorAcpCommand}
                  acpArgsText={narratorAcpArgsText}
                  acpPermissionMode={narratorAcpPerm}
                  providerId={narratorProviderId}
                  apiStyle={narratorApiStyle}
                  baseUrl={narratorBaseUrl}
                  apiKey={narratorApiKey}
                  model={narratorModel}
                  effort={narratorEffort}
                  savedSummary={config?.narrator}
                  dshProviders={dshProviders}
                  acpAgents={acpAgents}
                  manualPresets={MANUAL_PRESETS}
                  effortOptions={EFFORT_OPTIONS}
                  mergedProviderModels={narratorMergedModels}
                  acpRemoteModels={narratorRemoteModels}
                  manualRemoteModels={narratorRemoteModels}
                  fetching={fetchingKey === narratorRemoteKey}
                  fetchStatus={fetchStatusByKey[narratorRemoteKey]}
                  onChangeSource={setNarratorSource}
                  onSelectAcpAgent={(id) => handleSelectAcpAgent("narrator", id)}
                  onChangeAcpCommand={setNarratorAcpCommand}
                  onChangeAcpArgsText={setNarratorAcpArgsText}
                  onChangeAcpPermissionMode={setNarratorAcpPerm}
                  onSelectProvider={handleNarratorPresetChange}
                  onApplyManualPreset={(preset) => {
                    setNarratorApiStyle(preset.apiStyle);
                    setNarratorBaseUrl(preset.baseUrl);
                    setNarratorModel(preset.model);
                  }}
                  onChangeApiStyle={setNarratorApiStyle}
                  onChangeBaseUrl={setNarratorBaseUrl}
                  onChangeApiKey={setNarratorApiKey}
                  onChangeModel={setNarratorModel}
                  onChangeEffort={setNarratorEffort}
                  onFetchModels={() => void handleFetchModels("narrator")}
                />

                <div className="field-group">
                  <label className="field-label" htmlFor="narrator-step-effort">
                    步骤精讲推理档位上限
                  </label>
                  <select
                    id="narrator-step-effort"
                    className="select"
                    value={stepEffort}
                    disabled={!narratorEnabled}
                    onChange={(event) =>
                      setStepEffort(event.target.value as ReasoningEffort | "")
                    }
                  >
                    <option value="">智能默认（步骤上限 medium，追问保持主档位）</option>
                    <option value="off">off</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                    <option value="max">max</option>
                  </select>
                  <p className="field-hint">
                    默认会按步骤复杂度自动分层（扫描/简单搜索用 low，代码精读用 medium），左侧追问与总结仍使用主推理档位。
                  </p>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor="narrator-step-model">
                    步骤精讲专用模型（可选）
                  </label>
                  <input
                    id="narrator-step-model"
                    className="input"
                    type="text"
                    value={stepModel}
                    disabled={!narratorEnabled}
                    placeholder="留空沿用主模型（如填入轻快模型名加速单步卡片）"
                    onChange={(event) => setStepModel(event.target.value)}
                  />
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={autoEffortByStep}
                    disabled={!narratorEnabled}
                    onChange={(event) => setAutoEffortByStep(event.target.checked)}
                  />
                  <span>按步骤复杂度自动分层推理档位（扫描/单命中搜索自动降档为 low）</span>
                </label>
              </div>
            </section>
          )}

          {activeTab === "credentials" && (
            <>
              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">本机 ACP Agent CLI（T3 Code 通道）</h3>
                  <span className="status-indicator is-ok">
                    <Bot size={14} aria-hidden="true" />
                    <span>{installedAcpCount}/{totalNamedAcpCount} 已安装</span>
                  </span>
                </div>

                <div className="resource-list">
                  {acpAgents.filter((a) => a.id !== "custom").map((agent) => {
                    const isActorCurrent = actorSource === "acp" && actorAcpAgentId === agent.id;
                    const isNarratorCurrent = narratorSource === "acp" && narratorAcpAgentId === agent.id;
                    return (
                      <div key={agent.id} className="resource-row">
                        <div className="resource-row-head">
                          <div className="resource-name-wrap">
                            <span className="resource-title">{agent.name}</span>
                            <code className="resource-id input-mono">{agent.command}</code>
                          </div>
                          <span className={`status-indicator ${agent.available ? "is-ok" : "is-dim"}`}>
                            <span className={`status-dot ${agent.available ? "is-ok" : "is-dim"}`} aria-hidden="true" />
                            {agent.available ? "可执行" : "未在 PATH"}
                          </span>
                        </div>
                        <div className="resource-meta input-mono">
                          {[
                            agent.vendor,
                            agent.t3ProviderId ? `T3:${agent.t3ProviderId}` : null,
                            agent.transport,
                            agent.resolvedCommand || agent.args.join(" ")
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                        <div className="resource-actions">
                          <button
                            type="button"
                            className={`btn btn-sm${isActorCurrent ? " is-selected-role" : ""}`}
                            onClick={() => applyAcpToRole(agent, "actor")}
                          >
                            {isActorCurrent ? "已为主模型" : "设为主模型"}
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm${isNarratorCurrent ? " is-selected-role" : ""}`}
                            onClick={() => applyAcpToRole(agent, "narrator")}
                          >
                            {isNarratorCurrent ? "已为解说" : "设为解说"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="drawer-section">
                <div className="drawer-section-head">
                  <h3 className="drawer-section-title">模型 API 凭证通道</h3>
                  <div className="drawer-header-actions">
                    {onRefreshConfig && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={refreshingConfig}
                        onClick={() => void onRefreshConfig()}
                      >
                        <RefreshCw
                          size={12}
                          className={refreshingConfig ? "spin" : undefined}
                          aria-hidden="true"
                        />
                        <span>{refreshingConfig ? "刷新中…" : "刷新发现"}</span>
                      </button>
                    )}
                    <span className="status-indicator is-ok">
                      <ShieldCheck size={14} aria-hidden="true" />
                      <span>
                        {readyProviderCount}/{dshProviders.length} 就绪
                      </span>
                    </span>
                  </div>
                </div>

                {dshProviders.length === 0 ? (
                  <div className="drawer-empty-inline">
                    <p>
                      未检测到 ~/.dsh、~/.claude、~/.codex、~/.gemini 或环境变量中的模型通道，可直接配置自定义端点或使用零 Key 本地图谱演练。
                    </p>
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
            </>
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
