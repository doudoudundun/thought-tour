import { computeBlastRadius } from "@thought-tour/code-graph";
import type {
  CodeGraph,
  DiscoveredFileSignal,
  FocusRange,
  NarratorNote,
  SessionDossier,
  SearchHit,
  StepActionKind,
  StepPhase,
  SymbolKind
} from "@thought-tour/shared";

export interface NarratorSymbolRef {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface NarratorNextStepContext {
  stepIndex: number;
  actionKind: StepActionKind;
  toolName?: string;
  toolSummary: string;
  primaryFile?: string;
  focusRange?: FocusRange;
  usedSymbolsFromCurrentRange: NarratorSymbolRef[];
  referencedSymbolsOutsideRange: NarratorSymbolRef[];
  symbolCallEdges?: string[];
  previewExcerpt?: string;
}

export interface NarratorDossierContext {
  goal: string;
  summary: string;
  currentPhase?: {
    title: string;
    startStep: number;
    endStep: number;
    summary: string;
  };
  subGoals?: Array<{ title: string; status: string }>;
  openHypotheses?: string[];
  coverageGaps?: string[];
}

export interface NarratorInput {
  task: string;
  stepIndex: number;
  phase: StepPhase;
  actionKind: StepActionKind;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolSummary: string;
  toolOutputPreview?: string;
  rawReasoning: string;
  assistantText?: string;
  targetFiles: string[];
  primaryFile?: string;
  focusRange?: FocusRange;
  searchHits?: SearchHit[];
  discoveredFiles?: DiscoveredFileSignal[];
  transitionLabel?: string;
  graph?: CodeGraph | null;
  priorStepSummaries?: string[];
  skillInstructions?: string;
  dossier?: NarratorDossierContext;
  language?: "zh" | "en";
  definedSymbols?: NarratorSymbolRef[];
  nextStepContext?: NarratorNextStepContext;
  repoMemories?: string[];
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .split(/(?<=[。！？.!?\n])\s*/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
}

function extractIntentSnippet(rawReasoning: string): string | null {
  const sentences = splitSentences(rawReasoning);
  if (sentences.length === 0) return null;

  const intentCue =
    /(?:^|\s)(?:为了|先|需要|想要|检查|查找|定位|确认|看看|理解|验证|排查|梳理|let me|let's|first|we need|i need|to understand|check|find|inspect|look at|verify|trace)/i;
  const hit = sentences.find((s) => intentCue.test(s));
  const chosen = hit ?? sentences[0];
  return chosen.length > 180 ? `${chosen.slice(0, 177)}...` : chosen;
}

export function extractPivotOrDiscarded(rawReasoning: string): string | undefined {
  const sentences = splitSentences(rawReasoning);
  const pivotCue =
    /(?:但是|不过|换个思路|排除|不是这里|不对|其实|实际上|wait|actually|instead|however|not here|wrong|pivot|rather than)/i;
  const hit = sentences.find((s) => pivotCue.test(s));
  if (!hit) return undefined;
  return hit.length > 160 ? `${hit.slice(0, 157)}...` : hit;
}

function summarizeFileContext(
  graph: CodeGraph | null | undefined,
  primaryFile?: string
): {
  architectureNote?: string;
  downstreamCount: number;
  upstreamCount: number;
  isEntry: boolean;
  pageRank: number;
} {
  if (!graph || !primaryFile) {
    return { downstreamCount: 0, upstreamCount: 0, isEntry: false, pageRank: 0 };
  }
  const node = graph.nodes.find((n) => n.id === primaryFile);
  if (!node) {
    return { downstreamCount: 0, upstreamCount: 0, isEntry: false, pageRank: 0 };
  }
  const blast = computeBlastRadius(graph, primaryFile, 3);
  const parts: string[] = [
    `所属模块「${node.moduleId}」`,
    node.isEntryPoint ? "属于项目关键入口文件" : `PageRank 核心度 ${(node.pageRank * 100).toFixed(0)}%`,
    `被 ${blast.directDownstream.length} 个文件直接引用（3层波及 ${blast.downstream.length} 个下游文件）`,
    `自身依赖 ${blast.upstream.length} 个上游文件`
  ];
  return {
    architectureNote: parts.join(" · "),
    downstreamCount: blast.downstream.length,
    upstreamCount: blast.upstream.length,
    isEntry: node.isEntryPoint,
    pageRank: node.pageRank
  };
}

/** Summarize multiline directory scan output into module counts and sample entry files. */
function summarizeGlobOutput(toolOutputPreview?: string): string | undefined {
  if (!toolOutputPreview?.trim()) return undefined;
  const files = toolOutputPreview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "No files in the scanned graph");
  if (files.length === 0) return undefined;
  if (files.length <= 6) {
    return `共扫描到 ${files.length} 个文件（${files.join("、")}）。`;
  }
  const counts = new Map<string, number>();
  for (const file of files) {
    const parts = file.split("/").filter(Boolean);
    const group =
      parts.length >= 3 && (parts[0] === "apps" || parts[0] === "packages")
        ? `${parts[0]}/${parts[1]}`
        : parts.length >= 2
          ? parts[0]
          : "根目录";
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const topGroups = ranked
    .slice(0, 4)
    .map(([group, count]) => `${group} (${count})`)
    .join("、");
  const samples = files.slice(0, 3).join("、");
  return `共扫描到 ${files.length} 个文件，分布在 ${topGroups}${ranked.length > 4 ? " 等目录" : ""}（含 ${samples} 等）。`;
}

export function generateHeuristicNarratorNote(input: NarratorInput): NarratorNote {
  const {
    stepIndex,
    actionKind,
    toolSummary,
    toolOutputPreview,
    rawReasoning,
    primaryFile,
    focusRange,
    searchHits,
    graph
  } = input;

  const intentFromCot = extractIntentSnippet(rawReasoning);
  const discardedHypothesis = extractPivotOrDiscarded(rawReasoning);
  const fileCtx = summarizeFileContext(graph, primaryFile);
  const stepNo = stepIndex + 1;
  const isContinuation = stepIndex > 0;

  let title = `步骤 ${stepNo}：${toolSummary}`;
  let why = "";
  let whatFound = "";
  let focusHint: string | undefined;
  let socraticQuestion: string | undefined;
  let socraticHint: string | undefined;
  let transitionLabel = "整理思路";

  switch (actionKind) {
    case "glob": {
      transitionLabel = "定位入口";
      title = `步骤 ${stepNo}：扫描目录定位入口结构`;
      why =
        intentFromCot ??
        (isContinuation
          ? "承接上一步线索，进一步扫描局部目录边界并定位入口文件。"
          : "在阅读具体实现之前，先从目录与入口文件建立项目全局地图，避免直接扎进细节分支迷路。");
      whatFound = summarizeGlobOutput(toolOutputPreview) ?? toolSummary;
      focusHint = primaryFile
        ? `在右侧探索图中从候选文件 ${primaryFile} 开始追踪。`
        : "在左侧代码视图的文件列表中查看入口文件与核心目录。";
      socraticQuestion = "如果现在要加一个功能，你觉得请求或命令会从哪个文件进入？";
      socraticHint = `在左侧代码视图查看入口文件（${graph?.entryPoints.slice(0, 3).join("、") || primaryFile || "主入口"}），留意它如何把输入传给其他模块。`;
      break;
    }

    case "grep": {
      transitionLabel = "搜索线索";
      const pattern =
        typeof input.toolArgs?.pattern === "string"
          ? input.toolArgs.pattern
          : typeof input.toolArgs?.query === "string" ? input.toolArgs.query : undefined;
      title = pattern
        ? `步骤 ${stepNo}：全库搜索「${pattern}」定位关联点`
        : `步骤 ${stepNo}：全库检索关键符号与调用点`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接上一步结果，检索${pattern ? `「${pattern}」` : "关键符号"}定位关联调用点。`
          : `通过关键标识符${pattern ? `「${pattern}」` : ""}快速跨模块定位所有声明与引用位置，缩小阅读范围。`);
      const hitCount = searchHits?.length ?? 0;
      whatFound =
        hitCount > 0
          ? `在 ${hitCount} 处位置发现匹配（如 ${searchHits!
              .slice(0, 3)
              .map((h) => `${h.file}${h.line ? `:${h.line}` : ""}`)
              .join("、")}）。`
          : toolOutputPreview?.slice(0, 180) || toolSummary;
      focusHint = primaryFile
        ? `右侧探索图展示优先候选。在左侧代码视图查看 ${primaryFile}${focusRange ? ` 第 ${focusRange.startLine} 行附近` : ""}。`
        : "本次搜索没有定位到候选文件，可以换一个具体符号继续检索。";
      socraticQuestion = "搜索命中多个文件时，你会先点开定义处还是调用方？为什么？";
      socraticHint = "先看核心被依赖文件（PageRank 较高节点）理解契约，再沿调用链看外层封装更不容易迷失。";
      break;
    }

    case "read": {
      transitionLabel = "精读实现";
      const rangeText = focusRange
        ? `第 ${focusRange.startLine}–${focusRange.endLine} 行`
        : "核心片段";
      title = primaryFile
        ? `步骤 ${stepNo}：精读 ${primaryFile}（${rangeText}）`
        : `步骤 ${stepNo}：深入阅读核心代码实现`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接上一步线索，精读 ${primaryFile ?? "目标文件"}（${rangeText}）核对具体实现。`
          : `已经定位到关键文件 ${primaryFile ?? ""}，这一步需要核对它的接口定义、状态流转与外部依赖边界。`);
      whatFound =
        toolOutputPreview?.trim()
          ? `读入并提取上下文：${toolOutputPreview.replace(/\s+/g, " ").slice(0, 180)}`
          : `已读取 ${primaryFile ?? "目标文件"} 的 ${rangeText}。`;
      focusHint = focusRange
        ? `在左侧代码视图阅读 ${rangeText}${focusRange.symbolName ? `（符号 ${focusRange.symbolName}）` : ""}。`
        : `重点关注该文件中的导出函数与对外调用关系。`;
      socraticQuestion =
        fileCtx.downstreamCount > 0
          ? `如果修改 ${primaryFile} 的返回值结构，${fileCtx.downstreamCount} 个下游文件会受到什么影响？`
          : `这段逻辑在当前模块中承担的是「数据获取」「业务编排」还是「状态输出」职责？`;
      socraticHint =
        fileCtx.downstreamCount > 0
          ? "可以先检查它的导出函数签名与调用方入参假设，确保向后兼容或同步修改全部下游调用点。"
          : "观察它的 import（上游依赖）与 export（对外契约）即可快速判断层级定位。";
      break;
    }

    case "deps": {
      transitionLabel = "追踪依赖";
      title = `步骤 ${stepNo}：追踪${primaryFile ? ` ${primaryFile} 的` : ""}直接依赖`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接上一步结果，核对${primaryFile ? ` ${primaryFile} 的` : "当前文件的"}上下游依赖与波及面。`
          : "核对当前文件依赖哪些模块，以及哪些调用方会受到改动影响。");
      whatFound = toolOutputPreview?.slice(0, 180) || toolSummary;
      focusHint = primaryFile ? "在右侧探索图查看当前文件和这一步发现的直接依赖线索。" : undefined;
      break;
    }

    case "edit":
    case "write": {
      transitionLabel = "修改代码";
      title = primaryFile
        ? `步骤 ${stepNo}：推演并修改 ${primaryFile}`
        : `步骤 ${stepNo}：执行或推演代码改动`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接前面确认的契约边界，推进 ${primaryFile ?? "目标文件"} 的改动方案。`
          : `在确认调用链和契约边界后，在 ${primaryFile ?? "目标文件"} 落地改动，优先保证依赖方不出现契约断裂。`);
      whatFound = toolOutputPreview?.slice(0, 180) || toolSummary;
      focusHint = focusRange
        ? `聚焦变更区间第 ${focusRange.startLine}–${focusRange.endLine} 行，确认与上游/下游接口一致。`
        : "确认变更后是否需要同步更新上游测试或下游调用方。";
      socraticQuestion = `完成这处改动后，你最应该先验证哪条调用链来确认没有引发回归？`;
      socraticHint =
        fileCtx.downstreamCount > 0
          ? `优先核对 ${fileCtx.downstreamCount} 个下游引用者的行为。`
          : "运行该模块对应的单元测试或入口冒烟测试即可验证。";
      break;
    }

    case "bash": {
      transitionLabel = "检查结果";
      title = `步骤 ${stepNo}：执行命令验证或排查状态`;
      why =
        intentFromCot ??
        (isContinuation
          ? "承接上一步发现，执行命令直接验证状态或差异。"
          : "通过构建、测试或运行探针命令验证前面的推断，避免仅靠静态阅读产生认知偏差。");
      whatFound = toolOutputPreview?.slice(0, 180) || toolSummary;
      focusHint = "结合命令输出确认前面阅读路径上的假设是否成立。";
      socraticQuestion = "如果这条命令报错，我们应该回退到前几步的哪个节点重新检查？";
      socraticHint = "顺着报错堆栈的文件路径，在左侧代码视图回看对应行。";
      break;
    }

    default: {
      if (input.toolName?.toLowerCase() === "propose_edit") transitionLabel = "拟定改动";
      title = `步骤 ${stepNo}：推理分析与路线规划`;
      why =
        intentFromCot ??
        (isContinuation
          ? "基于上一步拿到的结果收敛判断，规划下一步或总结结论。"
          : "模型正在整合前面收集的证据，决定下一步该沿着哪条依赖边继续深入或收敛结论。");
      whatFound =
        input.assistantText?.slice(0, 180) ||
        toolOutputPreview?.slice(0, 180) ||
        toolSummary;
      focusHint = primaryFile
        ? `在左侧代码视图查看 ${primaryFile}，对照右侧探索图回顾之前的线索。`
        : "在右侧探索图回顾已经发现的线索，判断下一步要核对哪个文件。";
      socraticQuestion = "基于目前收集到的证据，你预测模型下一步会查看哪个模块？";
      socraticHint = "可以点击「下一步 →」对照你的直觉和模型真实搜索路线的差异。";
      break;
    }
  }

