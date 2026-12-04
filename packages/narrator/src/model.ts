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

export async function requestNarratorText(
  config: NarratorLlmConfig,
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>,
  signal?: AbortSignal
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
      model: config.model,
      ...(responses
        ? { input: messages, reasoning: effort ? { effort } : undefined }
        : { messages, reasoning_effort: effort })
    })
  });

  if (!resp.ok) {
    await resp.body?.cancel();
    return undefined;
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
