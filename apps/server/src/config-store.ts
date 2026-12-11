import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AcpAgentPreset,
  AcpPermissionMode,
  DshProviderPreset,
  DualModelConfig,
  ModelApiStyle,
  ModelEndpointConfig,
  ModelEndpointConfigSummary,
  ReasoningEffort
} from "@thought-tour/shared";
import { getAcpAgentSpec } from "@thought-tour/trace-ingest";

export type Data = Record<string, unknown>;

const EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);
const API_STYLES = new Set<ModelApiStyle>(["openai-completions", "openai-responses", "anthropic-messages"]);
const PERMISSION_MODES = new Set<AcpPermissionMode>(["read-only", "approve-reads", "yolo"]);

export class InputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

export function dataObject(value: unknown): Data {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("An object is required");
  }
  return value as Data;
}

export function validEndpointUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function sameManualEndpoint(
  saved: ModelEndpointConfig,
  baseUrl: string,
  apiStyle: ModelApiStyle | undefined
): boolean {
  if (saved.source !== "manual" ||
    (saved.apiStyle ?? "openai-completions") !== (apiStyle ?? "openai-completions")) return false;
  if (!saved.baseUrl || !baseUrl) return saved.baseUrl === baseUrl;
  const normalize = (value: string) => {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href;
  };
  return validEndpointUrl(saved.baseUrl) && validEndpointUrl(baseUrl)
    && normalize(saved.baseUrl) === normalize(baseUrl);
}

export function usableManualKey(value: string): string {
  return /^(?:[•*]+|\[redacted\])$/i.test(value) ? "" : value;
}

export function textField(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) {
    throw new InputError("Invalid configuration text field");
  }
  return value.trim();
}

export function validHeaders(value: unknown): Record<string, string> | undefined {
  if (value === null) return undefined;
  const items = Object.entries(dataObject(value));
  if (items.length > 32) throw new InputError("Too many custom headers");
  const headers = new Headers();
  try {
    for (const [name, headerVal] of items) {
      headers.set(name, textField(headerVal, 4096));
    }
  } catch {
    throw new InputError("Invalid custom headers");
  }
  return Object.fromEntries(headers);
}

function validArgsList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) {
    throw new InputError("Invalid ACP args");
  }
  return value.map((item) => textField(item, 512)).filter(Boolean);
}

