import { randomUUID } from "node:crypto";
import { estimateTokens } from "@thought-tour/code-graph";
import type { LlmCallTelemetry, ModelApiStyle, ModelEndpointConfig } from "@thought-tour/shared";

type Data = Record<string, unknown>;

export type NarratorMessageContent = string | ReadonlyArray<Data>;

export interface NarratorMessage {
  role: "system" | "user" | "assistant";
  content: NarratorMessageContent;
}

export type NarratorCustomTransport = (
  messages: ReadonlyArray<NarratorMessage>,
  signal?: AbortSignal,
  onDelta?: (textDelta: string) => void
) => Promise<NarratorRequestMeta>;

export interface NarratorLlmConfig extends ModelEndpointConfig {
  enabled: boolean;
  language: "zh" | "en";
  apiStyle?: ModelApiStyle;
  onTelemetry?: (entry: LlmCallTelemetry) => void;
  customTransport?: NarratorCustomTransport;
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
  if (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined) {
    const cachedTokens = intOrZero(usage.cache_read_input_tokens);
    const cacheCreationTokens = intOrZero(usage.cache_creation_input_tokens);
    return {
      promptTokens: intOrZero(usage.input_tokens) + cachedTokens + cacheCreationTokens,
      cachedTokens,
      completionTokens: intOrZero(usage.output_tokens),
      reasoningTokens: intOrZero(completionDetails.reasoning_tokens ?? usage.reasoning_tokens)
    };
  }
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

function endpointUrl(baseUrl: string, apiStyle: ModelApiStyle = "openai-completions"): URL {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid narrator endpoint");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (apiStyle === "anthropic-messages") {
    url.pathname = path.endsWith("/messages")
      ? path
      : path.endsWith("/v1")
        ? path + "/messages"
        : path + "/v1/messages";
    return url;
  }
  const suffix = apiStyle === "openai-responses" ? "/responses" : "/chat/completions";
  url.pathname = path.endsWith(suffix) ? path : (path || "/v1") + suffix;
  return url;
}

const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 12288,
  max: 16384
};

function buildNarratorHeaders(config: NarratorLlmConfig, anthropic: boolean): Headers {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (anthropic) {
    headers.set("anthropic-version", "2023-06-01");
    for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
    if (config.apiKey.trim() && !headers.has("x-api-key") && !headers.has("authorization")) {
      headers.set("x-api-key", config.apiKey.trim());
    }
    return headers;
  }
  if (config.apiKey.trim()) headers.set("Authorization", `Bearer ${config.apiKey.trim()}`);
  for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  return headers;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        const item = object(part);
        return typeof item.text === "string" ? item.text : contentText(item.content);
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const BASE64_IMAGE_DATA_URL_RE = /data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+/gi;

function estimateBodyTokens(serializedBody: string): number {
  const compacted = serializedBody.replace(BASE64_IMAGE_DATA_URL_RE, `[image:${"x".repeat(1490)}]`);
  return estimateTokens(compacted);
}

function parseImageDataUrl(url: unknown): { mediaType: string; base64: string } | null {
  if (typeof url !== "string") return null;
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim());
  if (!match) return null;
  return { mediaType: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, "") };
}

function isImageContentPart(part: unknown): boolean {
  const item = object(part);
  return item.type === "image_url" || item.type === "input_image" || item.type === "image";
}

function messagesContainImages(messages: ReadonlyArray<Data>): boolean {
  return messages.some((msg) => Array.isArray(msg.content) && msg.content.some(isImageContentPart));
}

function stripImagesFromMessages(messages: ReadonlyArray<Data>): Data[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const nextParts: Data[] = [];
    let omitted = false;
    for (const part of msg.content) {
      if (isImageContentPart(part)) {
        omitted = true;
      } else {
        nextParts.push(object(part));
      }
    }
    if (omitted) {
      nextParts.push({
        type: "text",
        text: "[Attached image omitted because the model endpoint rejected multimodal input]"
      });
    }
    return { ...msg, content: nextParts };
  });
}

function normalizeOpenAiResponsesMessages(messages: ReadonlyArray<Data>): Data[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const nextContent = msg.content.map((rawPart) => {
      const part = object(rawPart);
      if (part.type === "text") {
        return { type: "input_text", text: typeof part.text === "string" ? part.text : "" };
      }
      if (part.type === "image_url") {
        const urlObj = object(part.image_url);
        const url = typeof part.image_url === "string" ? part.image_url : typeof urlObj.url === "string" ? urlObj.url : "";
        return { type: "input_image", image_url: url };
      }
      return part;
    });
    return { ...msg, content: nextContent };
  });
}

