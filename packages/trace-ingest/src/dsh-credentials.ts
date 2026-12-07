import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type {
  DshModelOption,
  DshProviderPreset,
  DualModelConfig,
  ModelEndpointConfig,
  ProviderSourceKind
} from "@thought-tour/shared";

type ApiStyle = DshProviderPreset["apiStyle"];
type Data = Record<string, unknown>;

interface Provider {
  displayName: string;
  apiStyle: ApiStyle;
  baseUrl: string;
  apiKeyEnv: string;
  altEnvKeys?: string[];
  keyRef: string;
  literalKey?: string;
  headers: Record<string, string>;
  models: DshModelOption[];
  sourceKind: ProviderSourceKind;
}

export interface ProviderDiscoveryHomes {
  dshHome?: string;
  codexHome?: string;
}

export interface DshEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  apiStyle: ApiStyle;
}

export type ResolvedEndpoint = DshEndpoint;

const SOURCE_LABELS: Record<ProviderSourceKind, string> = {
  dsh: "DSH",
  codex: "Codex CLI",
  env: "环境变量",
  preset: "内置预设"
};

export function getDshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

function defaultCodexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function normalizeHomes(input?: string | ProviderDiscoveryHomes): ProviderDiscoveryHomes {
  if (typeof input === "string") return { dshHome: input };
  if (input !== undefined) return input;
  return { dshHome: getDshHome(), codexHome: defaultCodexHome() };
}

function object(value: unknown): Data {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(object(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0
    )
  );
}

async function readYaml(path: string): Promise<unknown> {
  try {
    return parse(await readFile(path, "utf8"), { logLevel: "silent" });
  } catch {
    return undefined;
  }
}

async function readJson(path: string): Promise<Data> {
  try {
    return object(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return {};
  }
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : quote === null ? ch : quote;
      continue;
    }
    if (ch === "#" && quote === null) return line.slice(0, i);
  }
  return line;
}

function unquoteToml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseCodexToml(text: string): {
  topLevel: Record<string, string>;
  providers: Map<string, Record<string, string>>;
} {
  const topLevel: Record<string, string> = {};
  const providers = new Map<string, Record<string, string>>();
  let currentProvider: string | null = null;
  let inOtherSection = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      const providerMatch = /^model_providers\.([^\s.]+)$/.exec(section);
      if (providerMatch) {
        currentProvider = unquoteToml(providerMatch[1]);
        inOtherSection = false;
        if (!providers.has(currentProvider)) providers.set(currentProvider, {});
      } else {
        currentProvider = null;
        inOtherSection = true;
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = unquoteToml(line.slice(0, eqIdx));
    const val = line.slice(eqIdx + 1).trim();
    if (!val.startsWith("{") && !val.startsWith("[")) {
      const cleaned = unquoteToml(val);
      if (currentProvider) {
        providers.get(currentProvider)![key] = cleaned;
      } else if (!inOtherSection) {
        topLevel[key] = cleaned;
      }
    }
  }
  return { topLevel, providers };
}

function models(value: unknown): DshModelOption[] {
  const entries = Array.isArray(value)
    ? value.map((item) => [typeof item === "string" ? item : str(object(item).id), item] as const)
    : Object.entries(object(value));
  return entries.flatMap(([id, raw]) => {
    if (!id) return [];
    const item = object(raw);
    return [{
      id,
      name: str(item.name ?? item.displayName) || id,
      contextWindow: typeof item.contextWindow === "number" ? item.contextWindow : undefined,
      maxTokens: typeof item.maxTokens === "number" ? item.maxTokens : undefined,
      supportsReasoning:
        typeof (item.supportsReasoning ?? item.reasoning) === "boolean"
          ? ((item.supportsReasoning ?? item.reasoning) as boolean)
          : undefined
    }];
  });
}

function refName(value: string): string {
  // DSH supports literal ref names and interpolation in provider fields.
  return (
    /^\$\{(?:env:|ref:)?([^}]+)\}$/.exec(value)?.[1] ??
    /^(?:env:|ref:|\$)(.+)$/.exec(value)?.[1] ??
    value
  );
}

