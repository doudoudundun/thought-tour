import { randomUUID } from "node:crypto";
import { estimateTokens } from "@thought-tour/code-graph";
import type { LlmCallTelemetry, ModelEndpointConfig } from "@thought-tour/shared";

type Data = Record<string, unknown>;

export interface NarratorLlmConfig extends ModelEndpointConfig {
  enabled: boolean;
  language: "zh" | "en";
  apiStyle?: "openai-completions" | "openai-responses";
  onTelemetry?: (entry: LlmCallTelemetry) => void;
}

export interface NarratorUsageCounts {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface NarratorRequestMeta {
  text?: string;
  usage: NarratorUsageCounts;
  latencyMs: number;
  ttftMs?: number;
}

export interface NarratorToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface NarratorToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

export interface NarratorToolTurnResult {
  text?: string;
  assistantMessage: Data;
  responseOutputItems?: Data[];
  toolCalls: NarratorToolCall[];
  usage: NarratorUsageCounts;
  latencyMs: number;
  ttftMs?: number;
}

function object(value: unknown): Data {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
}

function intOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function extractUsage(usageRaw: unknown): NarratorUsageCounts {
  const usage = object(usageRaw);
  const promptDetails = object(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const completionDetails = object(usage.completion_tokens_details ?? usage.output_tokens_details);
  return {
    promptTokens: intOrZero(usage.prompt_tokens ?? usage.input_tokens),
    cachedTokens: intOrZero(promptDetails.cached_tokens ?? usage.cached_tokens),
    completionTokens: intOrZero(usage.completion_tokens ?? usage.output_tokens),
    reasoningTokens: intOrZero(completionDetails.reasoning_tokens ?? usage.reasoning_tokens)
  };
}

export function stripThinkBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripThinkBlocks(raw)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();

  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Try substring extraction
  }

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
        return sliced as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function endpointUrl(baseUrl: string, responses: boolean): URL {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid narrator endpoint");
  }
  const suffix = responses ? "/responses" : "/chat/completions";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith(suffix) ? path : (path || "/v1") + suffix;
  return url;
}

function createThinkStripper(onVisible: (ready: string) => void) {
  let pending = "";
  let thinking = false;
  let whitespace = "";
  let text = "";

  function emit(visible: string): void {
    const chunk = text ? whitespace + visible : visible.trimStart();
    const ready = chunk.trimEnd();
    whitespace = chunk.slice(ready.length);
    if (!ready) return;
    text += ready;
    onVisible(ready);
  }

  return {
    push(delta: string, final = false): void {
      pending += delta;
      for (;;) {
        const match = /<\/?think>/i.exec(pending);
        let end = match?.index ?? pending.length;
        if (!match && !final) {
          const prefixAt = pending.lastIndexOf("<");
          if (prefixAt >= 0) {
            const suffix = pending.slice(prefixAt).toLowerCase();
            if ("<think>".startsWith(suffix) || "</think>".startsWith(suffix)) end = prefixAt;
          }
        }
        if (!thinking && end) emit(pending.slice(0, end));
        if (!match) {
          pending = pending.slice(end);
          return;
        }
        thinking = match[0][1] !== "/";
        pending = pending.slice(end + match[0].length);
      }
    },
    get text() {
      return text;
    }
  };
}

