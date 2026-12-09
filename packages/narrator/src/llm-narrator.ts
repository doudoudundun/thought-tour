import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  NARRATOR_RULE_VERSION,
  auditNarratorNote,
  extractPartialNarratorFields,
  extractStepEditDiff,
  formatEditDiffForPrompt,
  formatQualityRepairFeedback,
  resolveStepCommandVerification,
  sanitizeNarratorNoteDeterministic,
  type GroundingReport,
  type NarratorNote,
  type NarratorPartialPatch,
  type QualityAuditIssue,
  type SessionDossier
} from "@thought-tour/shared";
import {
  cleanReasoningText,
  generateHeuristicNarratorNote,
  isMetaOnlyDiscardedHypothesis,
  looksLikeOpaqueBlob,
  stripDelegationBlobs,
  stripInternalToolNotices,
  type NarratorInput
} from "./heuristic.js";

import { answerNarratorQuestion, type NarratorChatInput, type NarratorChatReply } from "./chat.js";
import { generateHeuristicSessionDossier, synthesizeSessionDossier, type SessionDossierInput } from "./dossier.js";
import { extractJsonObject, requestNarratorWithMeta, type NarratorLlmConfig } from "./model.js";
import { formatRepairFeedback, verifyNarratorNote, type VerifyNoteContext } from "./verifier.js";

export type { NarratorLlmConfig } from "./model.js";

function parseNarratorObject(
  obj: Record<string, unknown>,
  fallback: NarratorNote,
  model?: string
): NarratorNote {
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
    ruleVersion: NARRATOR_RULE_VERSION,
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

export function parseNarratorJson(
  rawText: string,
  fallback: NarratorNote,
  model?: string
): NarratorNote {
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return fallback;
  }
  return parseNarratorObject(obj, fallback, model);
}

const BLOATED_EDIT_ARG_RE =
  /^(?:old_string|new_string|oldText|newText|old_text|new_text|content|CodeContent|text|patch|diff|patchText|input|Target|TargetContent|Replacement|ReplacementContent|search|before|after|replace|edits|ReplacementChunks)$/i;

/** Encrypted blob signatures (e.g. AES payloads starting with `gAAAAAB`). */
const ENCRYPTED_ARG_PREFIX_RE = /gAAAAA[A-Za-z0-9_=+/-]{12,}/g;
/** Prompt-like delegation args whose full text wastes tokens on child spawn steps. */
const DELEGATION_PROMPT_ARG_RE =
  /^(?:message|prompt|instructions|task|goal|description|input|payload|content|text|brief|query|command|args|params|paramsJson|encrypted|taskPrompt|systemPrompt|userPrompt)$/i;
const DELEGATION_PROMPT_MAX_CHARS = 400;
const DELEGATION_BLOB_PLACEHOLDER = "（加密内容已省略）";

/**
 * Keep delegate-step tool args crisp: drop gigantic prompt/message strings and
 * encrypted blobs so narration never leaks `gAAAAAB...` noise or burns tokens.
 */
export function sanitizeDelegationToolArgs(
  toolArgs: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!toolArgs) return undefined;
  const condense = (key: string, value: string): string => {
    if (looksLikeOpaqueBlob(value)) return DELEGATION_BLOB_PLACEHOLDER;
    let text = value;
    if (ENCRYPTED_ARG_PREFIX_RE.test(text)) {
      text = text.replace(ENCRYPTED_ARG_PREFIX_RE, DELEGATION_BLOB_PLACEHOLDER);
    }
    if (DELEGATION_PROMPT_ARG_RE.test(key) && text.length > DELEGATION_PROMPT_MAX_CHARS) {
      return `<已省略 ${value.length} 字符原始 prompt内容>`;
    }
    return text;
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(toolArgs)) {
    if (typeof value === "string") {
      out[key] = condense(key, value);
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        typeof item === "string"
          ? looksLikeOpaqueBlob(item) || item.length > DELEGATION_PROMPT_MAX_CHARS
            ? `<已省略 ${item.length} 字符内容>`
            : condense(key, item)
          : item
      );
      continue;
    }
    out[key] = value;
  }
  return out;
}

