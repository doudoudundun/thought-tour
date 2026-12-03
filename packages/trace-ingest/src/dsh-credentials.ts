import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import type { DshModelOption, DshProviderPreset, DualModelConfig, ModelEndpointConfig } from "@thought-tour/shared";

type ApiStyle = DshProviderPreset["apiStyle"];
type Data = Record<string, unknown>;

interface Provider {
  displayName: string;
  apiStyle: ApiStyle;
  baseUrl: string;
  apiKeyEnv: string;
  keyRef: string;
  literalKey?: string;
  headers: Record<string, string>;
  models: DshModelOption[];
}

export interface DshEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  apiStyle: ApiStyle;
}

export function getDshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

function object(value: unknown): Data {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function strings(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, string] =>
    typeof entry[1] === "string" && entry[1].trim().length > 0));
}

async function readYaml(path: string): Promise<unknown> {
  try {
    return parse(await readFile(path, "utf8"), { logLevel: "silent" });
  } catch {
    return undefined;
  }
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
      supportsReasoning: typeof (item.supportsReasoning ?? item.reasoning) === "boolean"
        ? (item.supportsReasoning ?? item.reasoning) as boolean : undefined
    }];
  });
}

function refName(value: string): string {
  // DSH supports literal ref names and interpolation in provider fields.
  return /^\$\{(?:env:|ref:)?([^}]+)\}$/.exec(value)?.[1]
    ?? /^(?:env:|ref:|\$)(.+)$/.exec(value)?.[1]
    ?? value;
}

function fallbackProviders(): Map<string, Provider> {
  return new Map([
    ["deepseek", {
      displayName: "DeepSeek", apiStyle: "openai-completions", baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY", keyRef: "DEEPSEEK_API_KEY", headers: {},
      models: [{ id: "deepseek-reasoner", name: "DeepSeek Reasoner", supportsReasoning: true },
        { id: "deepseek-chat", name: "DeepSeek Chat" }]
    }],
    ["openrouter", {
      displayName: "OpenRouter", apiStyle: "openai-completions", baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY", keyRef: "OPENROUTER_API_KEY", headers: {}, models: []
    }]
  ]);
}

async function load(dshHome: string) {
  const refs = strings(object(await readYaml(join(dshHome, ".credentials.yaml"))).refs);
  const providers = fallbackProviders();
  const patches = await Promise.all(["default", "tui", "web", "acp"].map((profile) =>
    readYaml(join(dshHome, "profiles", profile, "cordis.patch.yml"))));

  for (const patch of patches) {
    if (!Array.isArray(patch)) continue;
    for (const entry of patch) {
      const plugin = object(entry);
      if (plugin.id !== "llm-pi-ai") continue;
      for (const [id, value] of Object.entries(object(object(plugin.config).providers))) {
        const raw = object(value);
        const previous = providers.get(id);
        const style = str(raw.apiStyle ?? raw.api ?? raw.apiType) || previous?.apiStyle || "openai-completions";
        if (style !== "openai-completions" && style !== "openai-responses") continue;
        const credential = raw.apiKey;
        const credentialObject = object(credential);
        const explicitRef = str(raw.apiKeyEnv ?? raw.apiKeyRef ?? credentialObject.ref ?? credentialObject.env);
        const inputKey = str(credential);
        const inferredRef = inputKey && (inputKey in refs || /^[A-Z][A-Z0-9_]+$/.test(inputKey) || /^(?:\$|env:|ref:)/.test(inputKey));
        const keyRef = refName(explicitRef || (inferredRef ? inputKey : "") || previous?.keyRef || "");
        const rawHeaders = Object.fromEntries(Object.entries(object(raw.headers)).flatMap(([key, header]) => {
          const ref = str(object(header).ref ?? object(header).env);
          const value = str(header) || (ref ? "ref:" + ref : "");
          return value ? [[key.toLowerCase(), value]] : [];
        }));
        const modelMap = new Map((previous?.models ?? []).map((model) => [model.id, model]));
        for (const model of models(raw.models)) modelMap.set(model.id, { ...modelMap.get(model.id), ...model });
        providers.set(id, {
          displayName: str(raw.displayName ?? raw.name) || previous?.displayName || id,
          apiStyle: style,
          baseUrl: str(raw.baseUrl ?? raw.baseURL) || previous?.baseUrl || "",
          apiKeyEnv: keyRef,
          keyRef,
          literalKey: inputKey && !inferredRef ? inputKey : explicitRef || inferredRef ? undefined : previous?.literalKey,
          headers: { ...previous?.headers, ...rawHeaders },
          models: [...modelMap.values()]
        });
      }
    }
  }

  function resolveRef(ref: string): string {
    if (!ref) return "";
    return (Object.hasOwn(refs, ref) ? refs[ref] : process.env[ref])?.trim() ?? "";
  }
  const apiKey = (provider: Provider) => resolveRef(provider.keyRef) || provider.literalKey || "";
  function headers(provider: Provider): Record<string, string> {
    return Object.fromEntries(Object.entries(provider.headers).flatMap(([key, input]) => {
      const direct = refName(input);
      const value = direct !== input || Object.hasOwn(refs, input)
        ? resolveRef(direct)
        : input.replace(/\$\{(?:env:|ref:)?([^}]+)\}/g, (_, ref: string) => resolveRef(ref));
      return value ? [[key, value]] : [];
    }));
  }
  const secrets = new Set(Object.values(refs).map((value) => value.trim()));
  for (const provider of providers.values()) {
    secrets.add(apiKey(provider));
    for (const value of Object.values(headers(provider))) {
      secrets.add(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value)?.[1];
      if (bearer) secrets.add(bearer);
    }
  }
  secrets.delete("");
  return { providers, apiKey, headers, secrets };
}

