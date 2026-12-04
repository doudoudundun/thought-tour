import type { ModelEndpointConfig } from "@thought-tour/shared";

export interface NarratorLlmConfig extends ModelEndpointConfig {
  enabled: boolean;
  language: "zh" | "en";
  apiStyle?: "openai-completions" | "openai-responses";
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

async function streamNarratorText(
  body: ReadableStream<Uint8Array>, responses: boolean, onDelta?: (text: string) => void
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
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
    onDelta?.(ready);
  }
  function strip(delta: string, final = false): void {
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
  }
  try {
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data.trim()) continue;
        if (data.trim() === "[DONE]") { finished = true; break; }
        const event = JSON.parse(data);
        const type = event?.type ?? lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
        if (event?.error || type === "error" || type === "response.failed") throw new Error("Narrator endpoint reported a streaming error");
        if (responses && type === "response.completed") { finished = true; break; }
        const delta = responses
          ? type === "response.output_text.delta" ? event.delta : undefined
          : event?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") strip(delta);
      }
      finished ||= done;
    }
    strip("", true);
    return text;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function requestNarratorText(
  config: NarratorLlmConfig,
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>,
  signal?: AbortSignal,
  onDelta?: (textDelta: string) => void
): Promise<string | undefined> {
  if (!config.enabled || !config.baseUrl.trim() || !config.model.trim()) return;
  const responses = config.apiStyle === "openai-responses";
  const headers = new Headers({ "Content-Type": "application/json" });
  if (config.apiKey.trim()) headers.set("Authorization", `Bearer ${config.apiKey.trim()}`);
  for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  const effort = config.reasoningEffort && config.reasoningEffort !== "off"
    ? config.reasoningEffort : undefined;
  const timeout = AbortSignal.timeout(25_000);
  const resp = await fetch(endpointUrl(config.baseUrl, responses), {
    method: "POST",
    headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify({
      model: config.model, stream: onDelta ? true : undefined,
      ...(responses
        ? { input: messages, reasoning: effort ? { effort } : undefined }
        : { messages, reasoning_effort: effort })
    })
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return undefined;
  }

  if (resp.body && resp.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    return streamNarratorText(resp.body, responses, onDelta);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
    output?: Array<{ content?: Array<{ type: string; text?: string }> }>;
  };
  const content = responses
    ? data.output?.flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("\n")
    : data.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : undefined;
}