function ollamaBaseUrl(): string {
  const host = str(process.env.OLLAMA_HOST);
  if (!host) return "http://127.0.0.1:11434/v1";
  const normalized = /^https?:\/\//i.test(host) ? host : `http://${host}`;
  const clean = normalized.replace(/\/+$/, "");
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
}

function fallbackProviders(): Map<string, Provider> {
  return new Map([
    [
      "openai",
      {
        displayName: "OpenAI",
        apiStyle: "openai-responses",
        baseUrl: str(process.env.OPENAI_BASE_URL) || "https://api.openai.com/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        keyRef: "OPENAI_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 400_000, supportsReasoning: true },
          { id: "o4-mini", name: "o4-mini", contextWindow: 200_000, supportsReasoning: true },
          { id: "gpt-4.1", name: "GPT-4.1", contextWindow: 1_000_000 }
        ]
      }
    ],
    [
      "deepseek",
      {
        displayName: "DeepSeek",
        apiStyle: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        keyRef: "DEEPSEEK_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "deepseek-reasoner", name: "DeepSeek Reasoner", contextWindow: 128_000, supportsReasoning: true },
          { id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: 128_000 }
        ]
      }
    ],
    [
      "openrouter",
      {
        displayName: "OpenRouter",
        apiStyle: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKeyEnv: "OPENROUTER_API_KEY",
        keyRef: "OPENROUTER_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "deepseek/deepseek-r1", name: "DeepSeek R1", contextWindow: 128_000, supportsReasoning: true },
          { id: "openai/o4-mini", name: "OpenAI o4-mini", contextWindow: 200_000, supportsReasoning: true },
          { id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200_000, supportsReasoning: true }
        ]
      }
    ],
    [
      "gemini",
      {
        displayName: "Google Gemini",
        apiStyle: "openai-completions",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKeyEnv: "GEMINI_API_KEY",
        altEnvKeys: ["GOOGLE_API_KEY"],
        keyRef: "GEMINI_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_000_000, supportsReasoning: true },
          { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1_000_000, supportsReasoning: true }
        ]
      }
    ],
    [
      "dashscope",
      {
        displayName: "阿里云百炼 (Qwen)",
        apiStyle: "openai-completions",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        apiKeyEnv: "DASHSCOPE_API_KEY",
        keyRef: "DASHSCOPE_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "qwq-plus", name: "QwQ Plus", contextWindow: 128_000, supportsReasoning: true },
          { id: "qwen3-235b-a22b", name: "Qwen3 235B", contextWindow: 128_000, supportsReasoning: true }
        ]
      }
    ],
    [
      "moonshot",
      {
        displayName: "Moonshot (Kimi)",
        apiStyle: "openai-completions",
        baseUrl: "https://api.moonshot.cn/v1",
        apiKeyEnv: "MOONSHOT_API_KEY",
        keyRef: "MOONSHOT_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "kimi-k2-thinking", name: "Kimi K2 Thinking", contextWindow: 256_000, supportsReasoning: true },
          { id: "moonshot-v1-128k", name: "Moonshot v1 128K", contextWindow: 128_000 }
        ]
      }
    ],
    [
      "siliconflow",
      {
        displayName: "SiliconFlow",
        apiStyle: "openai-completions",
        baseUrl: "https://api.siliconflow.cn/v1",
        apiKeyEnv: "SILICONFLOW_API_KEY",
        keyRef: "SILICONFLOW_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "deepseek-ai/DeepSeek-R1", name: "DeepSeek-R1", contextWindow: 128_000, supportsReasoning: true },
          { id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek-V3", contextWindow: 128_000 }
        ]
      }
    ],
    [
      "ollama",
      {
        displayName: "Ollama 本地模型",
        apiStyle: "openai-completions",
        baseUrl: ollamaBaseUrl(),
        apiKeyEnv: "OLLAMA_API_KEY",
        keyRef: "OLLAMA_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "deepseek-r1:14b", name: "DeepSeek-R1 14B", contextWindow: 64_000, supportsReasoning: true },
          { id: "qwen2.5-coder:14b", name: "Qwen2.5 Coder 14B", contextWindow: 32_000 }
        ]
      }
    ]
  ]);
}

