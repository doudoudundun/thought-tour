import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type {
  DshModelOption,
  DshProviderPreset,
  DualModelConfig,
  ModelEndpointConfig,
  ProviderSourceKind,
  RemoteModelListResponse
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
  bearerAuth?: boolean;
  headers: Record<string, string>;
  models: DshModelOption[];
  sourceKind: ProviderSourceKind;
}

export interface ProviderDiscoveryHomes {
  dshHome?: string;
  claudeHome?: string;
  codexHome?: string;
  geminiHome?: string;
}

export interface DshEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  apiStyle: ApiStyle;
}

export interface ProviderConnection {
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  apiStyle: ApiStyle;
}

export type ResolvedEndpoint = DshEndpoint;

const SOURCE_LABELS: Record<ProviderSourceKind, string> = {
  dsh: "DSH",
  "claude-code": "Claude Code",
  codex: "Codex CLI",
  "gemini-cli": "Gemini CLI",
  env: "环境变量",
  preset: "内置预设"
};

const KNOWN_DSH_PROVIDER_BASE_URLS: Record<string, string> = {
  "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4"
};

const CODEX_AUTH_SECRET_KEY =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bearer[_-]?token|token|secret|password|credential|key)$/i;

function collectCodexAuthSecrets(auth: Data, target: Set<string>): void {
  for (const [key, val] of Object.entries(auth)) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed && CODEX_AUTH_SECRET_KEY.test(key)) {
        target.add(trimmed);
      }
    }
  }
  const tokens = object(auth.tokens);
  for (const tokenKey of ["access_token", "refresh_token", "id_token"] as const) {
    const trimmed = str(tokens[tokenKey]);
    if (trimmed) target.add(trimmed);
  }
}

export function getDshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

function defaultClaudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

function defaultCodexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function defaultGeminiHome(): string {
  return process.env.GEMINI_HOME ?? join(homedir(), ".gemini");
}

function normalizeHomes(input?: string | ProviderDiscoveryHomes): ProviderDiscoveryHomes {
  if (typeof input === "string") return { dshHome: input };
  if (input !== undefined) return input;
  return {
    dshHome: getDshHome(),
    claudeHome: defaultClaudeHome(),
    codexHome: defaultCodexHome(),
    geminiHome: defaultGeminiHome()
  };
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

function parseTomlInlineTable(raw: string): Record<string, string> {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return {};
  const entries: string[] = [];
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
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
    if (ch === "," && quote === null) {
      entries.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(inner.slice(start));

  const result: Record<string, string> = {};
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    let entryQuote: '"' | "'" | null = null;
    let entryEscaped = false;
    let eqIdx = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (entryEscaped) {
        entryEscaped = false;
        continue;
      }
      if (ch === "\\" && entryQuote === '"') {
        entryEscaped = true;
        continue;
      }
      if (ch === '"' || ch === "'") {
        entryQuote = entryQuote === ch ? null : entryQuote === null ? ch : entryQuote;
        continue;
      }
      if (ch === "=" && entryQuote === null) {
        eqIdx = i;
        break;
      }
    }
    if (eqIdx <= 0) continue;
    const key = unquoteToml(trimmed.slice(0, eqIdx));
    const val = unquoteToml(trimmed.slice(eqIdx + 1));
    if (key && val) result[key] = val;
  }
  return result;
}

