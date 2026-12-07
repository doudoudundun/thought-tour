import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import type { GroundingReport, NarratorNote, SessionDossier } from "@thought-tour/shared";
import { generateHeuristicNarratorNote, type NarratorInput } from "./heuristic.js";

import { answerNarratorQuestion, type NarratorChatInput, type NarratorChatReply } from "./chat.js";
import { generateHeuristicSessionDossier, synthesizeSessionDossier, type SessionDossierInput } from "./dossier.js";
import { extractJsonObject, requestNarratorWithMeta, type NarratorLlmConfig } from "./model.js";
import { formatRepairFeedback, verifyNarratorNote, type VerifyNoteContext } from "./verifier.js";

export type { NarratorLlmConfig } from "./model.js";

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
  const pickStringList = (key: string): string[] | undefined => {
    const value = obj[key];
    const entries = Array.isArray(value) ? value : typeof value === "string"
      ? value.split(/\r?\n|•|\s+(?=-\s|\d+[.)]\s)/u)
          .map((entry) => entry.trim().replace(/^(?:-\s+|\d+[.)]\s+)/u, ""))
      : [];
    const list = [...new Set(entries
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean))].slice(0, 4);
    return list.length ? list : undefined;
  };
  const parsedPitfalls = pickStringList("pitfalls");
  const label = pick("transitionLabel");
  const labelLength = label ? Array.from(label).length : 0;
  const transitionLabel = labelLength >= 2 && labelLength <= 6 ? label : undefined;
  if (!transitionLabel && !parsedPitfalls?.length && !["title", "why", "whatFound", "focusHint", "architectureNote",
    "discardedHypothesis", "socraticQuestion", "socraticHint", "nextStepUsage"].some((key) => pick(key))) return fallback;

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
    socraticHint: pick("socraticHint") ?? fallback.socraticHint,
    nextStepUsage: pick("nextStepUsage") ?? fallback.nextStepUsage,
    pitfalls: parsedPitfalls ?? fallback.pitfalls
  };
}

