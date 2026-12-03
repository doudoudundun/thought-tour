import { computeBlastRadius } from "@thought-tour/code-graph";
import type { ModelEndpointConfig, NarratorNote } from "@thought-tour/shared";
import { generateHeuristicNarratorNote, type NarratorInput } from "./heuristic.js";

export interface NarratorLlmConfig extends ModelEndpointConfig {
  enabled: boolean;
  language: "zh" | "en";
  apiStyle?: "openai-completions" | "openai-responses";
}

function stripThinkBlocks(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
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

export function parseNarratorJson(
  rawText: string,
  fallback: NarratorNote,
  model?: string
): NarratorNote {
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return fallback;
  }

  const pick = (key: string): string | undefined => {
    const val = obj[key];
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  };
  const label = pick("transitionLabel");
  const labelLength = label ? Array.from(label).length : 0;
  const transitionLabel = labelLength >= 2 && labelLength <= 6 ? label : undefined;
  if (!transitionLabel && !["title", "why", "whatFound", "focusHint", "architectureNote", "discardedHypothesis",
    "socraticQuestion", "socraticHint"].some((key) => pick(key))) return fallback;

  return {
    source: "llm",
    status: "ready",
    model: model || fallback.model,
    title: pick("title") ?? fallback.title,
    transitionLabel: transitionLabel ?? fallback.transitionLabel,
    why: pick("why") ?? fallback.why,
    whatFound: pick("whatFound") ?? fallback.whatFound,
    focusHint: pick("focusHint") ?? fallback.focusHint,
    architectureNote: pick("architectureNote") ?? fallback.architectureNote,
    discardedHypothesis: pick("discardedHypothesis") ?? fallback.discardedHypothesis,
    socraticQuestion: pick("socraticQuestion") ?? fallback.socraticQuestion,
    socraticHint: pick("socraticHint") ?? fallback.socraticHint
  };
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

export async function generateLlmNarratorNote(
  input: NarratorInput,
  config: NarratorLlmConfig,
  signal?: AbortSignal
): Promise<NarratorNote> {
  const fallback = generateHeuristicNarratorNote(input);
  if (!config.enabled || !config.baseUrl.trim() || !config.model.trim()) {
    return fallback;
  }

  const blast =
    input.graph && input.primaryFile
      ? computeBlastRadius(input.graph, input.primaryFile, 2)
      : null;

  const langLabel = config.language === "en" ? "English" : "简体中文";
  const systemPrompt = [
    "你是 ThoughtTour 的「插件解说模型（Narrator Plugin）」，专门像资深架构师导师一样伴随开发者阅读开源/推理模型的思考步骤。",
    "在 v3 工作台中，左侧代码视图展示当前文件与行号，右侧探索图按模型实际走过的步骤逐步展示发现的文件。目录扫描可以没有探索节点。",
    `请用${langLabel}输出严格的 JSON 对象（不要输出额外 Markdown 或解释），字段如下：`,
    "- title: 12~24字，总结这一步在干什么",
    "- transitionLabel: 可选，2~6字，概括模型为何走到当前节点，例如「定位入口」「追踪调用」「核对依赖」",
    "- why: 用1~2句简洁说明为什么采用这一步，以及它要验证的假设",
    "- whatFound: 1~2句说明这一步具体查到了什么关键证据或结论",
    "- focusHint: 指明左侧代码视图或 VS Code 中值得查看的代码行。根据实际发现提示右侧探索图中的线索",
    "- architectureNote: 结合静态依赖与影响面说明当前文件在架构中的位置",
    "- discardedHypothesis: 如果思维链中出现了否定/换路，用1句说明排除了什么；否则省略或留空",
    "- socraticQuestion: 抛给开发者1个轻量的架构预测/反问思考题（借鉴 Repo Learning Kit）",
    "- socraticHint: 该思考题的提示答案"
  ].join("\n");

  const userPayload = {
    task: input.task,
    stepIndex: input.stepIndex + 1,
    phase: input.phase,
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolSummary: input.toolSummary,
    primaryFile: input.primaryFile,
    focusRange: input.focusRange,
    targetFiles: input.targetFiles.slice(0, 6),
    discoveredFiles: input.discoveredFiles?.slice(0, 7),
    transitionLabel: input.transitionLabel,
    priorSteps: (input.priorStepSummaries ?? []).slice(-4),
    rawReasoning: input.rawReasoning.slice(0, 2600),
    assistantText: input.assistantText?.slice(0, 800),
    toolOutputPreview: input.toolOutputPreview?.slice(0, 900),
    graphContext: blast
      ? {
          upstreamDeps: blast.upstream.slice(0, 8),
          directCallers: blast.directDownstream.slice(0, 8),
          downstreamBlastCount: blast.downstream.length
        }
      : null
  };

  try {
    const responses = config.apiStyle === "openai-responses";
    const headers = new Headers({ "Content-Type": "application/json" });
    if (config.apiKey.trim()) headers.set("Authorization", `Bearer ${config.apiKey.trim()}`);
    for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: JSON.stringify(userPayload) }
    ];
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
      return { ...fallback, status: "ready" };
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      output?: Array<{ content?: Array<{ type: string; text?: string }> }>;
    };
    const content = responses
      ? data.output?.flatMap((item) => item.content ?? [])
        .filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("\n")
      : data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content) {
      return fallback;
    }
    return parseNarratorJson(content, fallback, config.model);
  } catch {
    return fallback;
  }
}

export class NarratorEngine {
  narrateInstant(input: NarratorInput): NarratorNote {
    return generateHeuristicNarratorNote(input);
  }

  async narrateWithLlm(
    input: NarratorInput,
    config: NarratorLlmConfig,
    signal?: AbortSignal
  ): Promise<NarratorNote> {
    return generateLlmNarratorNote(input, config, signal);
  }
}