async function load(homesInput?: string | ProviderDiscoveryHomes) {
  const homes = normalizeHomes(homesInput);
  const providers = fallbackProviders();
  const refs: Record<string, string> = {};
  const dshRefKeys = new Set<string>();
  const codexRefKeys = new Set<string>();

  if (homes.codexHome) {
    const [auth, rawToml] = await Promise.all([
      readJson(join(homes.codexHome, "auth.json")),
      readFile(join(homes.codexHome, "config.toml"), "utf8").catch(() => "")
    ]);
    const authKey = str(auth.OPENAI_API_KEY);
    const { topLevel, providers: codexProviders } = parseCodexToml(rawToml);
    const activeCodexModel = str(topLevel.model);
    const activeProviderName = str(topLevel.model_provider);

    for (const [id, fields] of codexProviders) {
      const style: ApiStyle =
        fields.wire_api === "chat" ? "openai-completions" : "openai-responses";
      const baseUrl = fields.base_url || (id === "openai" ? "https://api.openai.com/v1" : "");
      if (!baseUrl) continue;
      const bearer = fields.experimental_bearer_token || "";
      const envKey = fields.env_key || (bearer ? "" : "OPENAI_API_KEY");
      const targetId = id === "openai" ? "codex-openai" : id;
      const previous = providers.get(targetId);
      const modelMap = new Map((previous?.models ?? []).map((m) => [m.id, m]));
      if (activeCodexModel && (!activeProviderName || activeProviderName === id)) {
        modelMap.set(activeCodexModel, { id: activeCodexModel, name: activeCodexModel, supportsReasoning: true });
      }
      providers.set(targetId, {
        displayName: fields.name || (id === "openai" ? "OpenAI (Codex CLI)" : id),
        apiStyle: style,
        baseUrl,
        apiKeyEnv: envKey,
        keyRef: envKey,
        literalKey: bearer || (id === "openai" ? authKey : "") || previous?.literalKey,
        headers: previous?.headers ?? {},
        sourceKind: "codex",
        models: [...modelMap.values()]
      });
    }

    if (authKey && !providers.has("codex-openai")) {
      const codexModels: DshModelOption[] = [
        ...(activeCodexModel && (!activeProviderName || activeProviderName === "openai")
          ? [{ id: activeCodexModel, name: activeCodexModel, supportsReasoning: true }]
          : []),
        { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 400_000, supportsReasoning: true },
        { id: "o4-mini", name: "o4-mini", contextWindow: 200_000, supportsReasoning: true }
      ];
      const modelMap = new Map(codexModels.map((m) => [m.id, m]));
      providers.set("codex-openai", {
        displayName: "OpenAI (Codex CLI)",
        apiStyle: "openai-responses",
        baseUrl: str(process.env.OPENAI_BASE_URL) || "https://api.openai.com/v1",
        apiKeyEnv: "OPENAI_API_KEY",
        keyRef: "OPENAI_API_KEY",
        literalKey: authKey,
        headers: {},
        sourceKind: "codex",
        models: [...modelMap.values()]
      });
    }
  }

  if (homes.dshHome) {
    const dshRefs = strings(object(await readYaml(join(homes.dshHome, ".credentials.yaml"))).refs);
    for (const [k, v] of Object.entries(dshRefs)) {
      refs[k] = v;
      dshRefKeys.add(k);
    }

    const patches = await Promise.all(
      ["default", "tui", "web", "acp"].map((profile) =>
        readYaml(join(homes.dshHome!, "profiles", profile, "cordis.patch.yml"))
      )
    );

    for (const patch of patches) {
      if (!Array.isArray(patch)) continue;
      for (const entry of patch) {
        const plugin = object(entry);
        if (plugin.id !== "llm-pi-ai") continue;
        for (const [id, value] of Object.entries(object(object(plugin.config).providers))) {
          const raw = object(value);
          const previous = providers.get(id);
          const style =
            str(raw.apiStyle ?? raw.api ?? raw.apiType) || previous?.apiStyle || "openai-completions";
          if (style !== "openai-completions" && style !== "openai-responses") continue;
          const credential = raw.apiKey;
          const credentialObject = object(credential);
          const explicitRef = str(
            raw.apiKeyEnv ?? raw.apiKeyRef ?? credentialObject.ref ?? credentialObject.env
          );
          const inputKey = str(credential);
          const inferredRef =
            inputKey &&
            (inputKey in refs || /^[A-Z][A-Z0-9_]+$/.test(inputKey) || /^(?:\$|env:|ref:)/.test(inputKey));
          const keyRef = refName(explicitRef || (inferredRef ? inputKey : "") || previous?.keyRef || "");
          const rawHeaders = Object.fromEntries(
            Object.entries(object(raw.headers)).flatMap(([key, header]) => {
              const ref = str(object(header).ref ?? object(header).env);
              const valueStr = str(header) || (ref ? "ref:" + ref : "");
              return valueStr ? [[key.toLowerCase(), valueStr]] : [];
            })
          );
          const modelMap = new Map((previous?.models ?? []).map((model) => [model.id, model]));
          for (const model of models(raw.models)) modelMap.set(model.id, { ...modelMap.get(model.id), ...model });
          providers.set(id, {
            displayName: str(raw.displayName ?? raw.name) || previous?.displayName || id,
            apiStyle: style,
            baseUrl: str(raw.baseUrl ?? raw.baseURL) || previous?.baseUrl || "",
            apiKeyEnv: keyRef,
            keyRef,
            literalKey:
              inputKey && !inferredRef
                ? inputKey
                : explicitRef || inferredRef
                  ? undefined
                  : previous?.literalKey,
            headers: { ...previous?.headers, ...rawHeaders },
            sourceKind: "dsh",
            models: [...modelMap.values()]
          });
        }
      }
    }
  }

  function resolveRef(ref: string): string {
    if (!ref) return "";
    return (Object.hasOwn(refs, ref) ? refs[ref] : process.env[ref])?.trim() ?? "";
  }

  const apiKey = (provider: Provider): string => {
    const direct = provider.literalKey || resolveRef(provider.keyRef) || "";
    if (direct) return direct;
    for (const alt of provider.altEnvKeys ?? []) {
      const val = resolveRef(alt);
      if (val) return val;
    }
    return "";
  };

  const resolveSourceKind = (provider: Provider): ProviderSourceKind => {
    if (provider.sourceKind === "dsh" || dshRefKeys.has(provider.keyRef)) return "dsh";
    if (provider.sourceKind === "codex" || codexRefKeys.has(provider.keyRef)) return "codex";
    if (apiKey(provider)) return "env";
    return "preset";
  };

  function headers(provider: Provider): Record<string, string> {
    return Object.fromEntries(
      Object.entries(provider.headers).flatMap(([key, input]) => {
        const direct = refName(input);
        const value =
          direct !== input || Object.hasOwn(refs, input)
            ? resolveRef(direct)
            : input.replace(/\$\{(?:env:|ref:)?([^}]+)\}/g, (_, ref: string) => resolveRef(ref));
        return value ? [[key, value]] : [];
      })
    );
  }

  const secrets = new Set(Object.values(refs).map((value) => value.trim()));
  for (const provider of providers.values()) {
    if (provider.literalKey) secrets.add(provider.literalKey);
    secrets.add(apiKey(provider));
    for (const value of Object.values(headers(provider))) {
      secrets.add(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value)?.[1];
      if (bearer) secrets.add(bearer);
    }
  }
  secrets.delete("");
  return { providers, apiKey, resolveSourceKind, headers, secrets };
}

