import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import type { GroundingReport, NarratorNote, SessionDossier } from "@thought-tour/shared";
import {
  cleanReasoningText,
  generateHeuristicNarratorNote,
  isMetaOnlyDiscardedHypothesis,
  stripInternalToolNotices,
  type NarratorInput
} from "./heuristic.js";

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
  const pickStringList = (key: string, maxItems = 4): string[] | undefined => {
    const value = obj[key];
    const entries = Array.isArray(value) ? value : typeof value === "string"
      ? value.split(/\r?\n|•|\s+(?=-\s|\d+[.)]\s)/u)
          .map((entry) => entry.trim().replace(/^(?:-\s+|\d+[.)]\s+)/u, ""))
      : [];
    const list = [...new Set(entries
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean))].slice(0, maxItems);
    return list.length ? list : undefined;
  };
  const parsedPitfalls = pickStringList("pitfalls", 4);
  const hasExplicitEmptyPitfalls = Array.isArray(obj.pitfalls) && obj.pitfalls.length === 0;
  const parsedCodeExplanation = pickStringList("codeExplanation", 5);
  const hasExplicitEmptyCodeExplanation =
    Array.isArray(obj.codeExplanation) && obj.codeExplanation.length === 0;
  const label = pick("transitionLabel");
  const labelLength = label ? Array.from(label).length : 0;
  const transitionLabel = labelLength >= 2 && labelLength <= 6 ? label : undefined;
  if (!transitionLabel && !parsedPitfalls?.length && !parsedCodeExplanation?.length && !["title", "why", "whatFound", "focusHint", "architectureNote",
    "discardedHypothesis", "socraticQuestion", "socraticHint", "nextStepUsage"].some((key) => pick(key))) return fallback;

  const rawDiscarded = pick("discardedHypothesis");
  const hasExplicitEmptyDiscarded =
    typeof obj.discardedHypothesis === "string" && obj.discardedHypothesis.trim().length === 0;
  const sanitizedDiscarded =
    rawDiscarded && !isMetaOnlyDiscardedHypothesis(rawDiscarded) ? rawDiscarded : undefined;
  const fallbackDiscarded =
    fallback.discardedHypothesis && !isMetaOnlyDiscardedHypothesis(fallback.discardedHypothesis)
      ? fallback.discardedHypothesis
      : undefined;

  return {
    source: "llm",
    status: "ready",
    model: model || fallback.model,
    title: pick("title") ?? fallback.title,
    transitionLabel: transitionLabel ?? fallback.transitionLabel,
    why: pick("why") ?? fallback.why,
    whatFound: pick("whatFound") ?? fallback.whatFound,
    codeExplanation: hasExplicitEmptyCodeExplanation
      ? undefined
      : (parsedCodeExplanation ?? fallback.codeExplanation),
    focusHint: pick("focusHint") ?? fallback.focusHint,
    architectureNote: pick("architectureNote") ?? fallback.architectureNote,
    discardedHypothesis: hasExplicitEmptyDiscarded
      ? undefined
      : (sanitizedDiscarded ?? (rawDiscarded ? undefined : fallbackDiscarded)),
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
  const nextStepNo = input.nextStepContext ? input.nextStepContext.stepIndex + 1 : undefined;
  const systemPrompt = [
    "你是 ThoughtTour 的「插件解说模型（Narrator Plugin）」，目标是用**大白话、少黑话**把「前期怎么收敛到这里 + 模型读到的代码到底在干什么 + 凭什么线索指引到下一步」讲透，让没看过这个仓库的开发者不用追问就能看懂左侧代码。",
    "在 v3 工作台中，左侧代码视图展示当前文件与行号，右侧探索图展示已发现文件；下方导览卡片同屏展示「做了 → 为何 → 得到 → 代码释义（读代码步） → 排除（如有） → 承接（指引下步） → 易踩坑（如有）」。",
    "写作硬约束：",
    "1. 严禁把 rawReasoning 中的元提示吐槽（如 The task is vague、working memory checkpoint、system-style instruction、只读探索边界/不改代码假设）、工具内部诊断（如 [Loop Guard: ...]）或文件头注释（如 #!/usr/bin/env python3、coding: utf-8）搬进解说；必须结合真实代码片段、工具参数、bridgeClues 与前后步排噪线索提炼对理解项目真正有用的因果。",
    "2. 重点前置，禁止流水账：阅读类（read_file / read_symbol / inspect_dependencies）第 1 条要点必须先给出一句话「核心结论」（文件定位 + 决定后续流向的核心入口/委派/实现，带行号），再展开关键流程；搜索/扫描类（search_code / find_symbol / find_references / pack_context / list_files / get_repo_overview）第 1 条要点先给出「锁定了哪个主干目标」，再列出「保留 vs 排除」明细（明确区分主干源码与 tests/runs/单场景脚本）。",
    "3. 承接必须讲透「怎么指引到下一步」：若存在 nextStepContext，务必严格使用 nextStepContext.stepNumber（即 #" + (nextStepNo ?? "N") + "，禁止错算步号！）来指代下一步；必须直接引用本步的具体代码证据/导入语句/筛选结论（优先参考 nextStepContext.bridgeClues），并解释下一步为何采取该动作（例如：目标文件超过数百/上千行所以先 find_symbol 定行号再精读；或 isParallelWithCurrent=true 说明与该步同轮并行发起以互证入口与类定义）。禁止硬凑无关契约（如无根据的「下游延续某契约」或片段外通用方法名）。",
    "4. 首次出现的项目专有类/组件/业务概念必须当场翻成大白话：凡是前序步骤（priorSteps）尚未解释过的自定义类、函数、字段或业务术语（如 EventBus、AdbRunner、DeviceAdapter、variant/变体、protocol、scenarioValidation、_rollup_attribution、_prepare_baseline_reuse、shared_element 等），严禁只甩英文名或一句「末段涵盖 XXX」敷衍过去！必须结合 relatedSymbolDefs 与当前代码，在首次提及时用括号或简短白话说明它在业务/代码里具体干什么用（例如 `EventBus（事件广播总线，用于向日志/界面推送进度）`、`variant（待对比的两个版本，如 View 版与 Compose 版或改动前后构建）`）。",
    "5. 严禁电报式缩写和生造黑话：禁止写「算主 Δ」「主▲」「串联落盘」「按需挂载」「透传」「抓手」「闭环」等让人云里雾里的缩写黑话！遇到 `Δ`/delta 必须写成「两个版本之间的性能差值」；遇到文件写入直接写「保存/写入某文件」；宁可多写几个通俗字让人一眼读懂，绝不为了省字数写成文言电报。",
    input.skillInstructions?.slice(0, 8_000),
    `请用${langLabel}输出严格的 JSON 对象（不要输出额外 Markdown 或解释），字段如下：`,
    "- title: 12~28字，调用完成视角，用通俗中文点名具体文件/符号与最核心结论（禁止「扫描目录定位入口结构」这类空泛模板）",
    "- transitionLabel: 可选，2~6字，概括因果转向意图，例如「锁定入口」「核对接线」「定类区间」「排噪定干」「剖析实现」「核对契约」",
    "- why: 前期收敛动因（1~2句，约 30~95 字）。不要机械复述上步工具名！要串联 priorSteps 中最近 1~2 步已排除的噪音/锁定的线索，说明「前面怎么一步步收敛到这里 → 本步要核实哪个关键问题」；若 priorStep.isParallelWithCurrent 为 true，明确说明「与 #N 同轮并行发起，互证哪两头线索」",
    "- whatFound: 核心结论摘要（调用后视角）：用 `；` 分隔为 2~3 条通俗易懂的要点（总计 <= 280 字）。第 1 条直接用大白话亮明本步最核心的结论（文件/函数定位 + 决定后续走向的发现）；后续 1~2 条概括关键产出或「保留主干 vs 排除噪音」结果。具体逐段代码细节留给 codeExplanation 讲清楚，避免把 whatFound 挤成缩写黑话",
    "- codeExplanation: 字符串数组（仅针对 read_file / read_symbol / edit / write / inspect_dependencies 等读/改代码步输出 2~4 条，每条 35~120 字；纯 list_files / get_repo_overview / find_symbol 等目录或符号搜索步直接返回空数组 []）。按行号区间逐段用大白话解读「模型这一步实际读到的代码在干什么」，格式如 `L261–294（计算两个版本的性能差值）：取出前两个待对比版本（代码称 variant，如 View 与 Compose 或改动前后两个构建），先汇总卡顿成因再算出两者帧耗时差值……`。要求：每读到一个新函数或关键配置字段，都要讲清它是干嘛用的，禁止只报函数名说「涵盖 XXX」",
    "- nextStepUsage: 怎么指引到下一步（1~2 条要点，用 `；` 分隔，总计 <= 210 字）。若存在 nextStepContext：① 先亮明本步哪行具体代码/导入/委派或排噪结果锁定了下一步目标（优先引用 nextStepContext.bridgeClues）；② 再解释为何下一步 #" + (nextStepNo ?? "N") + " 选了该工具/目标（如文件行数大先搜符号定行号、同轮并行互证、或排掉 tests/ 后直奔核心类定义）；仅当下一步代码真实消费了本步某符号或遗漏片段外关键符号时才顺带点名。若暂无下一步，指出顺着当前代码最值得追的 1~2 个下游符号。禁止输出 usedSymbolsFromCurrentRange、bridgeClues 等内部字段名",
    "- discardedHypothesis: 仅记录真实的代码/文件/目录排噪或被证伪的技术假设（如排除了 runs/ 历史产物 capture_entry.py、tests/ 下 7 个 Test*/_Fake* 替身、case12.py 单场景脚本等），写清「排除了什么 + 为什么排除」（30~110字）；若本步无真实技术排除，直接返回空字符串 \"\"。严禁写「排除了需提交代码修复/保持只读边界」等任务元提示",
    "- pitfalls: 字符串数组（0~3 条，每条 18~65 字），宁缺毋滥！仅当当前局部代码确实存在影响理解或改动的具体风险（如字段可选/空值语义、读取截断未覆盖关键分支、隐式默认值、状态冲突、破坏性接口变更）时才写；纯目录扫描/全景概览/简单符号搜索若无真实代码坑，直接返回空数组 []。严禁写「依赖图已截断」或空泛告警",
    "- focusHint: 指明左侧代码视图或 VS Code 中值得查看的具体函数/代码行，并结合实际发现提示右侧探索图线索",
    "- architectureNote: 结合静态依赖与局部职责说明当前文件在主调用链中的角色（若为搜索步，请以主干核心文件而非测试文件为主语）",
    "- 若 userPayload.dossier 包含 currentPhase / subGoals / openHypotheses / coverageGaps，请让 why 与 whatFound 主动呼应当前阶段目标与待验证/已排除的假设",
    "- socraticQuestion: 抛给开发者1个贴近当前局部代码的因果/实现思考题",
    "- socraticHint: 该思考题的提示答案"
  ].filter(Boolean).join("\n");

  const cleanedToolOutput = input.toolOutputPreview
    ? stripInternalToolNotices(input.toolOutputPreview)
    : undefined;
  const cleanedReasoning =
    cleanReasoningText(input.rawReasoning, 1600) ??
    stripInternalToolNotices(input.rawReasoning).slice(0, 1200);

  const userPayload = {
    task: input.task,
    dossier: input.dossier,
    stepNumber: input.stepIndex + 1,
    stepIndex: input.stepIndex + 1,
    phase: input.phase,
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    toolSummary: input.toolSummary,
    primaryFile: input.primaryFile,
    ...(input.primaryFileLineCount ? { primaryFileLineCount: input.primaryFileLineCount } : {}),
    focusRange: input.focusRange,
    targetFiles: input.targetFiles.slice(0, 6),
    discoveredFiles: input.discoveredFiles?.slice(0, 7),
    transitionLabel: input.transitionLabel,
    ...(input.priorStep
      ? {
          priorStep: {
            ...input.priorStep,
            stepNumber: input.priorStep.stepIndex + 1
          }
        }
      : {}),
    priorSteps: (input.priorStepSummaries ?? []).slice(-4),
    rawReasoning: cleanedReasoning,
    assistantText: input.assistantText?.slice(0, 800),
    toolOutputPreview: cleanedToolOutput?.slice(0, 3600),
    definedSymbols: input.definedSymbols?.slice(0, 25),
    ...(input.relatedSymbolDefs?.length ? { relatedSymbolDefs: input.relatedSymbolDefs.slice(0, 12) } : {}),
    nextStepContext: input.nextStepContext
      ? {
          ...input.nextStepContext,
          stepNumber: input.nextStepContext.stepIndex + 1
        }
      : undefined,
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
          ? "Your previous output was not a valid JSON object matching the schema. Output strictly one valid JSON object with fields: title, transitionLabel, why, whatFound, codeExplanation, nextStepUsage, discardedHypothesis, pitfalls, focusHint, architectureNote, socraticQuestion, socraticHint."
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