export function updateEndpoint(
  previous: ModelEndpointConfig,
  raw: unknown,
  providers: readonly DshProviderPreset[],
  acpAgents: readonly AcpAgentPreset[] = []
): ModelEndpointConfig {
  if (raw === undefined) return previous;
  const patch = dataObject(raw);
  const source = patch.source ?? previous.source;
  if (source !== "manual" && source !== "dsh" && source !== "acp") throw new InputError("Invalid endpoint source");
  const same = source === previous.source;
  const effort = patch.reasoningEffort ?? previous.reasoningEffort;
  if (effort !== undefined && !EFFORTS.has(effort as ReasoningEffort)) {
    throw new InputError("Invalid reasoning effort");
  }
  const reasoningEffort = effort as ReasoningEffort | undefined;

  if (source === "acp") {
    const acpAgentId = patch.acpAgentId !== undefined
      ? textField(patch.acpAgentId, 64)
      : same
        ? previous.acpAgentId
        : undefined;
    const preset = acpAgents.find((candidate) => candidate.id === acpAgentId) ?? getAcpAgentSpec(acpAgentId);
    if (!acpAgentId || (!preset && acpAgentId !== "custom" && (!same || previous.acpAgentId !== acpAgentId))) {
      throw new InputError("Unknown ACP agent");
    }
    const sameAgent = same && acpAgentId === previous.acpAgentId;
    const acpCommand = patch.acpCommand !== undefined
      ? textField(patch.acpCommand, 512)
      : sameAgent
        ? (previous.acpCommand ?? preset?.command ?? "")
        : (preset?.command ?? "");
    if (acpAgentId === "custom" && !acpCommand) {
      throw new InputError("ACP command is required for custom ACP agent");
    }
    const acpArgs = patch.acpArgs !== undefined
      ? validArgsList(patch.acpArgs) ?? []
      : sameAgent
        ? (previous.acpArgs ?? [...(preset?.args ?? [])])
        : [...(preset?.args ?? [])];
    const rawPerm = patch.acpPermissionMode !== undefined
      ? patch.acpPermissionMode
      : same
        ? (previous.acpPermissionMode ?? "read-only")
        : "read-only";
    if (typeof rawPerm !== "string" || !PERMISSION_MODES.has(rawPerm as AcpPermissionMode)) {
      throw new InputError("Invalid ACP permission mode");
    }
    const model = patch.model !== undefined
      ? textField(patch.model, 256)
      : sameAgent
        ? previous.model
        : "";
    return {
      source,
      acpAgentId,
      acpCommand,
      acpArgs,
      acpPermissionMode: rawPerm as AcpPermissionMode,
      apiKey: "",
      baseUrl: "",
      model,
      reasoningEffort
    };
  }

  if (source === "dsh") {
    const id = patch.dshProviderId !== undefined
      ? textField(patch.dshProviderId, 256)
      : same
        ? previous.dshProviderId
        : undefined;
    const provider = providers.find((candidate) => candidate.providerId === id);
    if (!id || (!provider && (!same || previous.dshProviderId !== id))) {
      throw new InputError("Unknown DSH provider");
    }
    const model =
      patch.model !== undefined
        ? textField(patch.model, 256)
        : same && id === previous.dshProviderId
          ? previous.model
          : provider?.models[0]?.id || (id === "openrouter" ? "openrouter/auto" : "");
    return { source, dshProviderId: id, apiKey: "", baseUrl: provider?.baseUrl ?? "", model, reasoningEffort };
  }

  const baseUrl = patch.baseUrl !== undefined ? textField(patch.baseUrl, 2048) : same ? previous.baseUrl : "";
  if (baseUrl && !validEndpointUrl(baseUrl)) throw new InputError("Invalid endpoint URL");
  let apiStyle = same ? previous.apiStyle : undefined;
  if (patch.apiStyle === null) {
    apiStyle = undefined;
  } else if (patch.apiStyle !== undefined) {
    if (typeof patch.apiStyle !== "string" || !API_STYLES.has(patch.apiStyle as ModelApiStyle)) {
      throw new InputError("Invalid API style");
    }
    apiStyle = patch.apiStyle as ModelApiStyle;
  }
  const providedKey = patch.apiKey !== undefined ? usableManualKey(textField(patch.apiKey, 4096)) : "";
  const reuseCredentials = !providedKey && sameManualEndpoint(previous, baseUrl, apiStyle);
  return {
    source,
    ...(apiStyle ? { apiStyle } : {}),
    baseUrl,
    apiKey: providedKey || (reuseCredentials ? previous.apiKey : ""),
    model: patch.model !== undefined ? textField(patch.model, 256) : same ? previous.model : "",
    headers: patch.headers !== undefined ? validHeaders(patch.headers) : reuseCredentials ? previous.headers : undefined,
    reasoningEffort
  };
}

function updateStepEffort(previous: ReasoningEffort | undefined, patch: Data): ReasoningEffort | undefined {
  const value = patch.stepReasoningEffort;
  if (value === undefined) return previous;
  if (value === "" || value === null) return undefined;
  if (typeof value !== "string" || !EFFORTS.has(value as ReasoningEffort)) {
    throw new InputError("Invalid step reasoning effort");
  }
  return value as ReasoningEffort;
}

function updateStepModel(previous: string | undefined, patch: Data): string | undefined {
  const value = patch.stepModel;
  if (value === undefined) return previous;
  if (value === "" || value === null) return undefined;
  if (typeof value !== "string") throw new InputError("Invalid step model");
  const trimmed = value.trim().slice(0, 256);
  return trimmed || undefined;
}

function updateAutoEffortByStep(previous: boolean | undefined, patch: Data): boolean | undefined {
  const value = patch.autoEffortByStep;
  if (value === undefined) return previous;
  if (typeof value !== "boolean") throw new InputError("Invalid autoEffortByStep setting");
  return value;
}

export function updateConfig(
  previous: DualModelConfig,
  raw: unknown,
  providers: readonly DshProviderPreset[],
  acpAgents: readonly AcpAgentPreset[] = []
): DualModelConfig {
  const patch = dataObject(raw);
  const narratorPatch = patch.narrator === undefined ? {} : dataObject(patch.narrator);
  const enabled = narratorPatch.enabled ?? previous.narrator.enabled;
  const language = narratorPatch.language ?? previous.narrator.language;
  if (typeof enabled !== "boolean" || (language !== "zh" && language !== "en")) {
    throw new InputError("Invalid narrator settings");
  }
  const stepReasoningEffort = updateStepEffort(previous.narrator.stepReasoningEffort, narratorPatch);
  const stepModel = updateStepModel(previous.narrator.stepModel, narratorPatch);
  const autoEffortByStep = updateAutoEffortByStep(previous.narrator.autoEffortByStep, narratorPatch);
  return {
    actor: updateEndpoint(previous.actor, patch.actor, providers, acpAgents),
    narrator: {
      ...updateEndpoint(previous.narrator, narratorPatch, providers, acpAgents),
      enabled,
      language,
      ...(stepReasoningEffort ? { stepReasoningEffort } : {}),
      ...(stepModel ? { stepModel } : {}),
      ...(autoEffortByStep !== undefined ? { autoEffortByStep } : {})
    }
  };
}