function resolveNarrationEvidence(input: NarratorInput, previewLimit: number) {
  const editDiff = input.editDiff ?? extractStepEditDiff(input);
  const commandVerification = input.commandVerification ?? resolveStepCommandVerification(input);
  const baseToolArgs =
    editDiff && input.toolArgs
      ? Object.fromEntries(Object.entries(input.toolArgs).filter(([key]) => !BLOATED_EDIT_ARG_RE.test(key)))
      : input.toolArgs;
  const toolArgs =
    input.actionKind === "delegate" ? sanitizeDelegationToolArgs(baseToolArgs) : baseToolArgs;
  return {
    editDiff,
    commandVerification,
    toolArgs,
    ...(editDiff
      ? {
          editDiffSummary: formatEditDiffForPrompt(editDiff, previewLimit),
          diffStats: {
            files: editDiff.files.length,
            totalAdditions: editDiff.totalAdditions,
            totalDeletions: editDiff.totalDeletions
          }
        }
      : {})
  };
}

function buildStepVerifyContext(input: NarratorInput, fallback: NarratorNote): VerifyNoteContext {
  const editDiff = input.editDiff ?? extractStepEditDiff(input);
  const commandVerification = input.commandVerification ?? resolveStepCommandVerification(input);
  const delegateStep = input.actionKind === "delegate";
  return {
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
      toolArgs: delegateStep ? sanitizeDelegationToolArgs(input.toolArgs) : input.toolArgs,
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
      ...(input.delegation ? { delegation: input.delegation } : {}),
      ...(editDiff ? { editDiff } : {}),
      ...(commandVerification ? { commandVerification } : {}),
      narrator: fallback
    },
    definedSymbols: input.definedSymbols,
    nextStepSymbols: [
      ...(input.nextStepContext?.usedSymbolsFromCurrentRange ?? []),
      ...(input.nextStepContext?.referencedSymbolsOutsideRange ?? [])
    ]
  };
}