export async function getProviderRedactions(homes?: string | ProviderDiscoveryHomes): Promise<string[]> {
  return [...(await load(homes)).secrets];
}

export async function getDshRedactions(dshHome = getDshHome()): Promise<string[]> {
  return getProviderRedactions({ dshHome });
}

export async function discoverProviders(homes?: string | ProviderDiscoveryHomes): Promise<DshProviderPreset[]> {
  const { providers, apiKey, resolveSourceKind, secrets } = await load(homes);
  const sorted = [...secrets].sort((a, b) => b.length - a.length);
  const safe = (value: string) => {
    for (const secret of sorted) value = value.replaceAll(secret, "[redacted]");
    return value;
  };
  return [...providers].map(([providerId, provider]) => {
    const sourceKind = resolveSourceKind(provider);
    return {
      providerId: safe(providerId),
      displayName: safe(provider.displayName),
      apiStyle: provider.apiStyle,
      baseUrl: safe(provider.baseUrl),
      apiKeyEnv: safe(provider.apiKeyEnv),
      hasCredential: Boolean(apiKey(provider)),
      hasCustomHeaders: Object.keys(provider.headers).length > 0,
      sourceKind,
      sourceLabel: SOURCE_LABELS[sourceKind],
      models: provider.models.map((model) => ({ ...model, id: safe(model.id), name: safe(model.name) }))
    };
  });
}