export function summarizeEndpoint(
  config: ModelEndpointConfig,
  providers: readonly DshProviderPreset[],
  acpAgents: readonly AcpAgentPreset[] = []
): ModelEndpointConfigSummary {
  if (config.source === "acp") {
    const acp = acpAgents.find((candidate) => candidate.id === config.acpAgentId) ?? getAcpAgentSpec(config.acpAgentId);
    const acpCommand = config.acpCommand || acp?.command || "";
    const hasCustomCommand = Boolean(acpCommand && acp && acpCommand !== acp.command);
    const hasExecutable = acp
      ? acp.id === "custom"
        ? Boolean(acpCommand)
        : acp.available || hasCustomCommand || acpAgents.length === 0
      : Boolean(acpCommand);
    const effectiveModel = config.model || (acp ? `ACP:${acp.name}` : acpCommand ? `ACP:${acpCommand}` : undefined);
    return {
      source: config.source,
      acpAgentId: config.acpAgentId,
      acpAgentName: acp?.name,
      acpCommand,
      acpArgs: config.acpArgs ?? acp?.args ?? [],
      acpPermissionMode: config.acpPermissionMode ?? "read-only",
      baseUrl: "",
      model: config.model,
      ...(effectiveModel ? { effectiveModel } : {}),
      hasApiKey: hasExecutable,
      maskedApiKey: hasExecutable ? "CLI Ready" : "",
      reasoningEffort: config.reasoningEffort
    };
  }
  const provider = providers.find((record) => record.providerId === config.dshProviderId);
  const hasApiKey = config.source === "dsh" ? Boolean(provider?.hasCredential) : Boolean(config.apiKey);
  const apiStyle = config.source === "dsh" ? provider?.apiStyle : config.apiStyle;
  const effectiveModel =
    config.source === "dsh"
      ? config.model ||
        provider?.models[0]?.id ||
        (config.dshProviderId === "openrouter" ? "openrouter/auto" : "")
      : config.model;
  return {
    source: config.source,
    dshProviderId: config.dshProviderId,
    dshProviderName: provider?.displayName,
    ...(apiStyle ? { apiStyle } : {}),
    baseUrl: config.source === "dsh" ? provider?.baseUrl || config.baseUrl : config.baseUrl,
    model: config.model,
    ...(effectiveModel ? { effectiveModel } : {}),
    hasApiKey,
    maskedApiKey: hasApiKey ? "••••••••" : "",
    reasoningEffort: config.reasoningEffort
  };
}

export async function writeConfig(path: string, config: DualModelConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), ".config-" + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function loadPersistedConfig(
  path: string,
  initial: DualModelConfig,
  providers: readonly DshProviderPreset[],
  acpAgents: readonly AcpAgentPreset[] = []
): Promise<DualModelConfig> {
  let saved: string | undefined;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 128 * 1024) throw new Error("Invalid configuration file");
      saved = await file.readFile("utf8");
      await file.chmod(0o600);
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (saved === undefined) {
    await writeConfig(path, initial);
    return initial;
  }

  try {
    const stored = dataObject(JSON.parse(saved));
    const restore = (key: "actor" | "narrator") => {
      const value = dataObject(stored[key]);
      const existing =
        value.source === "dsh"
          ? { ...initial[key], source: "dsh" as const, dshProviderId: textField(value.dshProviderId, 256), model: "" }
          : value.source === "acp"
            ? { ...initial[key], source: "acp" as const, acpAgentId: textField(value.acpAgentId, 64), model: "" }
            : initial[key];
      return updateEndpoint(existing, value, providers, acpAgents);
    };
    const narrator = dataObject(stored.narrator);
    const stepReasoningEffort = updateStepEffort(initial.narrator.stepReasoningEffort, narrator);
    const stepModel = updateStepModel(initial.narrator.stepModel, narrator);
    const autoEffortByStep = updateAutoEffortByStep(initial.narrator.autoEffortByStep, narrator);
    return {
      actor: restore("actor"),
      narrator: {
        ...restore("narrator"),
        enabled: typeof narrator.enabled === "boolean" ? narrator.enabled : initial.narrator.enabled,
        language: narrator.language === "zh" || narrator.language === "en" ? narrator.language : initial.narrator.language,
        ...(stepReasoningEffort ? { stepReasoningEffort } : {}),
        ...(stepModel ? { stepModel } : {}),
        ...(autoEffortByStep !== undefined ? { autoEffortByStep } : {})
      }
    };
  } catch {
    // Keep malformed persisted configuration available for recovery.
    return initial;
  }
}