async function streamNarratorTurn(
  body: ReadableStream<Uint8Array>,
  responses: boolean,
  onDelta?: (text: string) => void
): Promise<{
  text: string;
  toolCalls: NarratorToolCall[];
  responseItems?: Data[];
  usage: NarratorUsageCounts;
  firstDeltaAt?: number;
}> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let firstDeltaAt: number | undefined;
  let usageRaw: unknown;
  let completedResponse: Data | undefined;

  const completionsToolCalls = new Map<number, { id: string; name: string; argumentsText: string }>();
  const responseItems = new Map<number, Data>();
  const responseItemIds = new Map<string, number>();
  let lastIdx = -1;

  const stripper = createThinkStripper((ready) => {
    if (firstDeltaAt === undefined) firstDeltaAt = performance.now();
    onDelta?.(ready);
  });

  try {
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (!data.trim()) continue;
        if (data.trim() === "[DONE]") {
          finished = true;
          break;
        }
        const event = object(JSON.parse(data));
        const type = (typeof event.type === "string" ? event.type : undefined) ?? lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
        if (event.error || type === "error" || type === "response.failed") {
          throw new Error("Narrator endpoint reported a streaming error");
        }
        if (event.usage) usageRaw = event.usage;

        if (responses) {
          if (type === "response.completed") {
            completedResponse = object(event.response);
            if (completedResponse.usage) usageRaw = completedResponse.usage;
            finished = true;
            break;
          }
          const item = object(event.item);
          const itemId = event.item_id ?? item.id;
          const match = typeof itemId === "string" ? responseItemIds.get(itemId) : undefined;
          const adding = type === "response.output_item.added" || (type === "response.output_item.done" && itemId !== undefined);
          const index = typeof event.output_index === "number" ? event.output_index : match ?? Math.max(0, adding ? lastIdx + 1 : lastIdx);
          if (typeof itemId === "string") responseItemIds.set(itemId, index);
          lastIdx = Math.max(lastIdx, index);

          if (type === "response.output_item.added" || type === "response.output_item.done") {
            const prev = responseItems.get(index);
            const merged = { ...prev, ...item };
            if (prev?.arguments && !item.arguments) merged.arguments = prev.arguments;
            responseItems.set(index, merged);
          } else if (type === "response.function_call_arguments.delta" || type === "response.function_call_arguments.done") {
            const call = responseItems.get(index) ?? { type: "function_call", id: itemId, call_id: event.call_id, name: event.name };
            const delta = typeof event.delta === "string" ? event.delta : "";
            call.arguments = typeof event.arguments === "string" ? event.arguments : String(call.arguments ?? "") + delta;
            responseItems.set(index, call);
          } else if (type === "response.output_text.delta" && typeof event.delta === "string") {
            stripper.push(event.delta);
          }
        } else {
          const choice = Array.isArray(event.choices) ? object(event.choices[0]) : {};
          const delta = object(choice.delta);
          if (typeof delta.content === "string") {
            stripper.push(delta.content);
          }
          for (const rawCall of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
            const tc = object(rawCall);
            const idx = typeof tc.index === "number" ? tc.index : 0;
            const prev = completionsToolCalls.get(idx) ?? { id: "", name: "", argumentsText: "" };
            if (typeof tc.id === "string") prev.id += tc.id;
            const fn = object(tc.function);
            if (typeof fn.name === "string") prev.name += fn.name;
            if (typeof fn.arguments === "string") prev.argumentsText += fn.arguments;
            completionsToolCalls.set(idx, prev);
          }
        }
      }
      finished ||= done;
    }
    stripper.push("", true);

    if (responses) {
      const output = Array.isArray(completedResponse?.output)
        ? completedResponse.output.map(object)
        : [...responseItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
      const calls: NarratorToolCall[] = [];
      for (const item of output) {
        if (item.type === "function_call" && typeof item.name === "string") {
          calls.push({
            id: String(item.call_id ?? item.id ?? randomUUID()),
            name: item.name,
            argumentsText: typeof item.arguments === "string" ? item.arguments : "{}"
          });
        }
      }
      return {
        text: stripper.text,
        toolCalls: calls,
        responseItems: output,
        usage: extractUsage(usageRaw),
        firstDeltaAt
      };
    }

    const calls = [...completionsToolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, call]) => call.name.trim().length > 0)
      .map(([, call]) => ({
        id: call.id || randomUUID(),
        name: call.name,
        argumentsText: call.argumentsText || "{}"
      }));

    return {
      text: stripper.text,
      toolCalls: calls,
      usage: extractUsage(usageRaw),
      firstDeltaAt
    };
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function requestNarratorWithMeta(
  config: NarratorLlmConfig,
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>,
  signal?: AbortSignal,
  onDelta?: (textDelta: string) => void
): Promise<NarratorRequestMeta> {
  const startedAt = performance.now();
  const emptyUsage: NarratorUsageCounts = {
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0
  };
  if (!config.enabled || !config.baseUrl.trim() || !config.model.trim()) {
    return { text: undefined, usage: emptyUsage, latencyMs: 0 };
  }

  const responses = config.apiStyle === "openai-responses";
  const headers = new Headers({ "Content-Type": "application/json" });
  if (config.apiKey.trim()) headers.set("Authorization", `Bearer ${config.apiKey.trim()}`);
  for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  const effort = config.reasoningEffort && config.reasoningEffort !== "off"
    ? config.reasoningEffort
    : undefined;
  const body = JSON.stringify({
    model: config.model,
    stream: onDelta ? true : undefined,
    ...(responses
      ? { input: messages, reasoning: effort ? { effort } : undefined }
      : { messages, reasoning_effort: effort })
  });

  const timeout = AbortSignal.timeout(25_000);
  const resp = await fetch(endpointUrl(config.baseUrl, responses), {
    method: "POST",
    headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return { text: undefined, usage: emptyUsage, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  }

  if (resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const streamed = await streamNarratorTurn(resp.body, responses, onDelta);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ttftMs = streamed.firstDeltaAt !== undefined ? Math.max(0, Math.round(streamed.firstDeltaAt - startedAt)) : undefined;
    const usage: NarratorUsageCounts = {
      promptTokens: streamed.usage.promptTokens || estimateTokens(body),
      cachedTokens: streamed.usage.cachedTokens,
      completionTokens: streamed.usage.completionTokens || estimateTokens(streamed.text),
      reasoningTokens: streamed.usage.reasoningTokens
    };
    return { text: streamed.text, usage, latencyMs, ttftMs };
  }

  const data = object(await resp.json());
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const outputArr = Array.isArray(data.output) ? data.output.map(object) : [];
  const choicesArr = Array.isArray(data.choices) ? data.choices.map(object) : [];
  const rawContent = responses
    ? outputArr
        .flatMap((item) => (Array.isArray(item.content) ? item.content.map(object) : []))
        .filter((part) => part.type === "output_text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n")
    : object(choicesArr[0]?.message).content;
  const text = typeof rawContent === "string" ? rawContent : undefined;
  const parsedUsage = extractUsage(data.usage);
  const usage: NarratorUsageCounts = {
    promptTokens: parsedUsage.promptTokens || estimateTokens(body),
    cachedTokens: parsedUsage.cachedTokens,
    completionTokens: parsedUsage.completionTokens || estimateTokens(text ?? ""),
    reasoningTokens: parsedUsage.reasoningTokens
  };
  return { text, usage, latencyMs };
}

export async function requestNarratorText(
  config: NarratorLlmConfig,
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>,
  signal?: AbortSignal,
  onDelta?: (textDelta: string) => void
): Promise<string | undefined> {
  const result = await requestNarratorWithMeta(config, messages, signal, onDelta);
  return result.text;
}

export async function requestNarratorToolTurn(
  config: NarratorLlmConfig,
  conversation: ReadonlyArray<Data>,
  tools: ReadonlyArray<NarratorToolSpec>,
  signal?: AbortSignal,
  onDelta?: (textDelta: string) => void
): Promise<NarratorToolTurnResult | undefined> {
  if (!config.enabled || !config.baseUrl.trim() || !config.model.trim()) return undefined;
  const startedAt = performance.now();
  const responses = config.apiStyle === "openai-responses";
  const headers = new Headers({ "Content-Type": "application/json" });
  if (config.apiKey.trim()) headers.set("Authorization", `Bearer ${config.apiKey.trim()}`);
  for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  const effort = config.reasoningEffort && config.reasoningEffort !== "off"
    ? config.reasoningEffort
    : undefined;

  const toolPayload = tools.length
    ? responses
      ? tools.map((tool) => ({ type: "function", ...tool }))
      : tools.map((tool) => ({ type: "function", function: tool }))
    : undefined;

  const body = JSON.stringify({
    model: config.model,
    stream: onDelta ? true : undefined,
    ...(toolPayload ? { tools: toolPayload } : {}),
    ...(responses
      ? { input: conversation, reasoning: effort ? { effort } : undefined }
      : { messages: conversation, reasoning_effort: effort })
  });

  const timeout = AbortSignal.timeout(25_000);
  const resp = await fetch(endpointUrl(config.baseUrl, responses), {
    method: "POST",
    headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return undefined;
  }

  if (resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const streamed = await streamNarratorTurn(resp.body, responses, onDelta);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ttftMs = streamed.firstDeltaAt !== undefined ? Math.max(0, Math.round(streamed.firstDeltaAt - startedAt)) : undefined;
    const usage: NarratorUsageCounts = {
      promptTokens: streamed.usage.promptTokens || estimateTokens(body),
      cachedTokens: streamed.usage.cachedTokens,
      completionTokens: streamed.usage.completionTokens || estimateTokens(streamed.text + JSON.stringify(streamed.toolCalls)),
      reasoningTokens: streamed.usage.reasoningTokens
    };
    const assistantMessage: Data = streamed.toolCalls.length
      ? {
          role: "assistant",
          content: streamed.text || null,
          tool_calls: streamed.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.argumentsText }
          }))
        }
      : { role: "assistant", content: streamed.text };

    return {
      text: streamed.text || undefined,
      assistantMessage,
      responseOutputItems: streamed.responseItems,
      toolCalls: streamed.toolCalls,
      usage,
      latencyMs,
      ttftMs
    };
  }

  const data = object(await resp.json());
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const parsedUsage = extractUsage(data.usage);

  if (responses) {
    const output = Array.isArray(data.output) ? data.output.map(object) : [];
    const text = stripThinkBlocks(
      output
        .flatMap((item) => (Array.isArray(item.content) ? item.content.map(object) : []))
        .filter((part) => part.type === "output_text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n")
    );
    const calls: NarratorToolCall[] = output
      .filter((item) => item.type === "function_call" && typeof item.name === "string")
      .map((item) => ({
        id: String(item.call_id ?? item.id ?? randomUUID()),
        name: String(item.name),
        argumentsText: typeof item.arguments === "string" ? item.arguments : "{}"
      }));
    const usage: NarratorUsageCounts = {
      promptTokens: parsedUsage.promptTokens || estimateTokens(body),
      cachedTokens: parsedUsage.cachedTokens,
      completionTokens: parsedUsage.completionTokens || estimateTokens(text + JSON.stringify(calls)),
      reasoningTokens: parsedUsage.reasoningTokens
    };
    return {
      text: text || undefined,
      assistantMessage: { role: "assistant", content: text },
      responseOutputItems: output,
      toolCalls: calls,
      usage,
      latencyMs
    };
  }

  const choicesArr = Array.isArray(data.choices) ? data.choices.map(object) : [];
  const message = object(choicesArr[0]?.message);
  const rawText = typeof message.content === "string" ? stripThinkBlocks(message.content) : undefined;
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls.map(object) : [];
  const calls: NarratorToolCall[] = rawCalls
    .map((tc) => {
      const fn = object(tc.function);
      const name = typeof fn.name === "string" ? fn.name : "";
      if (!name) return null;
      return {
        id: typeof tc.id === "string" && tc.id ? tc.id : randomUUID(),
        name,
        argumentsText: typeof fn.arguments === "string" ? fn.arguments : "{}"
      };
    })
    .filter((entry): entry is NarratorToolCall => Boolean(entry));

  const usage: NarratorUsageCounts = {
    promptTokens: parsedUsage.promptTokens || estimateTokens(body),
    cachedTokens: parsedUsage.cachedTokens,
    completionTokens: parsedUsage.completionTokens || estimateTokens((rawText ?? "") + JSON.stringify(calls)),
    reasoningTokens: parsedUsage.reasoningTokens
  };

  return {
    text: rawText || undefined,
    assistantMessage: {
      role: "assistant",
      content: typeof message.content === "string" ? message.content : null,
      ...(rawCalls.length ? { tool_calls: rawCalls } : {})
    },
    toolCalls: calls,
    usage,
    latencyMs
  };
}