function parseToolInputObject(raw: unknown): Data {
  if (typeof raw === "string") {
    try {
      return object(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return object(raw);
}

function buildAnthropicNarratorBody(
  messages: ReadonlyArray<Data>,
  tools: ReadonlyArray<NarratorToolSpec>,
  model: string,
  effort: NarratorLlmConfig["reasoningEffort"],
  stream: boolean,
  disableThinking: boolean
): Data {
  const systemParts: string[] = [];
  const merged: Array<{ role: "user" | "assistant"; content: Data[] }> = [];

  const appendMessage = (role: "user" | "assistant", blocks: Data[]) => {
    if (!blocks.length) return;
    const prev = merged.at(-1);
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      merged.push({ role, content: [...blocks] });
    }
  };

  const immediateAssistantToolIds = (): Set<string> => {
    const last = merged.at(-1);
    let assistantMsg: { role: "user" | "assistant"; content: Data[] } | undefined;
    if (last?.role === "assistant") {
      assistantMsg = last;
    } else if (
      last?.role === "user" &&
      last.content.length > 0 &&
      last.content.every((b) => b.type === "tool_result") &&
      merged.at(-2)?.role === "assistant"
    ) {
      assistantMsg = merged.at(-2);
    }
    if (!assistantMsg) return new Set();
    return new Set(
      assistantMsg.content
        .filter((b) => b.type === "tool_use" && typeof b.id === "string" && b.id)
        .map((b) => b.id as string)
    );
  };

  for (const item of messages) {
    const role = item.role;
    if (role === "system") {
      const text = contentText(item.content).trim();
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "user") {
      if (Array.isArray(item.content)) {
        const blocks: Data[] = [];
        for (const rawPart of item.content) {
          const part = object(rawPart);
          if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string" && part.text) {
            blocks.push({ type: "text", text: part.text });
          } else if (part.type === "image_url" || part.type === "input_image") {
            const urlObj = object(part.image_url);
            const url = typeof part.image_url === "string" ? part.image_url : urlObj.url;
            const parsed = parseImageDataUrl(url);
            if (parsed) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: parsed.mediaType, data: parsed.base64 }
              });
            }
          } else if (part.type === "image" && part.source && typeof part.source === "object") {
            blocks.push(part);
          }
        }
        if (blocks.length) appendMessage("user", blocks);
      } else {
        const text = contentText(item.content);
        if (text) appendMessage("user", [{ type: "text", text }]);
      }
      continue;
    }
    if (role === "assistant") {
      const blocks: Data[] = [];
      if (Array.isArray(item._anthropicThinkingBlocks)) {
        for (const tb of item._anthropicThinkingBlocks) {
          const obj = object(tb);
          if (obj.type === "thinking" || obj.type === "redacted_thinking") {
            blocks.push({ ...obj });
          }
        }
      }
      const text = contentText(item.content);
      if (text) blocks.push({ type: "text", text });
      if (Array.isArray(item.tool_calls)) {
        for (const tcRaw of item.tool_calls) {
          const tc = object(tcRaw);
          const fn = object(tc.function);
          const name = typeof fn.name === "string" ? fn.name : "";
          const id = typeof tc.id === "string" && tc.id ? tc.id : randomUUID();
          if (!name) continue;
          blocks.push({
            type: "tool_use",
            id,
            name,
            input: parseToolInputObject(fn.arguments)
          });
        }
      }
      appendMessage("assistant", blocks);
      continue;
    }
    if (role === "tool") {
      const toolUseId = typeof item.tool_call_id === "string" ? item.tool_call_id : "";
      const text = contentText(item.content);
      if (toolUseId && immediateAssistantToolIds().has(toolUseId)) {
        appendMessage("user", [{ type: "tool_result", tool_use_id: toolUseId, content: text }]);
      } else {
        appendMessage("user", [{ type: "text", text: `[Tool result] ${text}` }]);
      }
    }
  }

  for (let i = 0; i < merged.length; i++) {
    const msg = merged[i];
    if (msg.role !== "assistant") continue;
    const toolUses = msg.content.filter((b) => b.type === "tool_use" && typeof b.id === "string");
    if (!toolUses.length) continue;
    const next = merged[i + 1];
    const existingResultIds = new Set(
      next?.role === "user"
        ? next.content
            .filter((b) => b.type === "tool_result" && typeof b.tool_use_id === "string")
            .map((b) => b.tool_use_id as string)
        : []
    );
    const missing = toolUses
      .map((b) => b.id as string)
      .filter((id) => !existingResultIds.has(id))
      .map((id) => ({ type: "tool_result", tool_use_id: id, content: "(no output)" }));
    if (missing.length) {
      if (next?.role === "user") {
        next.content = [...missing, ...next.content];
      } else {
        merged.splice(i + 1, 0, { role: "user", content: missing });
      }
    }
  }

  if (merged[0]?.role !== "user") {
    merged.unshift({ role: "user", content: [{ type: "text", text: "Continue." }] });
  }

  const budgetTokens =
    !disableThinking && effort && effort !== "off"
      ? ANTHROPIC_THINKING_BUDGETS[effort] ?? 4096
      : undefined;

  return {
    model,
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    messages: merged,
    ...(tools.length
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.parameters
          }))
        }
      : {}),
    max_tokens: budgetTokens ? budgetTokens + 4096 : 8192,
    ...(budgetTokens ? { thinking: { type: "enabled", budget_tokens: budgetTokens } } : {}),
    ...(stream ? { stream: true } : {})
  };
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
  apiStyle: ModelApiStyle,
  onDelta?: (text: string) => void
): Promise<{
  text: string;
  toolCalls: NarratorToolCall[];
  responseItems?: Data[];
  thinkingBlocks?: Data[];
  usage: NarratorUsageCounts;
  firstDeltaAt?: number;
}> {
  const responses = apiStyle === "openai-responses";
  const anthropic = apiStyle === "anthropic-messages";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let firstDeltaAt: number | undefined;
  let usageRaw: unknown;
  const anthropicUsage: Data = {};
  let completedResponse: Data | undefined;

  const completionsToolCalls = new Map<number, { id: string; name: string; argumentsText: string }>();
  const responseItems = new Map<number, Data>();
  const responseItemIds = new Map<string, number>();
  const anthropicBlocks = new Map<number, Data>();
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
        const type =
          (typeof event.type === "string" ? event.type : undefined) ??
          lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
        if (event.error || type === "error" || type === "response.failed") {
          throw new Error("Narrator endpoint reported a streaming error");
        }
        if (event.usage && !anthropic) usageRaw = event.usage;

        if (anthropic) {
          if (type === "message_start") {
            Object.assign(anthropicUsage, object(object(event.message).usage));
          } else if (type === "message_delta") {
            Object.assign(anthropicUsage, object(event.usage));
          } else if (type === "message_stop") {
            finished = true;
            break;
          } else if (type === "content_block_start") {
            const index = typeof event.index === "number" ? event.index : anthropicBlocks.size;
            const block = object(event.content_block);
            const blockType = typeof block.type === "string" ? block.type : "";
            if (blockType === "tool_use") {
              anthropicBlocks.set(index, {
                type: "tool_use",
                id: typeof block.id === "string" ? block.id : "",
                name: typeof block.name === "string" ? block.name : "",
                argumentsText: ""
              });
            } else if (blockType === "thinking") {
              anthropicBlocks.set(index, {
                type: "thinking",
                thinking: typeof block.thinking === "string" ? block.thinking : "",
                signature: typeof block.signature === "string" ? block.signature : ""
              });
            } else if (blockType === "redacted_thinking") {
              anthropicBlocks.set(index, { type: "redacted_thinking", data: block.data });
            } else if (blockType === "text") {
              const initial = typeof block.text === "string" ? block.text : "";
              if (initial) stripper.push(initial);
              anthropicBlocks.set(index, { type: "text", text: initial });
            }
          } else if (type === "content_block_delta") {
            const index = typeof event.index === "number" ? event.index : 0;
            const delta = object(event.delta);
            const deltaType = typeof delta.type === "string" ? delta.type : "";
            const block = anthropicBlocks.get(index) ?? {};
            if (deltaType === "text_delta" && typeof delta.text === "string") {
              block.type = "text";
              block.text = String(block.text ?? "") + delta.text;
              stripper.push(delta.text);
            } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
              block.type = "thinking";
              block.thinking = String(block.thinking ?? "") + delta.thinking;
            } else if (deltaType === "signature_delta" && typeof delta.signature === "string") {
              block.type = block.type ?? "thinking";
              block.signature = String(block.signature ?? "") + delta.signature;
            } else if (deltaType === "input_json_delta" && typeof delta.partial_json === "string") {
              block.type = "tool_use";
              block.argumentsText = String(block.argumentsText ?? "") + delta.partial_json;
            }
            anthropicBlocks.set(index, block);
          }
        } else if (responses) {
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

    if (anthropic) {
      const sortedBlocks = [...anthropicBlocks.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);
      const thinkingBlocks = sortedBlocks.filter(
        (b) => b.type === "thinking" || b.type === "redacted_thinking"
      );
      const calls: NarratorToolCall[] = sortedBlocks
        .filter((b) => b.type === "tool_use" && typeof b.name === "string" && b.name.trim().length > 0)
        .map((b) => ({
          id: typeof b.id === "string" && b.id ? b.id : randomUUID(),
          name: String(b.name),
          argumentsText: typeof b.argumentsText === "string" && b.argumentsText ? b.argumentsText : "{}"
        }));
      return {
        text: stripper.text,
        toolCalls: calls,
        ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
        usage: extractUsage(anthropicUsage),
        firstDeltaAt
      };
    }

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
  messages: ReadonlyArray<NarratorMessage>,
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
  if (!config.enabled) {
    return { text: undefined, usage: emptyUsage, latencyMs: 0 };
  }
  if (config.customTransport) {
    return config.customTransport(messages, signal, onDelta);
  }
  if (!config.baseUrl.trim() || !config.model.trim()) {
    return { text: undefined, usage: emptyUsage, latencyMs: 0 };
  }

  const apiStyle: ModelApiStyle = config.apiStyle ?? "openai-completions";
  const responses = apiStyle === "openai-responses";
  const anthropic = apiStyle === "anthropic-messages";
  const headers = buildNarratorHeaders(config, anthropic);
  const effort = config.reasoningEffort && config.reasoningEffort !== "off"
    ? config.reasoningEffort
    : undefined;
  let activeMessages: ReadonlyArray<Data> = messages.map((m) => ({ role: m.role, content: m.content }));
  let disableThinking = false;
  let imagesStripped = false;
  const makeBody = () =>
    JSON.stringify(
      anthropic
        ? buildAnthropicNarratorBody(activeMessages, [], config.model, effort, Boolean(onDelta), disableThinking)
        : {
            model: config.model,
            stream: onDelta ? true : undefined,
            ...(responses
              ? { input: normalizeOpenAiResponsesMessages(activeMessages), reasoning: effort ? { effort } : undefined }
              : { messages: activeMessages, reasoning_effort: effort })
          }
    );

  const url = endpointUrl(config.baseUrl, apiStyle);
  let body = makeBody();
  const send = (payload: string) => {
    const timeout = AbortSignal.timeout(25_000);
    return fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: payload
    });
  };
  let resp = await send(body);
  for (let retry = 0; retry < 2 && resp.status === 400; retry++) {
    if (anthropic && effort && !disableThinking) {
      await resp.body?.cancel();
      disableThinking = true;
      body = makeBody();
      resp = await send(body);
      continue;
    }
    if (!imagesStripped && messagesContainImages(activeMessages)) {
      await resp.body?.cancel();
      imagesStripped = true;
      activeMessages = stripImagesFromMessages(activeMessages);
      body = makeBody();
      resp = await send(body);
      continue;
    }
    break;
  }

  if (!resp.ok) {
    await resp.body?.cancel();
    return { text: undefined, usage: emptyUsage, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  }

  if (resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const streamed = await streamNarratorTurn(resp.body, apiStyle, onDelta);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ttftMs = streamed.firstDeltaAt !== undefined ? Math.max(0, Math.round(streamed.firstDeltaAt - startedAt)) : undefined;
    const usage: NarratorUsageCounts = {
      promptTokens: streamed.usage.promptTokens || estimateBodyTokens(body),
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
  const anthropicBlocksArr = Array.isArray(data.content) ? data.content.map(object) : [];
  const rawContent = anthropic
    ? anthropicBlocksArr
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("\n")
    : responses
      ? outputArr
          .flatMap((item) => (Array.isArray(item.content) ? item.content.map(object) : []))
          .filter((part) => part.type === "output_text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("\n")
      : object(choicesArr[0]?.message).content;
  const text = typeof rawContent === "string" ? (anthropic ? rawContent || undefined : rawContent) : undefined;
  const parsedUsage = extractUsage(data.usage);
  const usage: NarratorUsageCounts = {
    promptTokens: parsedUsage.promptTokens || estimateBodyTokens(body),
    cachedTokens: parsedUsage.cachedTokens,
    completionTokens: parsedUsage.completionTokens || estimateTokens(text ?? ""),
    reasoningTokens: parsedUsage.reasoningTokens
  };
  return { text, usage, latencyMs };
}

export async function requestNarratorText(
  config: NarratorLlmConfig,
  messages: ReadonlyArray<NarratorMessage>,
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
  const apiStyle: ModelApiStyle = config.apiStyle ?? "openai-completions";
  const responses = apiStyle === "openai-responses";
  const anthropic = apiStyle === "anthropic-messages";
  const headers = buildNarratorHeaders(config, anthropic);
  const effort = config.reasoningEffort && config.reasoningEffort !== "off"
    ? config.reasoningEffort
    : undefined;

  const toolPayload = tools.length
    ? responses
      ? tools.map((tool) => ({ type: "function", ...tool }))
      : tools.map((tool) => ({ type: "function", function: tool }))
    : undefined;

  let activeConversation: ReadonlyArray<Data> = conversation;
  let disableThinking = false;
  let imagesStripped = false;
  const makeBody = () =>
    JSON.stringify(
      anthropic
        ? buildAnthropicNarratorBody(activeConversation, tools, config.model, effort, Boolean(onDelta), disableThinking)
        : {
            model: config.model,
            stream: onDelta ? true : undefined,
            ...(toolPayload ? { tools: toolPayload } : {}),
            ...(responses
              ? { input: normalizeOpenAiResponsesMessages(activeConversation), reasoning: effort ? { effort } : undefined }
              : { messages: activeConversation, reasoning_effort: effort })
          }
    );

  const url = endpointUrl(config.baseUrl, apiStyle);
  let body = makeBody();
  const send = (payload: string) => {
    const timeout = AbortSignal.timeout(25_000);
    return fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: payload
    });
  };
  let resp = await send(body);
  for (let retry = 0; retry < 2 && resp.status === 400; retry++) {
    if (anthropic && effort && !disableThinking) {
      await resp.body?.cancel();
      disableThinking = true;
      body = makeBody();
      resp = await send(body);
      continue;
    }
    if (!imagesStripped && messagesContainImages(activeConversation)) {
      await resp.body?.cancel();
      imagesStripped = true;
      activeConversation = stripImagesFromMessages(activeConversation);
      body = makeBody();
      resp = await send(body);
      continue;
    }
    break;
  }

  if (!resp.ok) {
    await resp.body?.cancel();
    return undefined;
  }

  if (resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const streamed = await streamNarratorTurn(resp.body, apiStyle, onDelta);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const ttftMs = streamed.firstDeltaAt !== undefined ? Math.max(0, Math.round(streamed.firstDeltaAt - startedAt)) : undefined;
    const usage: NarratorUsageCounts = {
      promptTokens: streamed.usage.promptTokens || estimateBodyTokens(body),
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
    if (anthropic && streamed.thinkingBlocks?.length) {
      assistantMessage._anthropicThinkingBlocks = streamed.thinkingBlocks;
    }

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

  if (anthropic) {
    const blocks = Array.isArray(data.content) ? data.content.map(object) : [];
    const thinkingBlocks = blocks.filter(
      (block) => block.type === "thinking" || block.type === "redacted_thinking"
    );
    const text = stripThinkBlocks(
      blocks
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .join("\n")
    );
    const calls: NarratorToolCall[] = blocks
      .filter((block) => block.type === "tool_use" && typeof block.name === "string")
      .map((block) => ({
        id: typeof block.id === "string" && block.id ? block.id : randomUUID(),
        name: String(block.name),
        argumentsText: JSON.stringify(object(block.input))
      }));
    const usage: NarratorUsageCounts = {
      promptTokens: parsedUsage.promptTokens || estimateBodyTokens(body),
      cachedTokens: parsedUsage.cachedTokens,
      completionTokens: parsedUsage.completionTokens || estimateTokens(text + JSON.stringify(calls)),
      reasoningTokens: parsedUsage.reasoningTokens
    };
    const assistantMessage: Data = calls.length
      ? {
          role: "assistant",
          content: text || null,
          tool_calls: calls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.argumentsText }
          }))
        }
      : { role: "assistant", content: text };
    if (thinkingBlocks.length) assistantMessage._anthropicThinkingBlocks = thinkingBlocks;
    return {
      text: text || undefined,
      assistantMessage,
      toolCalls: calls,
      usage,
      latencyMs
    };
  }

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
      promptTokens: parsedUsage.promptTokens || estimateBodyTokens(body),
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
    promptTokens: parsedUsage.promptTokens || estimateBodyTokens(body),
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