export async function generateLlmNarratorNote(
  input: NarratorInput,
  config: NarratorLlmConfig,
  signal?: AbortSignal
): Promise<NarratorNote> {
  const fallback = generateHeuristicNarratorNote(input);
  if (!config.enabled || (!config.customTransport && (!config.baseUrl.trim() || !config.model.trim()))) {
    return fallback;
  }

  const blast =
    input.graph && input.primaryFile
      ? computeBlastRadius(input.graph, input.primaryFile, 2)
      : null;

  const langLabel = config.language === "en" ? "English" : "简体中文";
  const systemPrompt = [
    "你是 ThoughtTour 的「插件解说模型（Narrator Plugin）」，专门像资深架构师导师一样伴随开发者阅读开源/推理模型的思考步骤。",
    "在 v3 工作台中，左侧代码视图展示当前文件与行号，右侧探索图按模型实际走过的步骤逐步展示发现的文件；下方导览卡片按「做了 → 为何 → 得到」的调用后闭环同屏展示每一步的结果。",
    input.skillInstructions?.slice(0, 8_000),
    `请用${langLabel}输出严格的 JSON 对象（不要输出额外 Markdown 或解释），字段如下：`,
    "- title: 12~24字，调用完成视角，概括这一步做了什么以及推进了什么",
    "- transitionLabel: 可选，2~6字，概括模型为何走到当前节点，例如「定位入口」「追踪调用」「核对依赖」",
    "- why: 说明这一步的动因。若是第1步（priorSteps 为空），用1~2句说明基于任务目标为何先做此动作；若是后续步骤（priorSteps 非空），由于界面已完整展示上一步的「得到」结果，请精简为1句短语（约15~40字），直接承接上一步结果说明为何转向本步，不要重复复述上一步已展示的发现",
    "- whatFound: 核心结果字段（调用后视角）：禁止大段连续文字，请用 `；` 分隔为 2~4 条极简要点（总计 <= 130 字），直接点名关键符号/字段（如 CodeNode.x/y、CodeGraph、FocusRange），覆盖 toolOutputPreview 与 definedSymbols 展示的完整检查范围，不能只写开头几行",
    "- nextStepUsage: 禁止大段文字，请用 `；` 分隔为 1~2 条精简要点（总计 <= 100 字）。若存在下一步（stepIndex+1），直接点名下一步（#N 文件名）实际消费的符号及同文件片段外尚未读到的符号；若暂无下一步上下文，点出最可能被后续消费的 2~3 个核心契约。禁止输出 usedSymbolsFromCurrentRange、referencedSymbolsOutsideRange 等内部字段名",
    "- pitfalls: 字符串数组（1~3 条，每条 18~65 字），紧扣实际代码、字段与依赖，指出具体风险，例如字段可选或空值语义、前后端坐标或状态来源冲突、高扇出契约的破坏性修改、局部读取遗漏、重复广播、并发时序或路径越界。禁止空泛套话",
    "- focusHint: 指明左侧代码视图或 VS Code 中值得查看的代码行。根据实际发现提示右侧探索图中的线索",
    "- architectureNote: 结合静态依赖与影响面说明当前文件在架构中的位置",
    "- discardedHypothesis: 如果思维链中出现了否定/换路，用1句说明排除了什么；否则省略或留空",
    "- 若 userPayload.dossier 包含 currentPhase / subGoals / openHypotheses / coverageGaps，请让 why 与 whatFound 主动呼应当前所属阶段目标与待验证/被推翻的假设",
    "- socraticQuestion: 抛给开发者1个轻量的架构预测/反问思考题（借鉴 Repo Learning Kit）",
    "- socraticHint: 该思考题的提示答案"
  ].filter(Boolean).join("\n");

  const userPayload = {
    task: input.task,
    dossier: input.dossier,
    stepIndex: input.stepIndex + 1,
    phase: input.phase,
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    toolSummary: input.toolSummary,
    primaryFile: input.primaryFile,
    focusRange: input.focusRange,
    targetFiles: input.targetFiles.slice(0, 6),
    discoveredFiles: input.discoveredFiles?.slice(0, 7),
    transitionLabel: input.transitionLabel,
    priorSteps: (input.priorStepSummaries ?? []).slice(-4),
    rawReasoning: input.rawReasoning.slice(0, 2600),
    assistantText: input.assistantText?.slice(0, 800),
    toolOutputPreview: input.toolOutputPreview?.slice(0, 3600),
    definedSymbols: input.definedSymbols?.slice(0, 25),
    nextStepContext: input.nextStepContext,
    ...(input.repoMemories?.length ? { repoMemories: input.repoMemories.slice(0, 6) } : {}),
    graphContext: blast
      ? {
          upstreamDeps: blast.upstream.slice(0, 8),
          directCallers: blast.directDownstream.slice(0, 8),
          downstreamBlastCount: blast.downstream.length
        }
      : null
  };

  const verifyCtx: VerifyNoteContext = {
    graph: input.graph,
    knownFiles: new Set(
      [
        input.primaryFile,
        ...input.targetFiles,
        input.nextStepContext?.primaryFile,
        ...(input.discoveredFiles ?? []).map((d) => d.file)
      ].filter((f): f is string => Boolean(f))
    ),
    currentStep: {
      id: `step:${input.stepIndex}`,
      index: input.stepIndex,
      timestamp: "",
      phase: input.phase,
      actionKind: input.actionKind,
      toolName: input.toolName,
      toolArgs: input.toolArgs,
      toolSummary: input.toolSummary,
      toolOutputPreview: [
        input.toolOutputPreview,
        input.nextStepContext?.previewExcerpt,
        ...(input.priorStepSummaries ?? [])
      ]
        .filter(Boolean)
        .join("\n"),
      rawReasoning: input.rawReasoning,
      assistantText: input.assistantText,
      targetFiles: input.targetFiles,
      primaryFile: input.primaryFile,
      focusRange: input.focusRange,
      searchHits: input.searchHits,
      discoveredFiles: input.discoveredFiles,
      blastRadiusFiles: [],
      narrator: fallback
    },
    definedSymbols: input.definedSymbols,
    nextStepSymbols: [
      ...(input.nextStepContext?.usedSymbolsFromCurrentRange ?? []),
      ...(input.nextStepContext?.referencedSymbolsOutsideRange ?? [])
    ]
  };

  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalCompletionTokens = 0;
  let totalReasoningTokens = 0;
  let totalLatencyMs = 0;
  let repairAttempts = 0;

  const baseMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: JSON.stringify(userPayload) }
  ];

  try {
    const first = await requestNarratorWithMeta(config, baseMessages, signal);
    totalPromptTokens += first.usage.promptTokens;
    totalCachedTokens += first.usage.cachedTokens;
    totalCompletionTokens += first.usage.completionTokens;
    totalReasoningTokens += first.usage.reasoningTokens;
    totalLatencyMs += first.latencyMs;

    if (!first.text) {
      config.onTelemetry?.({
        id: randomUUID(),
        role: "narrator_step",
        model: config.model,
        apiStyle: config.apiStyle,
        timestamp: new Date().toISOString(),
        latencyMs: totalLatencyMs,
        ttftMs: first.ttftMs,
        promptTokens: totalPromptTokens,
        cachedTokens: totalCachedTokens,
        completionTokens: totalCompletionTokens,
        reasoningTokens: totalReasoningTokens,
        retries: 0,
        repairAttempts: 0,
        fallbackUsed: true,
        status: "fallback"
      });
      return fallback;
    }

    let note = parseNarratorJson(first.text, fallback, config.model);
    let report: GroundingReport | undefined =
      note.source === "llm" ? verifyNarratorNote(note, verifyCtx) : undefined;
    const highCount = (r?: GroundingReport) =>
      r ? r.issues.filter((i) => i.severity === "high").length : 0;

    const needsRepair =
      !signal?.aborted &&
      (note.source !== "llm" || highCount(report) > 0);

    if (needsRepair) {
      const feedback =
        note.source !== "llm"
          ? "Your previous output was not a valid JSON object matching the schema. Output strictly one valid JSON object with fields: title, transitionLabel, why, whatFound, nextStepUsage, pitfalls, focusHint, architectureNote, socraticQuestion, socraticHint."
          : formatRepairFeedback(report!);

      repairAttempts = 1;
      const repairedMeta = await requestNarratorWithMeta(
        config,
        [
          ...baseMessages,
          { role: "assistant", content: first.text.slice(0, 6_000) },
          { role: "user", content: feedback }
        ],
        signal
      ).catch(() => undefined);

      if (repairedMeta) {
        totalPromptTokens += repairedMeta.usage.promptTokens;
        totalCachedTokens += repairedMeta.usage.cachedTokens;
        totalCompletionTokens += repairedMeta.usage.completionTokens;
        totalReasoningTokens += repairedMeta.usage.reasoningTokens;
        totalLatencyMs += repairedMeta.latencyMs;

        if (repairedMeta.text) {
          const repairedNote = parseNarratorJson(repairedMeta.text, fallback, config.model);
          if (repairedNote.source === "llm") {
            const repairedReport = verifyNarratorNote(repairedNote, verifyCtx);
            if (note.source !== "llm" || highCount(repairedReport) <= highCount(report)) {
              note = repairedNote;
              report = {
                ...repairedReport,
                repairAttempts: 1,
                status:
                  highCount(repairedReport) === 0 && repairedReport.score >= 0.8
                    ? "repaired"
                    : "flagged"
              };
            }
          }
        }
      }
      if (report && report.repairAttempts === 0) {
        report = { ...report, repairAttempts: 1 };
      }
    }

    const finalNote: NarratorNote =
      note.source === "llm" && report ? { ...note, grounding: report } : note;

    config.onTelemetry?.({
      id: randomUUID(),
      role: "narrator_step",
      model: config.model,
      apiStyle: config.apiStyle,
      timestamp: new Date().toISOString(),
      latencyMs: totalLatencyMs,
      ttftMs: first.ttftMs,
      promptTokens: totalPromptTokens,
      cachedTokens: totalCachedTokens,
      completionTokens: totalCompletionTokens,
      reasoningTokens: totalReasoningTokens,
      retries: 0,
      repairAttempts,
      fallbackUsed: finalNote.source !== "llm",
      groundingScore: report?.score,
      status: finalNote.source === "llm" ? "ok" : "fallback"
    });

    return finalNote;
  } catch {
    config.onTelemetry?.({
      id: randomUUID(),
      role: "narrator_step",
      model: config.model,
      apiStyle: config.apiStyle,
      timestamp: new Date().toISOString(),
      latencyMs: totalLatencyMs,
      promptTokens: totalPromptTokens,
      cachedTokens: totalCachedTokens,
      completionTokens: totalCompletionTokens,
      reasoningTokens: totalReasoningTokens,
      retries: 0,
      repairAttempts,
      fallbackUsed: true,
      status: "fallback"
    });
    return fallback;
  }
}

export class NarratorEngine {
  analyzeSessionInstant(input: SessionDossierInput): SessionDossier {
    return generateHeuristicSessionDossier(input);
  }

  analyzeSessionWithLlm(input: SessionDossierInput, config: NarratorLlmConfig, signal?: AbortSignal): Promise<SessionDossier> {
    return synthesizeSessionDossier(input, config, signal);
  }

  chat(input: NarratorChatInput, config: NarratorLlmConfig, signal?: AbortSignal): Promise<NarratorChatReply> {
    return answerNarratorQuestion(input, config, signal);
  }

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