export async function getDshRedactions(dshHome = getDshHome()): Promise<string[]> {
  return [...(await load(dshHome)).secrets];
}

export async function discoverDshProviders(dshHome = getDshHome()): Promise<DshProviderPreset[]> {
  const { providers, apiKey, secrets } = await load(dshHome);
  const sorted = [...secrets].sort((a, b) => b.length - a.length);
  const safe = (value: string) => {
    for (const secret of sorted) value = value.replaceAll(secret, "[redacted]");
    return value;
  };
  return [...providers].map(([providerId, provider]) => ({
    providerId: safe(providerId), displayName: safe(provider.displayName), apiStyle: provider.apiStyle,
    baseUrl: safe(provider.baseUrl), apiKeyEnv: safe(provider.apiKeyEnv),
    hasCredential: Boolean(apiKey(provider)), hasCustomHeaders: Object.keys(provider.headers).length > 0,
    models: provider.models.map((model) => ({ ...model, id: safe(model.id), name: safe(model.name) }))
  }));
}

export async function resolveDshEndpoint(
  providerId: string, modelId?: string, dshHome = getDshHome()
): Promise<DshEndpoint | null> {
  const loaded = await load(dshHome);
  const provider = loaded.providers.get(providerId);
  if (!provider) return null;
  const apiKey = loaded.apiKey(provider);
  const model = modelId?.trim() || provider.models[0]?.id;
  if (!apiKey || !provider.baseUrl || !model) return null;
  return { baseUrl: provider.baseUrl, model, apiKey, headers: loaded.headers(provider), apiStyle: provider.apiStyle };
}

export async function getDefaultDshConfig(dshHome = getDshHome()): Promise<DualModelConfig> {
  const { providers, apiKey } = await load(dshHome);
  const apiling = providers.get("apiling");
  let selection: ModelEndpointConfig = { source: "manual", baseUrl: "", apiKey: "", model: "" };
  if (apiling?.baseUrl && apiKey(apiling)) {
    selection = { source: "dsh", dshProviderId: "apiling", baseUrl: apiling.baseUrl, apiKey: "", model: "deepseek-v4.1-flash" };
  } else {
    for (const [id, provider] of providers) {
      if (provider.apiStyle !== "openai-completions" || !provider.baseUrl || !apiKey(provider)) continue;
      selection = {
        source: "dsh", dshProviderId: id, baseUrl: provider.baseUrl, apiKey: "",
        model: provider.models[0]?.id ?? (id === "openrouter" ? "openrouter/auto" : "")
      };
      break;
    }
  }
  return {
    actor: { ...selection, reasoningEffort: "medium" },
    narrator: { ...selection, enabled: true, language: "zh", reasoningEffort: "off" }
  };
}