function buildStepPayloadObject(input: NarratorInput, previewLimit = 3600) {
  const blast =
    input.graph && input.primaryFile
      ? computeBlastRadius(input.graph, input.primaryFile, 2)
      : null;
  const cleanedToolOutput = input.toolOutputPreview
    ? stripInternalToolNotices(
        input.actionKind === "delegate" ? stripDelegationBlobs(input.toolOutputPreview) : input.toolOutputPreview
      )
    : undefined;
  const cleanedReasoning =
    cleanReasoningText(input.rawReasoning, 1600) ??
    stripInternalToolNotices(input.rawReasoning).slice(0, 1200);
  const evidence = resolveNarrationEvidence(input, previewLimit);
  return {
    stepNumber: input.stepIndex + 1,
    stepIndex: input.stepIndex + 1,
    ...(input.turnIndex ? { turnIndex: input.turnIndex } : {}),
    ...(input.turnPrompt ? { turnPrompt: input.turnPrompt } : {}),
    ...(input.isNewTurnStart ? { isNewTurnStart: true } : {}),
    phase: input.phase,
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolArgs: evidence.toolArgs,
    ...(evidence.editDiffSummary ? { editDiffSummary: evidence.editDiffSummary } : {}),
    ...(evidence.diffStats ? { diffStats: evidence.diffStats } : {}),
    ...(evidence.commandVerification ? { commandVerification: evidence.commandVerification } : {}),
    ...(input.delegation ? { delegation: input.delegation } : {}),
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
    toolOutputPreview: cleanedToolOutput?.slice(0, previewLimit),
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
}

export async function generateLlmNarratorNote(
  input: NarratorInput,
  config: NarratorLlmConfig,
  signal?: AbortSignal,
  onPartialNote?: (patch: NarratorPartialPatch) => void
): Promise<NarratorNote> {
  const fallback = generateHeuristicNarratorNote(input);
  if (!config.enabled || (!config.customTransport && (!config.baseUrl.trim() || !config.model.trim()))) {
    return fallback;
  }

  const langLabel = config.language === "en" ? "English" : "简体中文";
  const nextStepNo = input.nextStepContext ? input.nextStepContext.stepIndex + 1 : undefined;
  const systemPrompt = [
    "你是 ThoughtTour 的「插件解说模型（Narrator Plugin）」，目标是用**大白话、少黑话**把「前期怎么收敛到这里 + 模型读到的代码到底在干什么 + 凭什么线索指引到下一步」讲透，让没看过这个仓库的开发者不用追问就能看懂左侧代码。",
    "在 v3 工作台中，左侧代码视图展示当前文件与行号，右侧探索图展示已发现文件；下方导览卡片同屏展示「做了 → 为何 → 得到 → 代码/改动释义（读代码与改代码步） → 排除（如有） → 承接（指引下步） → 易踩坑（如有）」。",
    "写作硬约束：",
    "1. 严禁把 rawReasoning 中的元提示吐槽（如 The task is vague、working memory checkpoint、system-style instruction、只读探索边界/不改代码假设）、工具内部诊断（如 [Loop Guard: ...]）或文件头注释（如 #!/usr/bin/env python3、coding: utf-8）搬进解说；必须结合真实代码片段、工具参数、bridgeClues 与前后步排噪线索提炼对理解项目真正有用的因果。",
    "2. 重点前置，禁止流水账：阅读类（read_file / read_symbol / inspect_dependencies）第 1 条要点必须先给出一句话「核心结论」（文件定位 + 决定后续流向的核心入口/委派/实现，带行号），再展开关键流程；搜索/扫描类（search_code / find_symbol / find_references / pack_context / list_files / get_repo_overview）第 1 条要点先给出「锁定了哪个主干目标」，再列出「保留 vs 排除」明细（明确区分主干源码与 tests/runs/单场景脚本）。",
    "3. 承接必须讲透「怎么指引到下一步」：若存在 nextStepContext，务必严格使用 nextStepContext.stepNumber（即 #" + (nextStepNo ?? "N") + "，禁止错算步号！）来指代下一步；必须直接引用本步的具体代码证据/导入语句/筛选结论（优先参考 nextStepContext.bridgeClues），并解释下一步为何采取该动作（例如：目标文件超过数百/上千行所以先 find_symbol 定行号再精读；或 isParallelWithCurrent=true 说明与该步同轮并行发起以互证入口与类定义）。若下一步是目录/模块扫描（actionKind=glob，如 get_repo_overview / list_files），必须按目录或模块视角说明下一步在盘点什么，严禁误写成「转到某个单文件继续精读」。禁止硬凑无关契约（如无根据的「下游延续某契约」或片段外通用方法名）。",
    "4. 首次出现的项目专有类/组件/业务术语与指标缩写必须当场翻成大白话：凡是前序步骤（priorSteps）尚未解释过的自定义类、函数、字段、状态码或业务缩写（如 EventBus、AdbRunner、DeviceAdapter、variant/变体、protocol、scenarioValidation、_rollup_attribution、_prepare_baseline_reuse、shared_element、pp、absMs、pct、INCOMPLETE、cv 等），严禁只甩英文名/缩写或一句「末段涵盖 XXX」敷衍过去！必须结合 relatedSymbolDefs 与当前代码，在首次提及时用括号或简短白话说明它在业务/代码里具体干什么用（例如 `EventBus（事件广播总线，用于向日志/界面推送进度）`、`variant（待对比的两个版本，如 View 版与 Compose 版或改动前后构建）`、`pp（百分点）`、`absMs（绝对毫秒差）`、`pct（百分比变化）`、`INCOMPLETE（样本不全，无法对比）`）。",
    "5. 严禁电报式缩写、内部排序参数和生造黑话：禁止写「算主 Δ」「主▲」「串联落盘」「按需挂载」「末段涵盖」「截窗滤空」「降级体」「启算阶段」「早退返」「据 C」「透传」「抓手」「闭环」等让人云里雾里的压缩黑话；也严禁直接抛出 `ppr=0.7576`、`ppr=1.35` 这类内部检索算法分值（改用「图谱相关度得分靠前」等白话表达）！遇到 `Δ`/delta 必须写成「两个版本之间的性能差值」；遇到文件写入直接写「保存/写入某文件」；遇到 summary 总结步严禁在 whatFound 中直接粘贴原始 Markdown 表格或 `##` 英文标题，必须用干净通俗的中文总结主干脉络。",
    "6. 严守对话轮次界限 & 忽略历史对话加载操作：若 `isNewTurnStart=true`，说明本步开启了新一轮对话（`turnIndex`、`turnPrompt`），`why` 必须紧扣本轮新提问展开，不要误写成上一轮步骤的直接延续；若 `nextStepContext.isNewTurnStart=true`，说明本轮探索在此收束、下一步将进入下一轮新对话，`nextStepUsage` 须明确标出轮次切换而不要硬造跨轮代码接线；严禁把干活模型读取历史对话记录/会话日志/对话 JSON 的上下文加载动作当成目标项目源码来分析。",
    "7. edit / write（改代码/新建文件）步骤必须直接依据 editDiffSummary 与 diffStats 解释真实增删：why 讲清改前的问题或缺少的能力，说明为何要动这一刀；whatFound 先用一句话亮明核心改动结论和增删规模（如「在 config.py 新增空值校验与异常提示，共 +8 / -2 行」）；codeExplanation 必填 1~4 条，按改动 hunk 的新旧行号逐处释义，每条讲清「改前旧逻辑/删除了什么 → 新增或替换了什么 → 为什么这样改与边界影响」。格式如 `L122–135（修复批量配置缺字段崩溃）：删掉直接下标取值的脆弱写法，新增 matrix 字段缺失校验并抛出 ConfigError，避免配置不完整时静默报错`。禁止只写「修改了函数 X」，也不要重复粘贴整段 Diff。",
    "8. bash（测试/构建/校验命令）步骤必须依据 commandVerification 区分「复现失败、编译或类型报错、回归验证通过」：whatFound 点明通过/失败数量，并用 failureLocations 中的 file:line 给出关键报错定位；通过时说明本次修改经过哪项检查，失败时指出应回到哪个文件行号排查，让开发者看清先复现失败、再查看代码改动、后确认验证通过的完整过程。",
    "9. delegate（委派子任务）步骤用大白话说明「把什么子任务派给了哪个子 Agent/模型 → 子任务当前状态与涉及/修改了哪些文件」，codeExplanation 返回 []，严禁复述加密字符串或冗长原始 prompt。",
    input.skillInstructions?.slice(0, 8_000),
    `请用${langLabel}输出严格的 JSON 对象（不要输出额外 Markdown 或解释），字段如下：`,
    "- title: 12~28字，调用完成视角，用通俗中文点名具体文件/符号与最核心结论（禁止「扫描目录定位入口结构」这类空泛模板）",
    "- transitionLabel: 可选，2~6字，概括因果转向意图，例如「锁定入口」「核对接线」「定类区间」「排噪定干」「剖析实现」「核对契约」",
    "- why: 前期收敛动因（1~2句，约 30~95 字）。不要机械复述上步工具名！要串联 priorSteps 中最近 1~2 步已排除的噪音/锁定的线索，说明「前面怎么一步步收敛到这里 → 本步要核实哪个关键问题」；若 priorStep.isParallelWithCurrent 为 true，明确说明「与 #N 同轮并行发起，互证哪两头线索」",
    "- whatFound: 核心结论摘要（调用后视角）：用 `；` 分隔为 2~3 条通俗易懂的要点（总计 <= 280 字）。第 1 条直接用大白话亮明本步最核心的结论（文件/函数定位 + 决定后续走向的发现）；后续 1~2 条概括关键产出或「保留主干 vs 排除噪音」结果。具体逐段代码细节留给 codeExplanation 讲清楚，避免把 whatFound 挤成缩写黑话；summary 汇总步必须提炼成通俗中文总结，禁止倾倒原始 Markdown 表格或英文原文",
    "- codeExplanation: 字符串数组（针对所有 read_file / read_symbol / edit / write / inspect_dependencies 以及包含 editDiffSummary 的 git diff 命令步输出 1~4 条，每条 35~120 字；哪怕是只有几行的 __init__.py 也要用 1 条说清它定义了什么；纯 list_files / get_repo_overview / find_symbol / summary 等非读代码步直接返回空数组 []）。按行号区间逐段用大白话解读「模型这一步实际读到的代码或看到的 Git Diff 增删内容在干什么」，格式如 `L261–294（计算两个版本的性能差值）：取出前两个待对比版本（代码称 variant，如 View 与 Compose 或改动前后两个构建），先汇总卡顿成因再算出两者帧耗时差值……`。要求：每读到一个新函数或关键配置字段，都要讲清它是干嘛用的，禁止只报函数名说「涵盖 XXX」",
    "- nextStepUsage: 怎么指引到下一步（1~2 条要点，用 `；` 分隔，总计 <= 210 字）。若存在 nextStepContext：① 先亮明本步哪行具体代码/导入/委派或排噪结果锁定了下一步目标（优先引用 nextStepContext.bridgeClues）；② 再解释为何下一步 #" + (nextStepNo ?? "N") + " 选了该工具/目标（如文件行数大先搜符号定行号、同轮并行互证、或排掉 tests/ 后直奔核心类定义）；仅当下一步代码真实消费了本步某符号或遗漏片段外关键符号时才顺带点名。若暂无下一步，指出顺着当前代码最值得追的 1~2 个下游符号。禁止输出 usedSymbolsFromCurrentRange、bridgeClues 等内部字段名",
    "- discardedHypothesis: 仅记录真实的代码/文件/目录排噪或被证伪的技术假设（如排除了 runs/ 历史产物 capture_entry.py、tests/ 下 7 个 Test*/_Fake* 替身、case12.py 单场景脚本等），写清「排除了什么 + 为什么排除」（30~110字）；若本步无真实技术排除，直接返回空字符串 \"\"。严禁写「排除了需提交代码修复/保持只读边界」等任务元提示",
    "- pitfalls: 字符串数组（0~3 条，每条 18~65 字），宁缺毋滥！仅当当前局部代码确实存在影响理解或改动的具体风险（如字段可选/空值语义、读取截断未覆盖关键分支、隐式默认值、状态冲突、破坏性接口变更）时才写；纯目录扫描/全景概览/简单符号搜索若无真实代码坑，直接返回空数组 []。严禁写「依赖图已截断」或空泛告警",
    "- focusHint: 指明左侧代码视图或 VS Code 中值得查看的具体函数/代码行，并结合实际发现提示右侧探索图线索",
    "- architectureNote: 结合静态依赖与局部职责说明当前文件在主调用链中的角色（若为搜索步，请以主干核心文件而非测试文件为主语）",
    "- 若 userPayload.dossier 包含 currentPhase / subGoals / openHypotheses / coverageGaps，请让 why 与 whatFound 主动呼应当前阶段目标与待验证/已排除的假设",
    "- socraticQuestion: 抛给开发者1个贴近当前局部代码的因果/实现思考题",
    "- socraticHint: 该思考题的提示答案"
  ].filter(Boolean).join("\n");

  const userPayload = {
    task: input.task,
    dossier: input.dossier,
    ...buildStepPayloadObject(input)
  };

  const verifyCtx = buildStepVerifyContext(input, fallback);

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

  // Stream incremental JSON fields to the UI while the narrator model is generating.
  let streamBuf = "";
  let lastEmitAt = 0;
  let lastPatchJson = "";
  const handleStreamDelta = onPartialNote
    ? (delta: string) => {
        streamBuf += delta;
        const now = Date.now();
        if (now - lastEmitAt < 220) return;
        lastEmitAt = now;
        const patch = extractPartialNarratorFields(streamBuf);
        if (!patch) return;
        const serialized = JSON.stringify(patch);
        if (serialized !== lastPatchJson) {
          lastPatchJson = serialized;
          onPartialNote(patch);
        }
      }
    : undefined;

  try {
    const first = await requestNarratorWithMeta(config, baseMessages, signal, handleStreamDelta);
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

    const nextStepStub = input.nextStepContext
      ? {
          index: input.nextStepContext.stepIndex,
          actionKind: input.nextStepContext.actionKind,
          toolName: input.nextStepContext.toolName,
          primaryFile: input.nextStepContext.primaryFile
        }
      : undefined;
    const auditLang = config.language === "en" ? "en" : "zh";
    const applyLocalSanitizer = (candidate: NarratorNote): NarratorNote =>
      candidate.source === "llm"
        ? sanitizeNarratorNoteDeterministic(candidate, verifyCtx.currentStep!, nextStepStub, auditLang)
        : candidate;
    const runQualityAudit = (candidate: NarratorNote): QualityAuditIssue[] =>
      candidate.source === "llm"
        ? auditNarratorNote(candidate, verifyCtx.currentStep!, nextStepStub, auditLang).filter(
            (issue) => issue.code !== "outdated_rule_version"
          )
        : [];
    const highQualityCount = (list: readonly QualityAuditIssue[]) =>
      list.filter((i) => i.severity === "high").length;

    let note = applyLocalSanitizer(parseNarratorJson(first.text, fallback, config.model));
    let report: GroundingReport | undefined =
      note.source === "llm" ? verifyNarratorNote(note, verifyCtx) : undefined;
    let qualityIssues = runQualityAudit(note);
    const highCount = (r?: GroundingReport) =>
      r ? r.issues.filter((i) => i.severity === "high").length : 0;

    const needsRepair =
      !signal?.aborted &&
      (note.source !== "llm" || highCount(report) > 0 || highQualityCount(qualityIssues) > 0);

    if (needsRepair) {
      const feedbackParts: string[] = [];
      if (note.source !== "llm") {
        feedbackParts.push(
          "Your previous output was not a valid JSON object matching the schema. Output strictly one valid JSON object with fields: title, transitionLabel, why, whatFound, codeExplanation, nextStepUsage, discardedHypothesis, pitfalls, focusHint, architectureNote, socraticQuestion, socraticHint."
        );
      } else {
        if (highCount(report) > 0) feedbackParts.push(formatRepairFeedback(report!));
        if (highQualityCount(qualityIssues) > 0) {
          feedbackParts.push(formatQualityRepairFeedback(qualityIssues));
        }
      }
      const feedback = feedbackParts.filter(Boolean).join("\n\n");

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
          const repairedNote = applyLocalSanitizer(parseNarratorJson(repairedMeta.text, fallback, config.model));
          if (repairedNote.source === "llm") {
            const repairedReport = verifyNarratorNote(repairedNote, verifyCtx);
            const repairedQuality = runQualityAudit(repairedNote);
            const prevHighTotal = highCount(report) + highQualityCount(qualityIssues);
            const nextHighTotal = highCount(repairedReport) + highQualityCount(repairedQuality);
            if (note.source !== "llm" || nextHighTotal <= prevHighTotal) {
              note = repairedNote;
              qualityIssues = repairedQuality;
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

/**
 * Pack 2–4 contiguous exploration steps into ONE LLM narration call to slash
 * repeated system/tool prompt overhead and improve cross-step causal flow.
 * Every returned step still passes deterministic sanitization + AST grounding
 * + quality audit; any individual step missing or failing high-severity checks
 * falls back selectively to single-step generation without wasting the rest.
 */
export async function generateLlmNarratorNoteBatch(
  inputs: readonly NarratorInput[],
  config: NarratorLlmConfig,
  signal?: AbortSignal
): Promise<Map<number, NarratorNote>> {
  const results = new Map<number, NarratorNote>();
  if (inputs.length === 0) return results;
  if (inputs.length === 1) {
    results.set(inputs[0].stepIndex, await generateLlmNarratorNote(inputs[0], config, signal));
    return results;
  }
  const fallbacks = new Map<number, NarratorNote>();
  for (const input of inputs) {
    fallbacks.set(input.stepIndex, generateHeuristicNarratorNote(input));
  }
  if (!config.enabled || (!config.customTransport && (!config.baseUrl.trim() || !config.model.trim()))) {
    return fallbacks;
  }

  const langLabel = config.language === "en" ? "English" : "简体中文";
  const auditLang = config.language === "en" ? "en" : "zh";
  const stepNumbers = inputs.map((i) => i.stepIndex + 1);
  const systemPrompt = [
    "你是 ThoughtTour 的「批量步骤精讲模型（Batch Narrator Plugin）」。你将一次性为连续的 " + inputs.length + " 个探索步骤生成高质量导览解说，用**大白话、少黑话**讲透每一步的前期收敛动因、核心结论、代码释义与下一步承接。",
    "写作硬约束：",
    "1. 严禁把 rawReasoning 中的元提示吐槽（如 The task is vague、working memory checkpoint、只读边界）、[Loop Guard: ...] 或文件头注释搬进解说。",
    "2. 首次出现的项目专有类/函数/术语及业务缩写（如 EventBus、AdbRunner、variant、protocol、pp、absMs、pct、INCOMPLETE、cv）必须当场用括号或白话解释清楚；禁止电报黑话（算主 Δ、串联落盘、按需挂载、末段涵盖、截窗滤空、降级体、早退返）和裸内部检索分值（如 ppr=0.7576，改用「图谱相关度靠前」）。",
    "3. 下一步若是目录/模块全景扫描（actionKind=glob），按目录或模块视角描述承接，禁止误写成单文件跳转；严格使用 nextStepContext.stepNumber（1-based 步号）。",
    "4. 每条 read/edit/write 以及包含 editDiffSummary 的 git diff 步骤必须给出 1~4 条通俗中文的 codeExplanation（按行号分段解释代码或 Diff 增删在干什么）；纯 glob/grep/summary 步的 codeExplanation 返回空数组 []；summary 步严禁把原始 Markdown 表格或 ## 标题塞进 whatFound。",
    "5. discardedHypothesis 仅记录真实的代码/目录/测试排噪，无真实排除请返回空字符串 \"\"；pitfalls 宁缺毋滥，无真实代码风险返回 []。",
    "6. edit / write（改代码/新建文件）步骤必须依据 editDiffSummary 与 diffStats：why 说明改前问题或缺少的能力；whatFound 一句话给出核心改动结论与 +增 / -删 行数；codeExplanation 必填 1~4 条，按 hunk 行号逐处讲清「旧逻辑或删除内容 → 新增/替换内容 → 修改原因与边界影响」，禁止只说「修改了函数 X」或重复倾倒 Diff。",
    "7. bash（测试/构建/校验命令）步骤必须依据 commandVerification 区分复现失败、编译/类型报错与回归验证通过；whatFound 点明通过/失败数量，并引用 failureLocations 的关键 file:line，让开发者看清失败复现、代码修改和结果验证之间的关系。",
    "8. delegate（委派子任务）步骤用大白话说明「把什么子任务派给了哪个子 Agent/模型 → 子任务当前状态与涉及/修改了哪些文件」，codeExplanation 返回 []，严禁复述加密字符串或冗长原始 prompt。",
    inputs[0].skillInstructions?.slice(0, 4_000),
    `请用${langLabel}严格返回一个 JSON 对象：{"notes": [ ... ]}，数组必须包含且仅包含以下 stepNumber：${stepNumbers.join(", ")}。`,
    "每个元素必须包含：stepNumber（整数，对应输入里的 stepNumber）、title、transitionLabel、why、whatFound、codeExplanation（字符串数组）、nextStepUsage、discardedHypothesis、pitfalls（字符串数组）、focusHint、architectureNote、socraticQuestion、socraticHint。"
  ].filter(Boolean).join("\n");

  const previewLimit = inputs.length >= 3 ? 2200 : 3000;
  const userPayload = {
    task: inputs[0].task,
    dossier: inputs[0].dossier,
    steps: inputs.map((inp) => buildStepPayloadObject(inp, previewLimit))
  };

  try {
    const meta = await requestNarratorWithMeta(
      config,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(userPayload) }
      ],
      signal
    );

    const parsedRoot = meta.text ? extractJsonObject(meta.text) : null;
    const rawNotes = parsedRoot && Array.isArray(parsedRoot.notes) ? parsedRoot.notes : [];
    const byStepNo = new Map<number, Record<string, unknown>>();
    for (const entry of rawNotes) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const num = Number(obj.stepNumber ?? obj.stepIndex);
      if (Number.isSafeInteger(num)) byStepNo.set(num, obj);
    }

    const needSingleFallback: NarratorInput[] = [];
    let verifiedCount = 0;
    let totalScore = 0;

    for (const input of inputs) {
      const fallback = fallbacks.get(input.stepIndex)!;
      const rawObj = byStepNo.get(input.stepIndex + 1);
      if (!rawObj) {
        needSingleFallback.push(input);
        continue;
      }
      const verifyCtx = buildStepVerifyContext(input, fallback);
      const nextStepStub = input.nextStepContext
        ? {
            index: input.nextStepContext.stepIndex,
            actionKind: input.nextStepContext.actionKind,
            toolName: input.nextStepContext.toolName,
            primaryFile: input.nextStepContext.primaryFile
          }
        : undefined;
      const parsed = parseNarratorObject(rawObj, fallback, config.model);
      if (parsed.source !== "llm") {
        needSingleFallback.push(input);
        continue;
      }
      const sanitized = sanitizeNarratorNoteDeterministic(parsed, verifyCtx.currentStep!, nextStepStub, auditLang);
      const report = verifyNarratorNote(sanitized, verifyCtx);
      const quality = auditNarratorNote(sanitized, verifyCtx.currentStep!, nextStepStub, auditLang).filter(
        (issue) => issue.code !== "outdated_rule_version" && issue.severity === "high"
      );
      const highGrounding = report.issues.filter((i) => i.severity === "high").length;

      if (highGrounding > 0 || quality.length > 0) {
        needSingleFallback.push(input);
        continue;
      }
      verifiedCount += 1;
      totalScore += report.score;
      results.set(input.stepIndex, { ...sanitized, grounding: report });
    }

    config.onTelemetry?.({
      id: randomUUID(),
      role: "narrator_step",
      model: config.model,
      apiStyle: config.apiStyle,
      timestamp: new Date().toISOString(),
      latencyMs: meta.latencyMs,
      ttftMs: meta.ttftMs,
      promptTokens: meta.usage.promptTokens,
      cachedTokens: meta.usage.cachedTokens,
      completionTokens: meta.usage.completionTokens,
      reasoningTokens: meta.usage.reasoningTokens,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: verifiedCount === 0,
      groundingScore: verifiedCount > 0 ? totalScore / verifiedCount : undefined,
      status: verifiedCount > 0 ? "ok" : "fallback"
    });

    // Only selectively retry missing or failing steps individually.
    for (const retryInput of needSingleFallback) {
      if (signal?.aborted) {
        results.set(retryInput.stepIndex, fallbacks.get(retryInput.stepIndex)!);
        continue;
      }
      results.set(retryInput.stepIndex, await generateLlmNarratorNote(retryInput, config, signal));
    }

    return results;
  } catch {
    // On batch transport error, fall back to heuristic for aborted or single-step retries otherwise.
    for (const input of inputs) {
      if (signal?.aborted) {
        results.set(input.stepIndex, fallbacks.get(input.stepIndex)!);
      } else {
        results.set(input.stepIndex, await generateLlmNarratorNote(input, config, signal));
      }
    }
    return results;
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
    signal?: AbortSignal,
    onPartialNote?: (patch: NarratorPartialPatch) => void
  ): Promise<NarratorNote> {
    return generateLlmNarratorNote(input, config, signal, onPartialNote);
  }

  async narrateBatchWithLlm(
    inputs: readonly NarratorInput[],
    config: NarratorLlmConfig,
    signal?: AbortSignal
  ): Promise<Map<number, NarratorNote>> {
    return generateLlmNarratorNoteBatch(inputs, config, signal);
  }
}