function parseCodexToml(text: string): {
  topLevel: Record<string, string>;
  providers: Map<string, Record<string, string>>;
  providerHeaders: Map<string, Record<string, string>>;
  profiles: Map<string, Record<string, string>>;
} {
  const topLevel: Record<string, string> = {};
  const providers = new Map<string, Record<string, string>>();
  const providerHeaders = new Map<string, Record<string, string>>();
  const profiles = new Map<string, Record<string, string>>();
  let currentProvider: string | null = null;
  let currentProfile: string | null = null;
  let currentSubTable: "http_headers" | "env_http_headers" | null = null;
  let inOtherSection = false;

  const ensureProvider = (id: string) => {
    if (!providers.has(id)) providers.set(id, {});
    if (!providerHeaders.has(id)) providerHeaders.set(id, {});
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      const providerMatch =
        /^model_providers\.("(?:[^"\\]|\\.)*"|'[^']*'|[^\s.]+)(?:\.(http_headers|env_http_headers))?$/.exec(
          section
        );
      const profileMatch =
        /^profiles\.("(?:[^"\\]|\\.)*"|'[^']*'|[^\s.]+)$/.exec(section);
      if (providerMatch) {
        currentProvider = unquoteToml(providerMatch[1]);
        currentProfile = null;
        currentSubTable = (providerMatch[2] as "http_headers" | "env_http_headers" | undefined) ?? null;
        inOtherSection = false;
        ensureProvider(currentProvider);
      } else if (profileMatch) {
        currentProvider = null;
        currentProfile = unquoteToml(profileMatch[1]);
        currentSubTable = null;
        inOtherSection = false;
        if (!profiles.has(currentProfile)) profiles.set(currentProfile, {});
      } else {
        currentProvider = null;
        currentProfile = null;
        currentSubTable = null;
        inOtherSection = true;
      }
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = unquoteToml(line.slice(0, eqIdx));
    const val = line.slice(eqIdx + 1).trim();
    if (currentProvider && currentSubTable) {
      if (!val.startsWith("{") && !val.startsWith("[")) {
        const cleaned = unquoteToml(val);
        if (cleaned) {
          providerHeaders.get(currentProvider)![key.toLowerCase()] =
            currentSubTable === "env_http_headers" ? `ref:${cleaned}` : cleaned;
        }
      }
      continue;
    }

    if (
      currentProvider &&
      (key === "http_headers" || key === "env_http_headers") &&
      val.startsWith("{") &&
      val.endsWith("}")
    ) {
      const parsed = parseTomlInlineTable(val);
      const targetHeaders = providerHeaders.get(currentProvider)!;
      for (const [headerName, headerValue] of Object.entries(parsed)) {
        targetHeaders[headerName.toLowerCase()] =
          key === "env_http_headers" ? `ref:${headerValue}` : headerValue;
      }
      continue;
    }

    if (!val.startsWith("{") && !val.startsWith("[")) {
      const cleaned = unquoteToml(val);
      if (currentProvider) {
        providers.get(currentProvider)![key] = cleaned;
      } else if (currentProfile) {
        profiles.get(currentProfile)![key] = cleaned;
      } else if (!inOtherSection) {
        topLevel[key] = cleaned;
      }
    }
  }
  return { topLevel, providers, providerHeaders, profiles };
}

function parseDotEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^export\s+/.test(line)) line = line.slice(6).trimStart();
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rawVal = match[2].trim();
    if (!rawVal) continue;
    if (rawVal.startsWith('"')) {
      let out = "";
      let escaped = false;
      for (let i = 1; i < rawVal.length; i++) {
        const ch = rawVal[i];
        if (escaped) {
          if (ch === "n") out += "\n";
          else if (ch === "r") out += "\r";
          else if (ch === "t") out += "\t";
          else out += ch;
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === '"') break;
        out += ch;
      }
      if (out.trim()) result[key] = out.trim();
    } else if (rawVal.startsWith("'")) {
      const end = rawVal.indexOf("'", 1);
      const out = (end > 0 ? rawVal.slice(1, end) : rawVal.slice(1)).trim();
      if (out) result[key] = out;
    } else {
      const cleaned = rawVal.replace(/\s+#.*$/, "").trim();
      if (cleaned) result[key] = cleaned;
    }
  }
  return result;
}

function parseHeaderLines(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = trimmed.slice(0, colonIdx).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    const value = trimmed.slice(colonIdx + 1).trim();
    if (value) result[name.toLowerCase()] = value;
  }
  return result;
}

