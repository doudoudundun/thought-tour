import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import type { GroundingReport, NarratorNote, SessionDossier } from "@thought-tour/shared";
import { generateHeuristicNarratorNote, stripInternalToolNotices, type NarratorInput } from "./heuristic.js";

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
  const hasExplicitEmptyPitfalls = Array.isArray(obj.pitfalls) && obj.pitfalls.length === 0;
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
    pitfalls: hasExplicitEmptyPitfalls ? undefined : (parsedPitfalls ?? fallback.pitfalls)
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
    "你是 ThoughtTour 的「插件解说模型（Narrator Plugin）」，目标是用清晰、具体的「因果链 + 文件局部实现」帮开发者真正读懂项目代码，而不是复述工具名或讲空泛套话。",
    "在 v3 工作台中，左侧代码视图展示当前文件与行号，右侧探索图按模型实际走过的步骤逐步展示发现的文件；下方导览卡片按「做了 → 为何 → 得到」的调用后闭环同屏展示每一步的结果。",
    "写作硬约束：",
    "1. 严禁把 rawReasoning 中的元提示吐槽（如 The task is vague、working memory checkpoint、system-style instruction）、工具内部诊断（如 [Loop Guard: ...]）或原始文件头注释（如 #!/usr/bin/env python3、coding: utf-8）搬进解说；必须结合真实工具参数、代码片段与前后步线索提炼对理解项目有用的因果。",
    "2. 阅读/剖析局部文件或符号（read_file / read_symbol / inspect_dependencies）：聚焦当前文件局部，明确点出「找到了哪个核心接口/类/函数（带行号），它接收什么输入、内部如何分步实现或状态流转、最终调用/委派给谁」。",
    "3. 搜索/筛选/扫描（search_code / find_symbol / find_references / pack_context / list_files / get_repo_overview）：严格按「搜索/扫描了 XXX → 得到 YYY（区分主干实现与测试/历史脚本）→ 通过什么判断或排除了什么，确认 ZZZ 更符合当前意图」来写。",
    input.skillInstructions?.slice(0, 8_000),
    `请用${langLabel}输出严格的 JSON 对象（不要输出额外 Markdown 或解释），字段如下：`,
    "- title: 12~28字，调用完成视角，必须点名具体文件/符号/搜索词与核心结论（禁止「扫描目录定位入口结构」这类空泛模板）",
    "- transitionLabel: 可选，2~6字，概括因果转向意图，例如「锁定入口」「剖析实现」「筛除噪音」「顺调用追」「核对契约」",
    "- why: 因果动因（1~2句，约20~65字）。第1步说明为回答任务目标为何先从这里切入；后续步骤直接承接上一步发现的具体文件/符号/线索，说明「上一步看到了什么缺口或线索 → 因此这一步专门搜/读哪个局部」",
    "- whatFound: 核心结果字段（调用后视角）：禁止大段连续文字，用 `；` 分隔为 2~4 条极简要点（总计 <= 180 字）。阅读类必须写清局部核心接口/类/函数及其实现机制；搜索/扫描类必须写清搜索目标、关键命中以及通过什么特征筛出最符合意图的目标。覆盖完整检查范围，不能只写开头几行",
    "- nextStepUsage: 向后因果（1~2条要点，用 `；` 分隔，总计 <= 110 字）。若存在下一步（stepIndex+1），直接说明本步哪个具体符号/调用/筛选结论引出了下一步（#N 文件名）以及下一步实际消费了哪些符号（含片段外未读符号）；若暂无下一步，指出顺着当前代码最值得继续追的 1~2 个下游符号。禁止输出 usedSymbolsFromCurrentRange 等内部字段名",
    "- pitfalls: 字符串数组（0~3 条，每条 18~65 字），宁缺毋滥！仅当当前局部代码确实存在影响理解或改动的具体风险（如字段可选/空值语义、局部未读遗漏、隐式默认值、状态冲突、破坏性接口变更）时才写；纯目录扫描/全景概览/简单符号搜索若无真实代码坑，直接返回空数组 []。严禁写「依赖图已截断」或空泛告警",
    "- focusHint: 指明左侧代码视图或 VS Code 中值得查看的具体函数/代码行，并结合实际发现提示右侧探索图线索",
    "- architectureNote: 结合静态依赖与局部职责说明当前文件在主调用链中的角色",
    "- discardedHypothesis: 如果本步在搜索/筛选中排除了测试、历史脚本或错误假设，用1句明确写出排除了什么及原因；否则省略或留空",
    "- 若 userPayload.dossier 包含 currentPhase / subGoals / openHypotheses / coverageGaps，请让 why 与 whatFound 主动呼应当前阶段目标与待验证/已排除的假设",
    "- socraticQuestion: 抛给开发者1个贴近当前局部代码的因果/实现思考题",
    "- socraticHint: 该思考题的提示答案"
  ].filter(Boolean).join("\n");

  const cleanedToolOutput = input.toolOutputPreview
    ? stripInternalToolNotices(input.toolOutputPreview)
    : undefined;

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
    ...(input.priorStep ? { priorStep: input.priorStep } : {}),
    priorSteps: (input.priorStepSummaries ?? []).slice(-4),
    rawReasoning: input.rawReasoning.slice(0, 2600),
    assistantText: input.assistantText?.slice(0, 800),
    toolOutputPreview: cleanedToolOutput?.slice(0, 3600),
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