export async function discoverDshProviders(dshHome = getDshHome()): Promise<DshProviderPreset[]> {
  return discoverProviders({ dshHome });
}

export async function resolveProviderEndpoint(
  providerId: string,
  modelId?: string,
  homes?: string | ProviderDiscoveryHomes
): Promise<DshEndpoint | null> {
  const loaded = await load(homes);
  const provider = loaded.providers.get(providerId);
  if (!provider) return null;
  const apiKey = loaded.apiKey(provider);
  const model = modelId?.trim() || provider.models[0]?.id;
  if (!apiKey || !provider.baseUrl || !model) return null;
  return {
    baseUrl: provider.baseUrl,
    model,
    apiKey,
    headers: loaded.headers(provider),
    apiStyle: provider.apiStyle
  };
}

export async function resolveDshEndpoint(
  providerId: string,
  modelId?: string,
  dshHome = getDshHome()
): Promise<DshEndpoint | null> {
  return resolveProviderEndpoint(providerId, modelId, { dshHome });
}

export async function getDefaultDshConfig(
  homesInput?: string | ProviderDiscoveryHomes
): Promise<DualModelConfig> {
  const { providers, apiKey, resolveSourceKind } = await load(homesInput);
  const apiling = providers.get("apiling");
  let selection: ModelEndpointConfig = { source: "manual", baseUrl: "", apiKey: "", model: "" };

  const readyList = [...providers.entries()].filter(
    ([, provider]) => provider.baseUrl && apiKey(provider)
  );
  const pickOrder = (style: ApiStyle, preferredSources: ProviderSourceKind[]) =>
    readyList.find(
      ([, provider]) =>
        provider.apiStyle === style && preferredSources.includes(resolveSourceKind(provider))
    );

  if (apiling?.baseUrl && apiKey(apiling)) {
    selection = {
      source: "dsh",
      dshProviderId: "apiling",
      baseUrl: apiling.baseUrl,
      apiKey: "",
      model: "deepseek-v4.1-flash"
    };
  } else {
    const picked =
      pickOrder("openai-completions", ["dsh"]) ??
      pickOrder("openai-completions", ["codex", "env"]) ??
      readyList[0];
    if (picked) {
      const [id, provider] = picked;
      selection = {
        source: "dsh",
        dshProviderId: id,
        baseUrl: provider.baseUrl,
        apiKey: "",
        model: provider.models[0]?.id ?? (id === "openrouter" ? "openrouter/auto" : "")
      };
    }
  }

  return {
    actor: { ...selection, reasoningEffort: "medium" },
    narrator: { ...selection, enabled: true, language: "zh", reasoningEffort: "off" }
  };
}