  const pitfalls: string[] = [];
  let nextStepUsage: string | undefined;
  const next = input.nextStepContext;
  if (next) {
    const formatSymbols = (symbols: NarratorSymbolRef[], limit: number) =>
      symbols.slice(0, limit).map((symbol) => `${symbol.name} (L${symbol.startLine})`).join("、");
    const nextLabel = `#${next.stepIndex + 1}（${next.primaryFile || next.toolSummary}）`;
    const used = formatSymbols(next.usedSymbolsFromCurrentRange, 6);
    const outside = formatSymbols(next.referencedSymbolsOutsideRange, 6);
    if (used) {
      nextStepUsage = `${nextLabel} 用到了本步片段中的 ${used}。`;
      if (outside) nextStepUsage += `这一步还引入或引用了同一文件当前片段之外的 ${outside}。`;
    } else if (outside) {
      nextStepUsage = `${nextLabel} 尚未直接使用本步片段中的符号，已引入或引用同一文件当前片段之外的 ${outside}。`;
    } else if (next.primaryFile) {
      nextStepUsage = `承接本步，#${next.stepIndex + 1} 转到 ${next.primaryFile}（${next.toolName || next.actionKind}）。`;
    }
    if (outside && focusRange) {
      pitfalls.push(`本步只查看了 L${focusRange.startLine}–${focusRange.endLine}，#${next.stepIndex + 1} 已引用同一文件尚未读到的 ${formatSymbols(next.referencedSymbolsOutsideRange, 4)}。`);
    }
  }
  const lineCount = graph?.nodes.find((node) => node.id === primaryFile)?.lineCount;
  if (fileCtx.downstreamCount >= 10) {
    pitfalls.push(`修改字段名、可选性或语义会影响 ${fileCtx.downstreamCount} 个下游文件，需同步核对契约定义和所有调用方。`);
  } else if (actionKind === "read" && focusRange && input.definedSymbols?.length
    && (focusRange.startLine > 1 || (lineCount ?? 0) > focusRange.endLine)) {
    pitfalls.push(`本步只检查了第 ${focusRange.startLine}–${focusRange.endLine} 行，下结论前需核对该范围之外的定义。`);
  }
  if (graph?.truncated) pitfalls.push("静态工作区依赖图已截断，下游影响文件数可能不完整。");
  if ((actionKind === "edit" || actionKind === "write") && fileCtx.downstreamCount > 0) {
    pitfalls.push(`定稿前核对直接调用方与相关测试，当前依赖图中共有 ${fileCtx.downstreamCount} 个下游文件。`);
  }

  return {
    source: "heuristic",
    status: "ready",
    title,
    transitionLabel,
    why,
    whatFound,
    focusHint,
    architectureNote: fileCtx.architectureNote,
    discardedHypothesis,
    socraticQuestion,
    socraticHint,
    nextStepUsage,
    pitfalls: pitfalls.length ? pitfalls.slice(0, 3) : undefined
  };
}