function normalizeGeminiBaseUrl(raw?: string): string {
  const clean = (raw ?? "").trim().replace(/\/+$/, "");
  if (!clean) return "https://generativelanguage.googleapis.com/v1beta/openai";
  if (clean.endsWith("/openai") || clean.endsWith("/v1")) return clean;
  if (clean.endsWith("/v1beta")) return `${clean}/openai`;
  return `${clean}/v1beta/openai`;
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
      "anthropic",
      {
        displayName: "Anthropic (Claude)",
        apiStyle: "anthropic-messages",
        baseUrl: str(process.env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com",
        apiKeyEnv: "ANTHROPIC_API_KEY",
        altEnvKeys: ["ANTHROPIC_AUTH_TOKEN"],
        keyRef: "ANTHROPIC_API_KEY",
        headers: {},
        sourceKind: "preset",
        models: [
          { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000, supportsReasoning: true },
          { id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200_000, supportsReasoning: true },
          { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 200_000, supportsReasoning: true }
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
  const directSecrets = new Set<string>();

  if (homes.codexHome) {
    const [auth, rawToml] = await Promise.all([
      readJson(join(homes.codexHome, "auth.json")),
      readFile(join(homes.codexHome, "config.toml"), "utf8").catch(() => "")
    ]);
    collectCodexAuthSecrets(auth, directSecrets);
    const authKey = str(auth.OPENAI_API_KEY);
    const { topLevel, providers: codexProviders, providerHeaders, profiles: codexProfiles } = parseCodexToml(rawToml);
    const activeProfileName = str(topLevel.profile);
    const activeProfile = activeProfileName ? codexProfiles.get(activeProfileName) : undefined;
    const activeCodexModel = str(activeProfile?.model) || str(topLevel.model);
    const activeProviderName = str(activeProfile?.model_provider) || str(topLevel.model_provider);

    for (const [id, fields] of codexProviders) {
      const rawWireApi = (fields.wire_api || "").toLowerCase();
      const style: ApiStyle =
        rawWireApi === "chat" || rawWireApi === "chat_completions" || rawWireApi === "openai-completions"
          ? "openai-completions"
          : rawWireApi === "anthropic" || rawWireApi === "anthropic-messages"
            ? "anthropic-messages"
            : "openai-responses";
      const baseUrl = fields.base_url || (id === "openai" ? "https://api.openai.com/v1" : "");
      if (!baseUrl) continue;
      const bearer = fields.experimental_bearer_token || fields.bearer_token || fields.api_key || "";
      const envKey = fields.env_key || (bearer ? "" : "OPENAI_API_KEY");
      const authEntry =
        (envKey ? str(auth[envKey]) : "") ||
        (fields.requires_openai_auth === "true" || !fields.env_key ? authKey : "");
      const targetId = id === "openai" ? "codex-openai" : id;
      const previous = providers.get(targetId);
      const modelMap = new Map<string, DshModelOption>();
      const pushCodexModel = (modelId: string) => {
        const clean = modelId.trim();
        if (!clean || modelMap.has(clean)) return;
        modelMap.set(clean, { id: clean, name: clean, supportsReasoning: true });
      };
      if (activeCodexModel && (!activeProviderName || activeProviderName === id)) {
        pushCodexModel(activeCodexModel);
      }
      if (fields.model) pushCodexModel(fields.model);
      for (const profile of codexProfiles.values()) {
        if (profile.model_provider === id && profile.model) {
          pushCodexModel(profile.model);
        }
      }
      for (const m of previous?.models ?? []) {
        modelMap.set(m.id, { ...m, ...modelMap.get(m.id) });
      }
      if (id === "openai") {
        const openaiDefaults: DshModelOption[] = [
          { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 400_000, supportsReasoning: true },
          { id: "o4-mini", name: "o4-mini", contextWindow: 200_000, supportsReasoning: true }
        ];
        for (const m of openaiDefaults) {
          if (!modelMap.has(m.id)) modelMap.set(m.id, m);
        }
      }
      providers.set(targetId, {
        displayName: fields.name || (id === "openai" ? "OpenAI (Codex CLI)" : id),
        apiStyle: style,
        baseUrl,
        apiKeyEnv: envKey,
        keyRef: envKey,
        literalKey: bearer || authEntry || (id === "openai" ? authKey : "") || previous?.literalKey,
        headers: { ...previous?.headers, ...(providerHeaders.get(id) ?? {}) },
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

  if (homes.claudeHome) {
    const [baseSettings, localSettings] = await Promise.all([
      readJson(join(homes.claudeHome, "settings.json")),
      readJson(join(homes.claudeHome, "settings.local.json"))
    ]);
    const baseEnv = strings(baseSettings.env);
    const localEnv = strings(localSettings.env);
    const claudeEnv = {
      ...baseEnv,
      ...localEnv
    };
    const defaultSonnet = claudeEnv.ANTHROPIC_DEFAULT_SONNET_MODEL || "";
    const defaultOpus = claudeEnv.ANTHROPIC_DEFAULT_OPUS_MODEL || "";
    const defaultHaiku = claudeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL || "";
    const smallFast = claudeEnv.ANTHROPIC_SMALL_FAST_MODEL || "";
    const reasoningModel = claudeEnv.ANTHROPIC_REASONING_MODEL || "";
    const subagentModel = claudeEnv.CLAUDE_CODE_SUBAGENT_MODEL || "";
    const resolveClaudeAlias = (value: string): string => {
      const trimmed = value.trim();
      if (!trimmed) return "";
      const lower = trimmed.toLowerCase();
      if (lower === "default") return "";
      if (lower === "sonnet") return defaultSonnet || "claude-sonnet-4-6";
      if (lower === "opus") return defaultOpus || "claude-opus-4-6";
      if (lower === "haiku") return defaultHaiku || "claude-haiku-4-5";
      return trimmed;
    };
    const rawSettingsModel = str(localSettings.model) || str(baseSettings.model);
    const configuredModel =
      resolveClaudeAlias(claudeEnv.ANTHROPIC_MODEL || "") || resolveClaudeAlias(rawSettingsModel);
    const claudeLiteralKey =
      localEnv.ANTHROPIC_API_KEY ||
      localEnv.ANTHROPIC_AUTH_TOKEN ||
      baseEnv.ANTHROPIC_API_KEY ||
      baseEnv.ANTHROPIC_AUTH_TOKEN ||
      "";
    const onlyAuthToken = localEnv.ANTHROPIC_API_KEY
      ? false
      : localEnv.ANTHROPIC_AUTH_TOKEN
        ? true
        : !baseEnv.ANTHROPIC_API_KEY && Boolean(baseEnv.ANTHROPIC_AUTH_TOKEN);
    const hasClaudeConfig = Boolean(
      claudeLiteralKey ||
        claudeEnv.ANTHROPIC_BASE_URL ||
        claudeEnv.ANTHROPIC_MODEL ||
        defaultOpus ||
        defaultSonnet ||
        defaultHaiku ||
        reasoningModel ||
        subagentModel ||
        configuredModel
    );

    if (hasClaudeConfig) {
      const anthropicDefaults = providers.get("anthropic")?.models ?? [];
      const fallbackMap = new Map(anthropicDefaults.map((m) => [m.id, m]));
      const modelMap = new Map<string, DshModelOption>();
      const pushModel = (id: string) => {
        if (!id) return;
        const presetMeta = fallbackMap.get(id);
        modelMap.set(
          id,
          presetMeta ?? { id, name: id, contextWindow: 200_000, supportsReasoning: true }
        );
      };
      pushModel(configuredModel);
      pushModel(defaultSonnet);
      pushModel(defaultOpus);
      pushModel(defaultHaiku);
      pushModel(reasoningModel);
      pushModel(subagentModel);
      pushModel(smallFast);
      for (const m of anthropicDefaults) modelMap.set(m.id, modelMap.get(m.id) ?? m);

      const customHeaders = claudeEnv.ANTHROPIC_CUSTOM_HEADERS
        ? parseHeaderLines(claudeEnv.ANTHROPIC_CUSTOM_HEADERS)
        : {};
      providers.set("claude-code", {
        displayName: "Claude Code",
        apiStyle: "anthropic-messages",
        baseUrl:
          claudeEnv.ANTHROPIC_BASE_URL ||
          str(process.env.ANTHROPIC_BASE_URL) ||
          "https://api.anthropic.com",
        apiKeyEnv: onlyAuthToken ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY",
        altEnvKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
        keyRef: onlyAuthToken ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY",
        literalKey: claudeLiteralKey || undefined,
        bearerAuth: onlyAuthToken,
        headers: customHeaders,
        sourceKind: "claude-code",
        models: [...modelMap.values()]
      });
    }
  }

  if (homes.geminiHome) {
    const [dotEnvRaw, settings] = await Promise.all([
      readFile(join(homes.geminiHome, ".env"), "utf8").catch(() => ""),
      readJson(join(homes.geminiHome, "settings.json"))
    ]);
    const geminiEnv = {
      ...parseDotEnv(dotEnvRaw),
      ...strings(settings.env)
    };
    const geminiKey = geminiEnv.GEMINI_API_KEY || "";
    const googleKey = geminiEnv.GOOGLE_API_KEY || "";
    const customBaseUrl = geminiEnv.GOOGLE_GEMINI_BASE_URL || "";
    const envModel = geminiEnv.GEMINI_MODEL || "";
    const settingsModel =
      typeof settings.model === "string" ? str(settings.model) : str(object(settings.model).name);
    const authType =
      str(object(object(settings.security).auth).selectedType) || str(settings.selectedAuthType);

    if (
      geminiKey ||
      googleKey ||
      customBaseUrl ||
      envModel ||
      settingsModel ||
      authType === "gemini-api-key"
    ) {
      const geminiDefaults = providers.get("gemini")?.models ?? [
        { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_000_000, supportsReasoning: true },
        { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1_000_000, supportsReasoning: true }
      ];
      const fallbackMap = new Map(geminiDefaults.map((m) => [m.id, m]));
      const modelMap = new Map<string, DshModelOption>();
      const activeModel = envModel || settingsModel || str(process.env.GEMINI_MODEL);
      if (activeModel) {
        modelMap.set(
          activeModel,
          fallbackMap.get(activeModel) ?? {
            id: activeModel,
            name: activeModel,
            contextWindow: 1_000_000,
            supportsReasoning: true
          }
        );
      }
      for (const m of geminiDefaults) {
        if (!modelMap.has(m.id)) modelMap.set(m.id, m);
      }
      const useGoogleEnv = !geminiKey && Boolean(googleKey);
      providers.set("gemini-cli", {
        displayName: "Gemini CLI",
        apiStyle: "openai-completions",
        baseUrl: normalizeGeminiBaseUrl(customBaseUrl || str(process.env.GOOGLE_GEMINI_BASE_URL)),
        apiKeyEnv: useGoogleEnv ? "GOOGLE_API_KEY" : "GEMINI_API_KEY",
        altEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        keyRef: useGoogleEnv ? "GOOGLE_API_KEY" : "GEMINI_API_KEY",
        literalKey: geminiKey || googleKey || undefined,
        headers: {},
        sourceKind: "gemini-cli",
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
          if (style !== "openai-completions" && style !== "openai-responses" && style !== "anthropic-messages") continue;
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
            baseUrl: str(raw.baseUrl ?? raw.baseURL) || previous?.baseUrl || KNOWN_DSH_PROVIDER_BASE_URLS[id] || "",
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

  const resolveKeyInfo = (provider: Provider): { key: string; fromAuthToken: boolean } => {
    if (provider.literalKey) {
      return { key: provider.literalKey, fromAuthToken: Boolean(provider.bearerAuth) };
    }
    const primary = resolveRef(provider.keyRef);
    if (primary) {
      return { key: primary, fromAuthToken: provider.keyRef === "ANTHROPIC_AUTH_TOKEN" };
    }
    for (const alt of provider.altEnvKeys ?? []) {
      const val = resolveRef(alt);
      if (val) {
        return { key: val, fromAuthToken: alt === "ANTHROPIC_AUTH_TOKEN" };
      }
    }
    return { key: "", fromAuthToken: false };
  };

  const apiKey = (provider: Provider): string => resolveKeyInfo(provider).key;

  const resolveSourceKind = (provider: Provider): ProviderSourceKind => {
    if (provider.sourceKind === "dsh" || dshRefKeys.has(provider.keyRef)) return "dsh";
    if (provider.sourceKind === "claude-code") return "claude-code";
    if (provider.sourceKind === "codex" || codexRefKeys.has(provider.keyRef)) return "codex";
    if (provider.sourceKind === "gemini-cli") return "gemini-cli";
    if (apiKey(provider)) return "env";
    return "preset";
  };

  function headers(provider: Provider): Record<string, string> {
    const resolved = Object.fromEntries(
      Object.entries(provider.headers).flatMap(([key, input]) => {
        const direct = refName(input);
        const value =
          direct !== input || Object.hasOwn(refs, input)
            ? resolveRef(direct)
            : input.replace(/\$\{(?:env:|ref:)?([^}]+)\}/g, (_, ref: string) => resolveRef(ref));
        return value ? [[key, value]] : [];
      })
    );
    if (provider.apiStyle === "anthropic-messages") {
      const keyInfo = resolveKeyInfo(provider);
      const lowerKeys = new Set(Object.keys(resolved).map((k) => k.toLowerCase()));
      if (
        keyInfo.key &&
        keyInfo.fromAuthToken &&
        !lowerKeys.has("authorization") &&
        !lowerKeys.has("x-api-key")
      ) {
        resolved.authorization = `Bearer ${keyInfo.key}`;
      }
    }
    return resolved;
  }

  const secrets = new Set([
    ...Object.values(refs).map((value) => value.trim()),
    ...directSecrets
  ]);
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
  return [...providers]
    .filter(([, provider]) => Boolean(provider.baseUrl))
    .map(([providerId, provider]) => {
      const sourceKind = resolveSourceKind(provider);
      return {
        providerId: safe(providerId),
        displayName: safe(provider.displayName),
        apiStyle: provider.apiStyle,
        baseUrl: safe(provider.baseUrl),
        apiKeyEnv: safe(provider.apiKeyEnv),
        hasCredential: Boolean(provider.baseUrl && apiKey(provider)),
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

export async function resolveProviderConnection(
  providerId: string,
  homes?: string | ProviderDiscoveryHomes
): Promise<ProviderConnection | null> {
  const loaded = await load(homes);
  const provider = loaded.providers.get(providerId);
  if (!provider || !provider.baseUrl) return null;
  const apiKey = loaded.apiKey(provider);
  if (!apiKey && providerId !== "ollama") return null;
  return {
    baseUrl: provider.baseUrl,
    apiKey,
    headers: loaded.headers(provider),
    apiStyle: provider.apiStyle
  };
}

export function buildModelsListUrl(baseUrl: string, apiStyle: ApiStyle = "openai-completions"): URL {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Invalid provider endpoint");
  }
  let path = url.pathname.replace(/\/+$/, "");
  path = path.replace(/(?:\/chat\/completions|\/responses|\/messages)$/, "");
  if (path.endsWith("/models")) {
    url.pathname = path;
    return url;
  }
  if (apiStyle === "anthropic-messages") {
    url.pathname = path.endsWith("/v1") ? `${path}/models` : `${path}/v1/models`;
    return url;
  }
  url.pathname = path ? `${path}/models` : "/v1/models";
  return url;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  return undefined;
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Response too large");
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

export async function fetchRemoteProviderModels(
  connection: ProviderConnection,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<RemoteModelListResponse> {
  let targetUrl: URL;
  try {
    targetUrl = buildModelsListUrl(connection.baseUrl, connection.apiStyle);
  } catch {
    return {
      ok: false,
      models: [],
      error: "端点 URL 无效，无法拼接 /models 地址，请检查 Base URL"
    };
  }

  const endpointUrl = targetUrl.toString();
  const headers = new Headers({ Accept: "application/json" });
  const anthropic = connection.apiStyle === "anthropic-messages";
  if (anthropic) {
    headers.set("anthropic-version", "2023-06-01");
  }
  for (const [k, v] of Object.entries(connection.headers ?? {})) {
    if (v.trim()) headers.set(k, v.trim());
  }
  const key = connection.apiKey.trim();
  if (key) {
    if (anthropic) {
      if (!headers.has("x-api-key") && !headers.has("authorization")) {
        headers.set("x-api-key", key);
      }
    } else if (!headers.has("authorization")) {
      headers.set("Authorization", `Bearer ${key}`);
    }
  }

  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let resp: Response;
  try {
    resp = await fetch(targetUrl, {
      method: "GET",
      headers,
      redirect: "error",
      signal
    });
  } catch {
    return {
      ok: false,
      models: [],
      endpointUrl,
      error: "无法连接远端 /models 接口，请检查网络或端点地址，也可直接手动输入模型 ID"
    };
  }

  if (!resp.ok) {
    await resp.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      models: [],
      endpointUrl,
      error: `远端模型接口返回 HTTP ${resp.status}，该第三方端点可能未提供 /models，请直接手动输入模型 ID`
    };
  }

  let parsed: unknown;
  try {
    const raw = await readBoundedText(resp, 2 * 1024 * 1024);
    parsed = JSON.parse(raw);
  } catch (err) {
    const tooLarge = err instanceof Error && err.message === "Response too large";
    return {
      ok: false,
      models: [],
      endpointUrl,
      error: tooLarge
        ? "远端模型列表响应体积超过 2MB 限制，请直接手动输入模型 ID"
        : "远端 /models 返回非 JSON 响应，请直接手动输入模型 ID"
    };
  }

  const parsedObj = object(parsed);
  const rawItems = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsedObj.data)
      ? parsedObj.data
      : Array.isArray(parsedObj.models)
        ? parsedObj.models
        : null;

  if (!rawItems) {
    return {
      ok: false,
      models: [],
      endpointUrl,
      error: "远端 /models 响应格式未识别，请直接手动输入模型 ID"
    };
  }

  const seen = new Set<string>();
  const models: DshModelOption[] = [];
  for (const item of rawItems) {
    if (models.length >= 200) break;
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: id });
      continue;
    }
    const rec = object(item);
    const rawId = str(rec.id ?? rec.name ?? rec.model);
    const id = rawId.replace(/^models\//, "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = str(rec.display_name ?? rec.displayName ?? rec.name ?? rec.id);
    const name = rawName.replace(/^models\//, "").trim() || id;
    const contextWindow =
      positiveInt(rec.context_window) ??
      positiveInt(rec.contextWindow) ??
      positiveInt(rec.context_length) ??
      positiveInt(rec.max_context_length) ??
      positiveInt(rec.inputTokenLimit);
    const maxTokens =
      positiveInt(rec.max_tokens) ??
      positiveInt(rec.maxTokens) ??
      positiveInt(rec.max_output_tokens) ??
      positiveInt(rec.outputTokenLimit);
    const supportsReasoning =
      typeof rec.supportsReasoning === "boolean"
        ? rec.supportsReasoning
        : typeof rec.reasoning === "boolean"
          ? rec.reasoning
          : undefined;
    models.push({
      id,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
    });
  }

  return { ok: true, models, endpointUrl };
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
  const pickOrder = (style: ApiStyle, preferredSources: ProviderSourceKind[]) => {
    for (const source of preferredSources) {
      const match = readyList.find(
        ([, provider]) => provider.apiStyle === style && resolveSourceKind(provider) === source
      );
      if (match) return match;
    }
    return undefined;
  };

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
      pickOrder("openai-completions", ["gemini-cli", "codex", "env"]) ??
      pickOrder("anthropic-messages", ["claude-code", "dsh", "env"]) ??
      pickOrder("openai-responses", ["codex", "dsh", "env"]) ??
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
