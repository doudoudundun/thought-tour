import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  ENGLISH_COT_LEAK_RE,
  META_REASONING_RE,
  NARRATOR_RULE_VERSION,
  RAW_MARKDOWN_DUMP_RE,
  extractStepEditDiff,
  hasChineseText,
  isInvalidDiscardedHypothesis,
  isNoisePath,
  resolveStepCommandVerification,
  type CodeGraph,
  type DiscoveredFileSignal,
  type FocusRange,
  type NarratorNote,
  type SearchHit,
  type StepActionKind,
  type StepCommandVerification,
  type StepDelegation,
  type StepDiffHunk,
  type StepEditDiff,
  type StepPhase,
  type SubagentRunStatus,
  type SymbolKind
} from "@thought-tour/shared";

export interface NarratorSymbolRef {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface NarratorRelatedSymbolDef {
  name: string;
  kind: SymbolKind;
  file: string;
  startLine: number;
  signature?: string;
}

export interface NarratorPriorStepContext {
  stepIndex: number;
  actionKind: StepActionKind;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolSummary: string;
  primaryFile?: string;
  focusRange?: FocusRange;
  topFiles?: string[];
  topSymbols?: string[];
  whatFound?: string;
  discardedHypothesis?: string;
  isParallelWithCurrent?: boolean;
  /** True when the previous step belonged to an earlier conversation turn. */
  isFromPreviousTurn?: boolean;
  turnIndex?: number;
}

export interface NarratorNextStepContext {
  stepIndex: number;
  actionKind: StepActionKind;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolSummary: string;
  primaryFile?: string;
  focusRange?: FocusRange;
  usedSymbolsFromCurrentRange: NarratorSymbolRef[];
  referencedSymbolsOutsideRange: NarratorSymbolRef[];
  symbolCallEdges?: string[];
  bridgeClues?: string[];
  isParallelWithCurrent?: boolean;
  /** True when the next step starts a brand-new conversation turn. */
  isNewTurnStart?: boolean;
  nextTurnIndex?: number;
  nextTurnPrompt?: string;
  nextReasoningHint?: string;
  targetFileLineCount?: number;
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
  primaryFileLineCount?: number;
  focusRange?: FocusRange;
  searchHits?: SearchHit[];
  discoveredFiles?: DiscoveredFileSignal[];
  editDiff?: StepEditDiff;
  commandVerification?: StepCommandVerification;
  delegation?: StepDelegation;
  transitionLabel?: string;
  graph?: CodeGraph | null;
  priorStep?: NarratorPriorStepContext;
  priorStepSummaries?: string[];
  skillInstructions?: string;
  dossier?: NarratorDossierContext;
  language?: "zh" | "en";
  definedSymbols?: NarratorSymbolRef[];
  relatedSymbolDefs?: NarratorRelatedSymbolDef[];
  nextStepContext?: NarratorNextStepContext;
  repoMemories?: string[];
  /** 1-based conversation turn number this step belongs to. */
  turnIndex?: number;
  /** Concise prompt for this conversation turn. */
  turnPrompt?: string;
  /** True when this step is the first step of a new conversation turn (> 1). */
  isNewTurnStart?: boolean;
}

const LOOP_GUARD_RE = /\[Loop Guard:[^\]]*\]\s*/g;
const CHECKPOINT_RE = /\[Working Memory Checkpoint[^\]]*\]\s*/g;
const BUDGET_NOTICE_RE = /\[Budget Notice:[^\]]*\]\s*/g;

/** Strip meta-checkpoint / tool-notice chatter and keep concrete technical reasoning lines. */
export function cleanReasoningText(raw?: string, maxLen = 400): string | undefined {
  if (!raw) return undefined;
  const kept = splitSentences(raw).filter(
    (s) => !META_REASONING_RE.test(s) && !GENERIC_EN_FILLER_RE.test(s)
  );
  if (!kept.length) return undefined;
  return clip(kept.join(" "), maxLen);
}

/** Detect non-technical meta-prompt boilerplate or raw English CoT masquerading as a discarded code hypothesis. */
export function isMetaOnlyDiscardedHypothesis(
  text?: string,
  language: "zh" | "en" = "zh"
): boolean {
  return isInvalidDiscardedHypothesis(text, language);
}

const GENERIC_EN_FILLER_RE =
  /^(?:let me|let's|i'?ll|first,?\s*let me|now let'?s|next,?\s*let me)\s+(?:look at|check|see|inspect|read|explore|understand|get|list)\s+(?:the\s+)?(?:repo(?:sitory)?\s+overview|core\s+modules?\s+list|modules?|files?|code|structure|directory|this|it)\b[^a-z0-9_/.-]*$/i;

const CODE_CALL_STOPWORDS = new Set([
  "if", "else", "elif", "for", "while", "return", "def", "class", "import", "from", "as",
  "try", "except", "finally", "with", "yield", "raise", "pass", "break", "continue", "lambda",
  "None", "True", "False", "self", "cls", "super", "print", "len", "str", "int", "float",
  "dict", "list", "set", "tuple", "bool", "range", "enumerate", "isinstance", "getattr",
  "setattr", "hasattr", "open", "type", "object", "Exception", "ValueError", "TypeError",
  "KeyError", "RuntimeError", "Path", "Optional", "List", "Dict", "Tuple", "Any", "Union",
  "function", "const", "let", "var", "export", "default", "async", "await", "new", "this",
  "throw", "catch", "switch", "case", "typeof", "instanceof", "interface", "enum", "public",
  "private", "protected", "readonly", "string", "number", "boolean", "void", "null", "undefined",
  "Promise", "Array", "Record", "Map", "Set", "Error", "JSON", "Math", "Object", "String", "Number",
  "get", "put", "pop", "add", "run", "keys", "items", "values", "append", "extend", "update",
  "format", "join", "split", "strip", "replace", "read", "write", "close", "sleep", "clear", "copy"
]);

/** Remove internal runtime notices (Loop Guard / Budget Notice / Checkpoint tags) from text shown to users. */
export function stripInternalToolNotices(text?: string): string {
  if (!text) return "";
  return text
    .replace(LOOP_GUARD_RE, "")
    .replace(CHECKPOINT_RE, "")
    .replace(BUDGET_NOTICE_RE, "")
    .replace(/^\s*\n+/g, "")
    .trim();
}

function basename(path?: string): string {
  if (!path) return "";
  const clean = path.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function stringArg(args: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function clip(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function splitSentences(text: string): string[] {
  return stripInternalToolNotices(text)
    .replace(/\r/g, "")
    .split(/(?<=[。！？.!?\n])\s*/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
}

function extractIntentSnippet(rawReasoning: string, language?: "zh" | "en"): string | null {
  const sentences = splitSentences(rawReasoning).filter(
    (s) => !META_REASONING_RE.test(s) && !GENERIC_EN_FILLER_RE.test(s)
  );
  if (sentences.length === 0) return null;

  const candidates = language === "en" ? sentences : sentences.filter((s) => hasChineseText(s));
  if (candidates.length === 0) return null;

  const intentCue =
    /(?:^|\s)(?:为了|先|需要|想要|检查|查找|定位|确认|看看|理解|验证|排查|梳理|顺着|接下来|所以|因为|let me|let's|first|we need|i need|to understand|check|find|inspect|look at|verify|trace)/i;
  const hit = candidates.find((s) => intentCue.test(s));
  const chosen = hit ?? candidates[0];
  return chosen.length > 160 ? `${chosen.slice(0, 157)}...` : chosen;
}

export function extractPivotOrDiscarded(
  rawReasoning: string,
  language: "zh" | "en" = "zh"
): string | undefined {
  const sentences = splitSentences(rawReasoning).filter(
    (s) => !META_REASONING_RE.test(s) && !GENERIC_EN_FILLER_RE.test(s) && !ENGLISH_COT_LEAK_RE.test(s)
  );
  const candidates = language === "en" ? sentences : sentences.filter((s) => hasChineseText(s));
  const pivotCue =
    /(?:但是|不过|换个思路|排除|不是这里|不对|其实|实际上|wait|actually|instead|however|not here|wrong|pivot|rather than)/i;
  const hit = candidates.find(
    (s) => pivotCue.test(s) && !isInvalidDiscardedHypothesis(s, language)
  );
  if (!hit) return undefined;
  return hit.length > 150 ? `${hit.slice(0, 147)}...` : hit;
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

function symbolKindLabel(kind?: SymbolKind): string {
  switch (kind) {
    case "class":
      return "类";
    case "interface":
      return "接口";
    case "type":
      return "类型";
    case "function":
      return "函数";
    case "method":
      return "方法";
    case "const":
      return "常量";
    default:
      return "符号";
  }
}

function describePriorLead(priorStep?: NarratorPriorStepContext): string | undefined {
  if (!priorStep) return undefined;
  const prevNo = `#${priorStep.stepIndex + 1}`;
  const tool = priorStep.toolName;
  const query = stringArg(priorStep.toolArgs, "name", "symbol", "pattern", "query");
  const dir = stringArg(priorStep.toolArgs, "path", "module");

  if (tool === "get_repo_overview") {
    return dir ? `${prevNo} 盘点了模块「${dir}」的结构` : `${prevNo} 盘点了项目模块全景`;
  }
  if (tool === "list_files" || priorStep.actionKind === "glob") {
    return dir ? `${prevNo} 展开 ${dir}/ 目录定位到候选源码` : `${prevNo} 扫描目录定位了入口范围`;
  }
  if (tool === "pack_context") {
    const top = priorStep.topFiles?.find((f) => !isNoisePath(f)) ?? priorStep.topFiles?.[0];
    return top
      ? `${prevNo} 图排序筛出了主干文件 ${basename(top)}`
      : `${prevNo} 按语义与依赖图召回了候选文件`;
  }
  if (priorStep.actionKind === "grep") {
    const coreFile = priorStep.topFiles?.find((f) => !isNoisePath(f)) ?? priorStep.primaryFile;
    if (query && coreFile) return `${prevNo} 搜「${clip(query, 28)}」锁定到 ${basename(coreFile)}`;
    if (query) return `${prevNo} 搜索了「${clip(query, 28)}」`;
    return `${prevNo} 检索到关键调用线索`;
  }
  if (priorStep.actionKind === "read" && priorStep.primaryFile) {
    const sym = priorStep.focusRange?.symbolName ?? priorStep.topSymbols?.[0];
    return sym
      ? `${prevNo} 读 ${basename(priorStep.primaryFile)} 时看到 ${sym}`
      : `${prevNo} 读完 ${basename(priorStep.primaryFile)} 获取了局部上下文`;
  }
  if (priorStep.actionKind === "deps" && priorStep.primaryFile) {
    return `${prevNo} 核对了 ${basename(priorStep.primaryFile)} 的上下游依赖`;
  }
  return undefined;
}

/** Summarize `get_repo_overview` structured output instead of treating prose lines as file paths. */
function summarizeRepoOverview(
  cleanPreview: string,
  mod: string | undefined,
  nextStepContext?: NarratorNextStepContext
): { titleSuffix: string; whatFound: string } {
  const repoMatch = /^Repository:\s*([^\s(]+)\s*\((\d+)\s+indexed files,\s*(\d+)\s+modules?\)/im.exec(cleanPreview);
  const overviewMatch = /^Overview:\s*(.+)$/im.exec(cleanPreview);

  const modules: Array<{ name: string; count: number; desc?: string }> = [];
  const modLineRe = /^\s*-\s+([^\s(:]+)\s+\((\d+)\s+files?\)(?::\s*(.+))?$/gm;
  for (const m of cleanPreview.matchAll(modLineRe)) {
    modules.push({
      name: m[1].trim(),
      count: Number(m[2]),
      desc: m[3]?.trim()
    });
  }

  const points: string[] = [];
  if (mod) {
    const fileLines = cleanPreview
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/.test(l))
      .slice(0, 4);
    points.push(`聚焦模块「${mod}」的局部文件与导出符号分布`);
    if (fileLines.length) {
      points.push(`包含核心文件 ${fileLines.map((l) => l.split(/\s+/)[0]).join("、")}`);
    }
    return {
      titleSuffix: `盘点模块「${mod}」文件与接口结构`,
      whatFound: points.join("；")
    };
  }

  if (repoMatch) {
    points.push(`项目 ${repoMatch[1]} 共索引 ${repoMatch[2]} 个文件、${repoMatch[3]} 个模块`);
  }
  if (overviewMatch) {
    const firstClause = overviewMatch[1].split(/[。！？]/u)[0]?.trim() || overviewMatch[1];
    points.push(`核心定位：${clip(firstClause, 68)}`);
  }
  if (modules.length > 0) {
    const coreMods = modules
      .filter((m) => !isNoisePath(`${m.name}/`))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const shown = (coreMods.length ? coreMods : [...modules].sort((a, b) => b.count - a.count))
      .slice(0, 4)
      .map((m) => `${m.name} (${m.count} 文件)`)
      .join("、");
    points.push(`核心模块分布：${shown}`);
  }
  if (nextStepContext?.primaryFile) {
    points.push(`据此下一步 #${nextStepContext.stepIndex + 1} 聚焦 ${nextStepContext.primaryFile}`);
  } else if (nextStepContext?.toolName === "list_files") {
    points.push(`据此下一步 #${nextStepContext.stepIndex + 1} 展开核心源码目录排查入口`);
  }

  const titleSuffix = repoMatch
    ? `盘点 ${repoMatch[1]} 模块全景（${repoMatch[3]} 个模块）`
    : "盘点项目模块全景与核心入口";

  return {
    titleSuffix,
    whatFound: points.length ? points.join("；") : "获取了仓库分层与核心模块全景。"
  };
}

/** Summarize multiline directory scan output (`list_files`) into module counts and entry focus. */
function summarizeGlobOutput(
  cleanPreview?: string,
  nextStepContext?: NarratorNextStepContext
): string | undefined {
  if (!cleanPreview?.trim()) return undefined;
  const files = cleanPreview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "No files in the scanned graph");
  if (files.length === 0) return undefined;

  const entryLike = files.filter((file) =>
    /(?:^|\/)(?:main|index|app|server|cli|orchestrator|runner|entry|pipeline|extension|types)\.[^/]+$/i.test(file)
  );
  const nextFocus =
    nextStepContext?.primaryFile && files.some((f) => f === nextStepContext.primaryFile)
      ? `；从中锁定 ${nextStepContext.primaryFile} 作为下一步精读目标`
      : entryLike.length > 0
        ? `；核心入口候选为 ${entryLike.slice(0, 3).map(basename).join("、")}`
        : "";

  if (files.length <= 6) {
    return `共扫描到 ${files.length} 个文件（${files.join("、")}）${nextFocus}。`;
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
  const samples = (entryLike.length ? entryLike : files).slice(0, 3).join("、");
  return `共扫描到 ${files.length} 个文件，分布在 ${topGroups}${ranked.length > 4 ? " 等目录" : ""}（含 ${samples} 等）${nextFocus}。`;
}

/** Summarize `pack_context` PPR-ranked context pack with explicit signal-vs-noise filtering. */
function summarizePackContext(
  cleanPreview: string,
  query: string | undefined,
  searchHits: SearchHit[] | undefined,
  nextStepContext?: NarratorNextStepContext
): { titleSuffix: string; whatFound: string } {
  const rankedFiles: string[] = [];
  const rankedSymbols: string[] = [];

  let currentSectionIsNoise = false;
  for (const line of cleanPreview.split(/\r?\n/)) {
    const header = /^##\s+([^\s[]+)\s*(?:\[[^\]]+\])?\s*\(([^)]*)\)/.exec(line);
    if (header) {
      const file = header[1].trim();
      currentSectionIsNoise = isNoisePath(file);
      if (file && !rankedFiles.includes(file)) rankedFiles.push(file);
      continue;
    }
    if (currentSectionIsNoise) continue;
    const symMatch = /^\s*-\s+L\d+(?:-\d+)?\s+\[(?:class|function|method|interface|type)\]\s+(?:export\s+)?(?:class|def|function|interface)?\s*([A-Za-z_][A-Za-z0-9_.]*)/.exec(line);
    if (symMatch) {
      const sym = symMatch[1].trim();
      if (sym && sym !== "export" && !/^(?:_?Fake|Test)[A-Z]/.test(sym) && !rankedSymbols.includes(sym) && rankedSymbols.length < 4) {
        rankedSymbols.push(sym);
      }
    }
  }
  if (rankedFiles.length === 0 && searchHits?.length) {
    for (const hit of searchHits) {
      if (hit.file && !rankedFiles.includes(hit.file)) rankedFiles.push(hit.file);
    }
  }

  const coreFiles = rankedFiles.filter((f) => !isNoisePath(f));
  const noiseFiles = rankedFiles.filter((f) => isNoisePath(f));
  const shortQuery = query ? clip(query, 34) : "核心语义线索";
  const points: string[] = [];

  if (rankedFiles.length > 0) {
    const coreSample = (coreFiles.length ? coreFiles : rankedFiles).slice(0, 3).join("、");
    points.push(`围绕「${shortQuery}」按依赖图排序召回 ${rankedFiles.length} 个候选文件，主干集中在 ${coreSample}`);
  } else {
    points.push(`围绕「${shortQuery}」完成了依赖图上下文排序`);
  }

  if (rankedSymbols.length > 0) {
    points.push(`提取到关键符号骨架：${rankedSymbols.join("、")}`);
  }
  if (coreFiles.length > 0 && noiseFiles.length > 0) {
    points.push(
      `识别并排除了 ${noiseFiles.length} 个外围测试/历史脚本（如 ${basename(noiseFiles[0])}），主干模块更符合当前意图`
    );
  }
  if (nextStepContext?.primaryFile) {
    points.push(`下一步 #${nextStepContext.stepIndex + 1} 转入精读 ${nextStepContext.primaryFile}`);
  }

  return {
    titleSuffix: coreFiles.length
      ? `语义图排序锁定 ${basename(coreFiles[0])} 等 ${coreFiles.length} 个主干文件`
      : `语义图排序检索「${clip(shortQuery, 20)}」`,
    whatFound: points.join("；")
  };
}

/** Summarize `find_symbol` / `find_references` / `search_code` hits with core-vs-test causal filtering. */
function summarizeSearchHits(
  toolName: string | undefined,
  query: string | undefined,
  searchHits: SearchHit[] | undefined,
  cleanPreview: string,
  nextStepContext?: NarratorNextStepContext
): { titleSuffix: string; whatFound: string } {
  const hits: Array<{ file: string; line?: number; preview?: string }> = [];
  if (searchHits?.length) {
    for (const h of searchHits) {
      if (h.file) hits.push({ file: h.file, line: h.line, preview: h.preview });
    }
  } else if (cleanPreview) {
    for (const line of cleanPreview.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_@./-]+\.[A-Za-z0-9]+):(\d+)(?:-\d+)?\s*(.*)$/.exec(line.trim());
      if (m) hits.push({ file: m[1], line: Number(m[2]), preview: m[3]?.trim() });
    }
  }

  const fmt = (h: { file: string; line?: number }) => `${h.file}${h.line ? `:${h.line}` : ""}`;
  const coreHits = hits.filter((h) => !isNoisePath(h.file));
  const noiseHits = hits.filter((h) => isNoisePath(h.file));
  const queryTag = query ? `「${clip(query, 28)}」` : "关键符号";

  let titleSuffix: string;
  if (toolName === "find_symbol") {
    titleSuffix = coreHits[0]
      ? `搜符号${queryTag}锁定 ${basename(coreHits[0].file)}:${coreHits[0].line ?? ""}`.replace(/:$/, "")
      : `搜索符号${queryTag}定位核心定义`;
  } else if (toolName === "find_references") {
    titleSuffix = `追踪${queryTag}的 ${hits.length || ""} 处调用点`.replace(/\s+/g, " ").trim();
  } else {
    titleSuffix = query ? `搜索${queryTag}定位关联实现` : "全库检索关键符号与调用点";
  }

  if (hits.length === 0) {
    return {
      titleSuffix,
      whatFound: query
        ? `搜索${queryTag}未直接命中匹配，需换关键词或改从入口文件追踪。`
        : clip(cleanPreview, 160) || "本次搜索未命中直接结果。"
    };
  }

  const points: string[] = [];
  if (coreHits.length > 0 && noiseHits.length > 0) {
    const coreSample = coreHits.slice(0, 3).map(fmt).join("、");
    const noiseSample = noiseHits.slice(0, 2).map(fmt).join("、");
    points.push(`搜索${queryTag}在 ${hits.length} 处位置发现匹配：主干代码在 ${coreSample}`);
    points.push(
      `另有 ${noiseHits.length} 处属于测试/历史脚本（如 ${noiseSample}），排除外围干扰后，${fmt(coreHits[0])} 更符合追踪核心实现的意图`
    );
  } else {
    const sample = hits.slice(0, 3).map(fmt).join("、");
    points.push(`搜索${queryTag}在 ${hits.length} 处位置发现匹配（如 ${sample}）`);
    if (coreHits.length > 1) {
      const uniqueFiles = [...new Set(coreHits.map((h) => basename(h.file)))];
      if (uniqueFiles.length > 1) {
        points.push(`跨 ${uniqueFiles.length} 个源码文件分布，优先从 ${fmt(coreHits[0])} 核对主干定义`);
      }
    }
  }

  if (nextStepContext?.primaryFile && hits.some((h) => h.file === nextStepContext.primaryFile)) {
    points.push(`下一步 #${nextStepContext.stepIndex + 1} 直接切入 ${nextStepContext.primaryFile} 细看实现`);
  }

  return { titleSuffix, whatFound: points.join("；") };
}

/** Extract concise docstring / symbol / call-flow summary from a local code excerpt without raw shebang dumps. */
function extractCodeExcerptInsights(
  cleanPreview: string,
  definedSymbols: readonly NarratorSymbolRef[] | undefined,
  graph: CodeGraph | null | undefined
): {
  symbols: Array<{ name: string; kind?: SymbolKind; line?: number; nested?: boolean; calls?: string[] }>;
  docstring?: string;
  keyCalls: string[];
  meaningfulLine?: string;
} {
  const rawLines = cleanPreview.split(/\r?\n/);
  const strippedLines: Array<{ lineNo?: number; text: string }> = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed || /^\/\/\s*Symbol:/i.test(trimmed)) continue;
    const m = /^(\d+):\s?(.*)$/.exec(trimmed);
    if (m) {
      strippedLines.push({ lineNo: Number(m[1]), text: m[2] });
    } else {
      strippedLines.push({ text: raw });
    }
  }

  const symbols: Array<{ name: string; kind?: SymbolKind; line?: number; nested?: boolean; calls?: string[] }> = [];
  const seenSyms = new Set<string>();
  const addSym = (name: string, kind?: SymbolKind, line?: number, nested?: boolean) => {
    if (!name || seenSyms.has(name)) return;
    seenSyms.add(name);
    symbols.push({ name, kind, line, nested });
  };

  for (const sym of definedSymbols ?? []) {
    addSym(sym.name, sym.kind, sym.startLine, false);
  }

  if (symbols.length < 4) {
    const declRe =
      /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:(class|interface|type|enum|function|def|func|struct)\s+)([A-Za-z_][A-Za-z0-9_]*)/;
    for (const item of strippedLines) {
      const indent = item.text.length - item.text.trimStart().length;
      const m = declRe.exec(item.text.trimStart());
      if (!m) continue;
      const kw = m[1];
      const name = m[2];
      if (name.startsWith("__") && name.endsWith("__") && name !== "__init__") continue;
      const kind: SymbolKind | undefined =
        kw === "class" || kw === "struct"
          ? "class"
          : kw === "interface"
            ? "interface"
            : kw === "type" || kw === "enum"
              ? "type"
              : kw === "def" || kw === "function" || kw === "func"
                  ? "function"
                  : undefined;
      // Treat deeply indented Python/JS inner helpers (e.g. `def metric()` inside `def compare()`) as nested.
      const isNested = indent >= 4 && kw === "def";
      addSym(name, kind, item.lineNo, isNested);
      if (symbols.length >= 6) break;
    }
  }

  // Extract first concise docstring line (Python """...""" or JSDoc /** ... */)
  let docstring: string | undefined;
  const joinedCode = strippedLines.map((l) => l.text).join("\n");
  const pyDoc = /(?:"""|''')([\s\S]{3,320}?)(?:"""|''')/.exec(joinedCode);
  if (pyDoc) {
    const firstLine = pyDoc[1]
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 3 && !/^(?:用法|usage|example|args|returns|param)[:：]?$/i.test(l));
    if (firstLine) docstring = clip(firstLine.replace(/[。.]$/, ""), 64);
  }
  if (!docstring) {
    const jsDoc = /\/\*\*([\s\S]{3,320}?)\*\//.exec(joinedCode);
    if (jsDoc) {
      const firstLine = jsDoc[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\*?\s*/, "").trim())
        .find((l) => l.length >= 3 && !l.startsWith("@"));
      if (firstLine) docstring = clip(firstLine.replace(/[。.]$/, ""), 64);
    }
  }

  // Detect key local function/class calls or cross-module symbol references inside the read snippet
  const knownGraphSymbols = new Set<string>();
  for (const node of graph?.nodes ?? []) {
    for (const s of node.symbols) {
      if (s.name.length >= 3) knownGraphSymbols.add(s.name);
    }
  }

  const callRe = /\b([A-Za-z_][A-Za-z0-9_]{2,40})\s*\(/g;
  const extractCallsFromLines = (lines: Array<{ lineNo?: number; text: string }>, excludeNames: Set<string>, limit = 4): string[] => {
    const out: string[] = [];
    const seen = new Set<string>(excludeNames);
    for (const item of lines) {
      const line = item.text.trim();
      if (!line || line.startsWith("#") || line.startsWith("//") || line.startsWith("*")) continue;
      for (const m of line.matchAll(callRe)) {
        const ident = m[1];
        if (CODE_CALL_STOPWORDS.has(ident) || seen.has(ident)) continue;
        const isStrong =
          knownGraphSymbols.has(ident) ||
          /^[A-Z][A-Za-z0-9_]{2,}$/.test(ident) ||
          /^[a-z]+_[a-z][a-z0-9_]*$/.test(ident);
        if (!isStrong) continue;
        seen.add(ident);
        out.push(ident);
        if (out.length >= limit) return out;
      }
    }
    return out;
  };

  const keyCalls = extractCallsFromLines(strippedLines, seenSyms, 4);

  // Attach per-symbol body calls so heuristic codeExplanation reflects what each block actually does.
  for (let idx = 0; idx < symbols.length; idx++) {
    const sym = symbols[idx];
    const startIdx = sym.line !== undefined
      ? strippedLines.findIndex((l) => l.lineNo !== undefined && l.lineNo >= sym.line!)
      : -1;
    if (startIdx < 0) continue;
    const nextLine = symbols[idx + 1]?.line;
    const endIdx = nextLine !== undefined
      ? strippedLines.findIndex((l, i) => i > startIdx && l.lineNo !== undefined && l.lineNo >= nextLine)
      : -1;
    const slice = strippedLines.slice(startIdx + 1, endIdx > startIdx ? endIdx : startIdx + 28);
    sym.calls = extractCallsFromLines(slice, new Set([sym.name]), 3);
  }

  // Fallback meaningful non-boilerplate line (skip shebang, encoding, pure imports, CLI usage banners)
  const meaningfulLine = strippedLines
    .map((l) => l.text.trim())
    .find(
      (line) =>
        line.length >= 12 &&
        !line.startsWith("#!") &&
        !/^#.*coding[:=]/i.test(line) &&
        !/^(?:import\s|from\s+\S+\s+import\s|package\s|using\s|#include\s)/.test(line) &&
        !/^(?:"""|'''|\/\*|\*\/|\*|用法|python\s+\S+)/i.test(line)
    );

  return { symbols, docstring, keyCalls, meaningfulLine };
}

function describeGlobNextStep(next: NarratorNextStepContext): string {
  const nextNo = next.stepIndex + 1;
  const mod = stringArg(next.toolArgs, "module");
  const dir = stringArg(next.toolArgs, "path");
  if (next.toolName === "get_repo_overview") {
    return mod
      ? `随后在 #${nextNo} 回看模块「${mod}」的整体文件与接口分布`
      : `随后在 #${nextNo} 对照项目模块全景核实边界`;
  }
  return dir
    ? `随后在 #${nextNo} 展开「${dir}/」目录核对内部文件清单`
    : `随后在 #${nextNo} 扫描目录结构定位下一步入口`;
}

function summarizeReadCode(
  primaryFile: string | undefined,
  focusRange: FocusRange | undefined,
  definedSymbols: readonly NarratorSymbolRef[] | undefined,
  cleanPreview: string,
  graph: CodeGraph | null | undefined,
  nextStepContext?: NarratorNextStepContext,
  language: "zh" | "en" = "zh"
): { titleSuffix: string; whatFound: string; codeExplanation?: string[] } {
  const fileLabel = primaryFile ? basename(primaryFile) : "目标文件";
  const rangeText = focusRange ? `L${focusRange.startLine}–${focusRange.endLine}` : "当前片段";
  const insights = extractCodeExcerptInsights(cleanPreview, definedSymbols, graph);
  const topLevelSyms = insights.symbols.filter((s) => !s.nested);
  const primarySyms = topLevelSyms.length > 0 ? topLevelSyms : insights.symbols;
  const topSym = focusRange?.symbolName || primarySyms[0]?.name;
  const topSymKind = primarySyms.find((s) => s.name === topSym)?.kind ?? primarySyms[0]?.kind;

  // In Chinese mode, only inline a docstring when it contains Chinese or is a short clear phrase (never raw truncated English sentences).
  const safeDocstring =
    insights.docstring &&
    (language === "en" || hasChineseText(insights.docstring) || insights.docstring.length <= 28)
      ? insights.docstring
      : undefined;

  const titleSuffix = topSym
    ? `读 ${fileLabel}：核对 ${topSym} 实现（${rangeText}）`
    : primaryFile
      ? `读 ${primaryFile}（${rangeText}）`
      : "精读局部源码实现";

  const points: string[] = [];
  if (primarySyms.length > 0) {
    const symList = primarySyms
      .slice(0, 4)
      .map((s) => `${s.name}${s.line ? ` (L${s.line})` : ""}`)
      .join("、");
    points.push(`在 ${fileLabel}（${rangeText}）定位到${symbolKindLabel(topSymKind)} ${symList}`);
  } else if (focusRange?.symbolName) {
    points.push(`聚焦 ${fileLabel} 的 ${focusRange.symbolName}（${rangeText}）局部实现`);
  } else {
    points.push(`读入 ${fileLabel}（${rangeText}）局部实现`);
  }

  if (safeDocstring) {
    points.push(`模块/函数说明：${safeDocstring}`);
  }
  if (insights.keyCalls.length > 0) {
    points.push(`内部主要调用了 ${insights.keyCalls.join("、")} 协作处理`);
  } else if (!safeDocstring && insights.meaningfulLine) {
    points.push(`关键实现逻辑：${clip(insights.meaningfulLine, 88)}`);
  }

  if (nextStepContext?.bridgeClues?.length) {
    points.push(`关键接线：${clip(nextStepContext.bridgeClues[0], 110)}`);
  } else if (nextStepContext?.actionKind === "glob") {
    points.push(describeGlobNextStep(nextStepContext));
  } else if (nextStepContext?.primaryFile && nextStepContext.primaryFile !== primaryFile) {
    const used = nextStepContext.usedSymbolsFromCurrentRange.slice(0, 2).map((s) => s.name).join("、");
    points.push(
      used
        ? `其中的 ${used} 直接衔接下一步 #${nextStepContext.stepIndex + 1}（${basename(nextStepContext.primaryFile)}）`
        : `该段线索直接引出下一步 #${nextStepContext.stepIndex + 1}（${basename(nextStepContext.primaryFile)}）`
    );
  }

  const codeExplanation: string[] = [];
  for (const sym of primarySyms.slice(0, 3)) {
    const isContinued = Boolean(focusRange && sym.line !== undefined && sym.line < focusRange.startLine);
    const loc = isContinued
      ? `${rangeText}（续读 ${symbolKindLabel(sym.kind)} ${sym.name}，定义始于 L${sym.line}）`
      : `${sym.line ? `L${sym.line}` : rangeText}（${symbolKindLabel(sym.kind)} ${sym.name}）`;
    const bodyCalls = sym.calls?.length ? sym.calls : (sym.name === topSym ? insights.keyCalls.slice(0, 3) : []);
    const docPart = safeDocstring && sym.name === topSym ? `说明为「${safeDocstring}」；` : "";
    if (bodyCalls.length > 0) {
      codeExplanation.push(
        `${loc}：${docPart}内部调用 ${bodyCalls.join("、")} 完成本段处理逻辑（点「AI 精讲」可展开逐段业务拆解）。`
      );
    } else if (docPart) {
      codeExplanation.push(`${loc}：${docPart.replace(/；$/, "")}。`);
    } else {
      codeExplanation.push(
        `${loc}：承接当前文件这一区间的局部实现（点击行内符号或使用「AI 精讲」查看详细流程拆解）。`
      );
    }
  }
  const nestedSyms = insights.symbols.filter((s) => s.nested);
  if (nestedSyms.length > 0 && codeExplanation.length < 3) {
    codeExplanation.push(
      `片段内还包含内部辅助函数 ${nestedSyms.slice(0, 3).map((s) => `${s.name}${s.line ? ` (L${s.line})` : ""}`).join("、")}，用于拆解外层函数的局部子步骤。`
    );
  }
  if (codeExplanation.length === 0) {
    if (insights.keyCalls.length > 0) {
      codeExplanation.push(
        `${rangeText} 主要通过调用 ${insights.keyCalls.join("、")} 完成局部协作（点击行内名称可定位定义）。`
      );
    } else if (insights.meaningfulLine) {
      codeExplanation.push(`${rangeText} 核心语句集中在 ${clip(insights.meaningfulLine, 80)} 一带。`);
    }
  }

  return {
    titleSuffix,
    whatFound: points.join("；"),
    ...(codeExplanation.length ? { codeExplanation: codeExplanation.slice(0, 3) } : {})
  };
}

function summarizeFinalSummaryStep(
  summaryText: string,
  targetFiles: readonly string[],
  priorStepSummaries: readonly string[] | undefined,
  language: "zh" | "en" = "zh"
): string {
  const clean = stripInternalToolNotices(summaryText);
  const coreFiles = [...new Set(targetFiles.filter((f) => f && !isNoisePath(f)).map((f) => basename(f)))].slice(0, 5);
  const isRawMdOrForeign =
    !clean ||
    RAW_MARKDOWN_DUMP_RE.test(clean) ||
    (language !== "en" && !hasChineseText(clean.slice(0, 200)));

  if (!isRawMdOrForeign) {
    return clip(clean, 180);
  }

  // Extract structured section titles if present, without dumping raw Markdown syntax.
  const headings = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .map((l) => /^#{1,4}\s+(.+)$/.exec(l)?.[1]?.trim())
    .filter((h): h is string => typeof h === "string" && h.length > 0 && !/repository exploration summary/i.test(h))
    .slice(0, 3);

  const parts: string[] = [];
  if (coreFiles.length > 0) {
    parts.push(`已完成核心源码串联（涵盖 ${coreFiles.join("、")} 等关键文件），收束出端到端架构与调用链路`);
  } else {
    parts.push("已完成前面各阶段的源码核对，收束出整体架构分层与核心执行链路");
  }
  if (headings.length > 0 && language === "en") {
    parts.push(`Covers ${headings.join(", ")}`);
  } else if (priorStepSummaries?.length) {
    parts.push("完整分层表与模块职责可在下方展开「架构与探索总结」查看");
  } else {
    parts.push("完整总结与分层对照表可在下方展开查看");
  }
  return parts.join("；");
}

function declaredSymbols(lines: readonly { text: string }[]): string[] {
  const symbols: string[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    const declaration = /(?:^|\s)(?:async\s+)?(function|def|class|interface|type)\s+([A-Za-z_$][\w$]*)/.exec(text);
    if (declaration) {
      const kind = declaration[1] === "class" ? "类" : declaration[1] === "interface" || declaration[1] === "type" ? "类型" : "函数";
      symbols.push(`${declaration[2]} ${kind}`);
      continue;
    }
    const variable = /(?:^|\s)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(text) ??
      /^([A-Za-z_$][\w$]*)\s*=[^=]/.exec(text);
    if (variable) symbols.push(`${variable[1]} 变量`);
  }
  return [...new Set(symbols)].slice(0, 2);
}

function summarizeDiffLines(hunk: StepDiffHunk, kind: "add" | "del"): string {
  const lines = hunk.lines.filter((line) => line.kind === kind);
  const texts = lines.map((line) => line.text.trim()).filter(Boolean);
  const features = declaredSymbols(lines);
  const joined = texts.join("\n");
  if (/^(?:import\s|from\s.+\simport\s|export\s.+\sfrom\s|#include\s)/m.test(joined)) features.push("模块导入");
  if (/(?:if\s*\(|if\s+|assert\s|required|missing|not\s+in|hasOwn|undefined|null|None)/.test(joined)) {
    features.push(/required|missing|not\s+in|hasOwn|undefined|null|None/.test(joined) ? "空值或缺失字段校验" : "条件分支");
  }
  const errorNames = [...joined.matchAll(/(?:throw\s+new|raise)\s+([A-Za-z_$][\w$]*)/g)].map((match) => match[1]);
  if (/\b(?:throw|raise)\b/.test(joined)) {
    features.push(errorNames.length ? `${[...new Set(errorNames)].slice(0, 2).join("、")} 异常提示` : "异常提示");
  }
  if (/\breturn\b/.test(joined)) features.push("返回结果");
  if (features.length === 0 && texts.length > 0) {
    const assignment = texts
      .map((text) => /([A-Za-z_$][\w$]*)\s*[.:]?=/.exec(text)?.[1])
      .filter((name): name is string => Boolean(name));
    features.push(...new Set(assignment));
    if (features.length === 0) features.push(`${texts.length} 行局部实现`);
  }
  return [...new Set(features)].filter(Boolean).slice(0, 3).join("、");
}

function hunkRange(hunk: StepDiffHunk): string {
  const useNew = hunk.newLines > 0;
  const start = useNew ? hunk.newStart : hunk.oldStart;
  const count = useNew ? hunk.newLines : hunk.oldLines;
  if (start <= 0 || count <= 0) return "当前改动";
  const end = Math.max(start, start + count - 1);
  return start === end ? `L${start}` : `L${start}–${end}`;
}

function hunkSymbol(hunk: StepDiffHunk): string | undefined {
  const fromHeader = hunk.header &&
    /(?:function|def|class|interface|type)?\s*([A-Za-z_$][\w$]*)/.exec(hunk.header)?.[1];
  return fromHeader ?? declaredSymbols(hunk.lines.filter((line) => line.kind !== "context"))[0]?.replace(/ (?:函数|类|类型|变量)$/, "");
}

function explainEditDiff(diff: StepEditDiff): string[] {
  const explanations: string[] = [];
  for (const file of diff.files) {
    for (const hunk of file.hunks) {
      const removed = summarizeDiffLines(hunk, "del");
      const added = summarizeDiffLines(hunk, "add");
      const change = removed && added
        ? `删除旧的${removed}，替换为${added}`
        : added
          ? `新增${added}`
          : removed
            ? `移除旧的${removed}`
            : "调整这一代码块的局部实现";
      const addedText = hunk.lines.filter((line) => line.kind === "add").map((line) => line.text).join("\n");
      const reason = /required|missing|not\s+in|hasOwn|undefined|null|None|\b(?:throw|raise)\b/.test(addedText)
        ? "让缺失或无效输入尽早暴露，避免错误继续向后传播"
        : /\breturn\b/.test(addedText)
          ? "统一该分支的输出约定，便于调用方按新结果继续处理"
          : /^(?:import\s|from\s.+\simport\s)/m.test(addedText)
            ? "显式补齐所需依赖，避免运行时找不到对应实现"
            : file.changeKind === "create"
              ? "让新文件具备独立清晰的实现，便于后续维护和验证"
              : removed && !added
                ? "去掉不再适用的旧路径，减少重复或冲突处理"
                : "让该代码块按新的处理约定运行，并保留上下文中的既有衔接";
      const fileLabel = diff.files.length > 1 ? `${basename(file.filePath)} · ` : "";
      const symbol = hunkSymbol(hunk);
      explanations.push(`${hunkRange(hunk)}（${fileLabel}${symbol ?? "局部改动"}）：${change}；${reason}。`);
      if (explanations.length >= 4) return explanations;
    }
  }
  return explanations;
}

function editPurpose(diff: StepEditDiff): string {
  const added = diff.files.flatMap((file) => file.hunks.flatMap((hunk) =>
    hunk.lines.filter((line) => line.kind === "add").map((line) => line.text)
  )).join("\n");
  if (/required|missing|not\s+in|hasOwn|undefined|null|None|\b(?:throw|raise)\b/.test(added)) {
    return "补上输入校验与明确异常，避免无效数据继续执行";
  }
  if (/\breturn\b/.test(added)) return "调整分支处理与返回结果，让调用方获得一致输出";
  if (/^(?:import\s|from\s.+\simport\s)/m.test(added)) return "补齐实现依赖并接通后续处理";
  if (diff.files.every((file) => file.changeKind === "create")) return "形成独立的新实现，便于后续维护与验证";
  if (diff.files.every((file) => file.changeKind === "delete")) return "移除不再适用的旧实现，减少重复处理";
  return "替换需要调整的旧逻辑，并保持相邻代码的衔接";
}

function formatFailureLocation(location: NonNullable<StepCommandVerification["failureLocations"]>[number]): string {
  return `${location.file}${location.line ? `:${location.line}` : ""}${location.message ? `（${clip(location.message, 80)}）` : ""}`;
}

/** Encrypted/opaque blob signature (e.g. AES payloads starting with `gAAAAAB`). */
const ENCRYPTED_PREFIX_RE = /gAAAAA[A-Za-z0-9_=+/-]{12,}/g;
/** Raw JSON / JSONL dump lines emitted by delegation tools. */
const RAW_JSON_LINE_RE = /^\s*[{[][\s\S]*$|^\s*"[^"]{1,80}"\s*:/;

/** True for base64-looking tokens (long, no whitespace, real base64 alphabet with `+`/`/`/`=`). */
export function looksLikeOpaqueBlob(text: string | undefined): boolean {
  if (!text) return false;
  if (/gAAAAA[A-Za-z0-9_=+/-]{12,}/.test(text)) return true;
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 200) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return false;
  return /[/+=]/.test(compact);
}

/** Remove encrypted/base64 blobs from a delegate step's raw text while keeping line structure. */
export function stripDelegationBlobs(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(ENCRYPTED_PREFIX_RE, " ")
        .split(/\s+/)
        .map((token) => (looksLikeOpaqueBlob(token) ? "" : token))
        .filter(Boolean)
        .join(" ")
    )
    .join("\n");
}

function sanitizeDelegationProse(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  const kept: string[] = [];
  for (const line of stripInternalToolNotices(stripDelegationBlobs(raw)).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (RAW_JSON_LINE_RE.test(trimmed)) continue;
    if (RAW_MARKDOWN_DUMP_RE.test(trimmed)) continue;
    if (ENGLISH_COT_LEAK_RE.test(trimmed)) continue;
    kept.push(trimmed.replace(/\s+/g, " "));
    if (kept.join(" ").length >= maxLen) break;
  }
  return clip(kept.join(" "), maxLen);
}

/** Plain-Chinese status label for a delegated child run. */
export function delegationStatusLabel(status?: SubagentRunStatus): string {
  switch (status) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
    case "killed":
      return "已终止";
    default:
      return "状态待确认";
  }
}

export function generateHeuristicNarratorNote(input: NarratorInput): NarratorNote {
  const {
    stepIndex,
    actionKind,
    toolName,
    toolArgs,
    toolSummary,
    toolOutputPreview,
    rawReasoning,
    primaryFile,
    focusRange,
    searchHits,
    graph,
    priorStep,
    definedSymbols,
    nextStepContext,
    language
  } = input;

  const cleanPreview = stripInternalToolNotices(toolOutputPreview);
  const intentFromCot = extractIntentSnippet(rawReasoning, language);
  const discardedHypothesis = extractPivotOrDiscarded(rawReasoning, language);
  const fileCtx = summarizeFileContext(graph, primaryFile);
  const isNewTurnStart = Boolean(input.isNewTurnStart || priorStep?.isFromPreviousTurn);
  const priorLead = isNewTurnStart ? undefined : describePriorLead(priorStep);
  const stepNo = stepIndex + 1;
  const isContinuation = stepIndex > 0 && !isNewTurnStart;
  const turnNo = input.turnIndex ?? 1;
  const turnPromptLead = input.turnPrompt ? clip(input.turnPrompt, 54) : undefined;

  let title = `步骤 ${stepNo}：${toolSummary}`;
  let why = "";
  let whatFound = "";
  let codeExplanation: string[] | undefined;
  let focusHint: string | undefined;
  let socraticQuestion: string | undefined;
  let socraticHint: string | undefined;
  let transitionLabel = "整理思路";

  switch (actionKind) {
    case "glob": {
      if (toolName === "get_repo_overview") {
        const mod = stringArg(toolArgs, "module");
        transitionLabel = mod ? "模块概览" : "全景概览";
        const overview = summarizeRepoOverview(cleanPreview, mod, nextStepContext);
        title = `步骤 ${stepNo}：${overview.titleSuffix}`;
        why =
          intentFromCot ??
          (mod
            ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，下钻模块「${mod}」查看内部文件与核心接口。`
            : isContinuation
              ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，对照项目模块全景确认主干边界与入口位置。`
              : "先获取项目模块全景，快速识别主干目录与核心入口，避免盲目扎进边缘文件。");
        whatFound = overview.whatFound;
        focusHint = primaryFile
          ? `在右侧探索图中从核心模块入口 ${primaryFile} 开始追踪。`
          : "在左侧代码视图结合核心模块划分定位主入口文件。";
        socraticQuestion = "从模块分布看，核心业务主干与外围脚本/测试是如何切分的？";
        socraticHint = `先从核心目录或入口文件（${graph?.entryPoints.slice(0, 3).join("、") || "主入口"}）切入，避开 runs/tests 等外围噪音。`;
      } else {
        const dir = stringArg(toolArgs, "path");
        transitionLabel = "定位入口";
        title = dir
          ? `步骤 ${stepNo}：展开 ${dir}/ 目录锁定核心源码`
          : `步骤 ${stepNo}：扫描目录定位入口结构`;
        why =
          intentFromCot ??
          (isContinuation
            ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，展开${dir ? `「${dir}/」` : "局部"}目录筛出核心源码文件与入口。`
            : `先扫描${dir ? `「${dir}/」` : "工作区"}目录结构，识别主干源码与入口文件，再定向精读实现。`);
        whatFound = summarizeGlobOutput(cleanPreview, nextStepContext) ?? toolSummary;
        focusHint = primaryFile
          ? `在右侧探索图中从候选文件 ${primaryFile} 开始追踪。`
          : "在左侧代码视图的文件列表中查看入口文件与核心目录。";
        socraticQuestion = "如果现在要加一个功能，你觉得请求或命令会从哪个文件进入？";
        socraticHint = `在左侧代码视图查看入口文件（${graph?.entryPoints.slice(0, 3).join("、") || primaryFile || "主入口"}），留意它如何把输入传给其他模块。`;
      }
      break;
    }

    case "grep": {
      transitionLabel = toolName === "pack_context" ? "语义排序" : "搜索线索";
      const query = stringArg(toolArgs, "name", "symbol", "pattern", "query");

      if (toolName === "pack_context") {
        const packed = summarizePackContext(cleanPreview, query, searchHits, nextStepContext);
        title = `步骤 ${stepNo}：${packed.titleSuffix}`;
        why =
          intentFromCot ??
          (isContinuation
            ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，围绕${query ? `「${clip(query, 28)}」` : "核心主题"}按依赖图排序召回最相关的局部源码与符号骨架。`
            : `先按${query ? `「${clip(query, 28)}」` : "任务关键词"}结合依赖图排序定位高相关主干文件，过滤掉外围噪音。`);
        whatFound = packed.whatFound;
      } else {
        const searched = summarizeSearchHits(toolName, query, searchHits, cleanPreview, nextStepContext);
        title = `步骤 ${stepNo}：${searched.titleSuffix}`;
        why =
          intentFromCot ??
          (isContinuation
            ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，搜索${query ? `「${clip(query, 28)}」` : "关键符号"}以定位主干实现与真实调用点。`
            : `通过搜索${query ? `「${clip(query, 28)}」` : "关键标识符"}跨模块定位声明与引用，筛出最符合意图的核心实现。`);
        whatFound = searched.whatFound;
      }

      focusHint = primaryFile
        ? `右侧探索图展示优先候选。在左侧代码视图查看 ${primaryFile}${focusRange ? ` 第 ${focusRange.startLine} 行附近` : ""}。`
        : "本次搜索没有定位到候选文件，建议换更贴近实现的关键词继续排查。";
      socraticQuestion = query
        ? `搜索「${clip(query, 24)}」的命中中，哪一处是真正的主干定义，哪些只是测试或外围调用？`
        : "从搜索结果中，你怎么判断哪一个匹配最贴近主干实现？";
      socraticHint = "优先看核心源码包下的类/函数定义，排除 tests/ 与历史脚本中的包装调用。";
      break;
    }

    case "read": {
      transitionLabel = "精读实现";
      const rangeText = focusRange
        ? `第 ${focusRange.startLine}–${focusRange.endLine} 行`
        : "核心实现";
      const readSummary = summarizeReadCode(
        primaryFile,
        focusRange,
        definedSymbols,
        cleanPreview,
        graph,
        nextStepContext,
        language
      );
      title = `步骤 ${stepNo}：${readSummary.titleSuffix}`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，打开 ${primaryFile ?? "目标文件"}${focusRange?.symbolName ? ` 的 ${focusRange.symbolName}` : ""}（${rangeText}），核对其核心接口与具体实现。`
          : `已经定位到关键文件 ${primaryFile ?? ""}，打开${rangeText}核对它的核心接口定义与内部实现逻辑。`);
      whatFound = readSummary.whatFound;
      codeExplanation = readSummary.codeExplanation;
      focusHint = focusRange
        ? `在左侧代码视图阅读 ${rangeText}${focusRange.symbolName ? `（符号 ${focusRange.symbolName}）` : ""}。`
        : "重点关注该文件中的核心接口定义与内部调用链。";
      socraticQuestion =
        fileCtx.downstreamCount > 0
          ? `这段局部实现被 ${fileCtx.downstreamCount} 个下游文件依赖，它的核心输入输出契约是什么？`
          : "这段局部逻辑在当前模块中承担的是「入口解析」「流程编排」还是「底层执行」职责？";
      socraticHint =
        fileCtx.downstreamCount > 0
          ? "留意它的导出函数/类签名及被调用方式，理解上下游如何通过该接口协作。"
          : "对照它导入的上游模块与调用的核心对象即可快速判断它在流程中的位置。";
      break;
    }

    case "deps": {
      transitionLabel = "追踪依赖";
      title = `步骤 ${stepNo}：追踪${primaryFile ? ` ${basename(primaryFile)} 的` : ""}上下游依赖`;
      why =
        intentFromCot ??
        (isContinuation
          ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，核对${primaryFile ? ` ${primaryFile} 的` : "当前文件的"}上下游调用关系与依赖边界。`
          : "核对当前文件依赖哪些上游模块，以及被哪些下游调用方消费。");
      whatFound = clip(cleanPreview, 180) || toolSummary;
      focusHint = primaryFile ? "在右侧探索图查看当前文件和这一步发现的直接依赖线索。" : undefined;
      break;
    }

    case "edit":
    case "write": {
      const editDiff = input.editDiff ?? extractStepEditDiff(input);
      const changedFiles = editDiff?.files ?? [];
      const targetNames = changedFiles.length
        ? [...new Set(changedFiles.map((file) => basename(file.filePath)))]
        : [...new Set([primaryFile, ...input.targetFiles].filter((file): file is string => Boolean(file)).map(basename))];
      const targetLabel = targetNames.length
        ? `${targetNames.slice(0, 2).join("、")}${targetNames.length > 2 ? ` 等 ${targetNames.length} 个文件` : ""}`
        : "目标文件";
      const changeKind = changedFiles[0]?.changeKind ?? (actionKind === "write" ? "create" : "modify");
      const verb = changeKind === "create" ? "新建" : changeKind === "delete" ? "删除" : changeKind === "rename" ? "重命名并修改" : "修改";
      transitionLabel = changeKind === "create" ? "新建文件" : "修改代码";
      title = `步骤 ${stepNo}：${verb} ${targetLabel}${editDiff ? `（+${editDiff.totalAdditions} / -${editDiff.totalDeletions} 行）` : ""}`;
      const purpose = editDiff ? editPurpose(editDiff) : "完成目标文件的代码调整";
      why = intentFromCot ?? (changeKind === "create"
        ? `当前任务还缺少独立实现，因此新建 ${targetLabel}，${purpose}。`
        : `${isContinuation ? "承接前面已确认的问题与调用关系" : "前面已定位到需要调整的旧逻辑"}，本步${verb} ${targetLabel}，${purpose}。`);
      whatFound = editDiff
        ? `${verb} ${targetLabel}，${purpose}，共 +${editDiff.totalAdditions} / -${editDiff.totalDeletions} 行；下方按行号说明每处旧逻辑与新增处理。`
        : `已完成 ${targetLabel} 的${verb}操作；当前工具结果没有可逐行展开的差异，需要打开文件核对实际改动。`;
      codeExplanation = editDiff ? explainEditDiff(editDiff) : [];
      if (codeExplanation.length === 0) {
        codeExplanation = [
          `${targetLabel}：本步已执行${verb}操作，但缺少可逐行解析的差异；请结合变更后的文件确认增删内容及其对相邻分支的影响。`
        ];
      }
      const firstHunk = changedFiles[0]?.hunks[0];
      focusHint = firstHunk
        ? `在左侧代码视图查看 ${changedFiles[0].filePath} 的 ${hunkRange(firstHunk)}，对照删除的旧处理与新增实现。`
        : focusRange
          ? `聚焦变更区间第 ${focusRange.startLine}–${focusRange.endLine} 行，确认与上游/下游接口一致。`
          : "打开变更后的文件核对实际增删，并确认是否需要同步更新调用方与测试。";
      socraticQuestion = "完成这处改动后，你最应该先验证哪条调用链来确认没有引发回归？";
      socraticHint =
        fileCtx.downstreamCount > 0
          ? `优先核对 ${fileCtx.downstreamCount} 个下游引用者的行为。`
          : "运行该模块对应的单元测试或入口冒烟测试即可验证。";
      break;
    }

    case "bash": {
      const bashDiff = input.editDiff ?? extractStepEditDiff(input);
      if (bashDiff?.files.length) {
        const changedFiles = bashDiff.files;
        const targetNames = [...new Set(changedFiles.map((file) => basename(file.filePath)))];
        const targetLabel = `${targetNames.slice(0, 2).join("、")}${targetNames.length > 2 ? ` 等 ${targetNames.length} 个文件` : ""}`;
        transitionLabel = "核对变更";
        title = `步骤 ${stepNo}：查看 Git Diff（${targetLabel}，+${bashDiff.totalAdditions} / -${bashDiff.totalDeletions} 行）`;
        const purpose = editPurpose(bashDiff);
        why = intentFromCot ?? (isContinuation
          ? `承接上一步线索${priorLead ? `（${priorLead}）` : ""}，先通过 Git Diff 核对 ${targetLabel} 的实际增删改动，再决定下一步处理。`
          : `通过 Git Diff 查看 ${targetLabel} 的实际变更范围与具体增删行，为后续分析或修改建立准确依据。`);
        whatFound = `查看到 ${targetLabel} 的 Git Diff（+${bashDiff.totalAdditions} / -${bashDiff.totalDeletions} 行），主要涉及${purpose}；左侧代码区已自动切换红绿 Diff 视图。`;
        codeExplanation = explainEditDiff(bashDiff);
        const firstHunk = changedFiles[0]?.hunks[0];
        focusHint = firstHunk
          ? `在左侧 Git Diff 视图查看 ${changedFiles[0].filePath} 的 ${hunkRange(firstHunk)}，核对增删代码。`
          : `在左侧 Git Diff 视图核对 ${changedFiles[0].filePath} 的改动行。`;
        socraticQuestion = "从这份 Git Diff 的增删对比来看，哪处改动最可能影响上下游行为？";
        socraticHint = "结合左侧红绿行对比，重点留意接口签名、返回值和边界条件的变化。";
        break;
      }
      const verification = input.commandVerification ?? resolveStepCommandVerification(input);
      transitionLabel = "检查结果";
      title = verification ? `步骤 ${stepNo}：${verification.summary}` : `步骤 ${stepNo}：执行命令验证或排查状态`;
      why = intentFromCot ?? (verification?.status === "failed"
        ? "先运行检查复现当前问题并保留失败证据，再根据具体报错位置回到源码排查。"
        : verification?.status === "passed"
          ? "前面的代码改动已完成，本步运行检查确认相关行为没有回归。"
          : isContinuation
            ? `承接上一步发现${priorLead ? `（${priorLead}）` : ""}，执行命令直接验证局部行为或运行状态。`
            : "通过构建、测试或运行探针命令验证前面的推断，避免仅靠静态阅读产生认知偏差。");
      const failureLocations = verification?.failureLocations?.slice(0, 2) ?? [];
      whatFound = verification
        ? [
            verification.summary,
            ...failureLocations.map((location) => `关键报错位于 ${formatFailureLocation(location)}`),
            verification.status === "failed"
              ? "这次失败可作为修改前的复现证据，修复后应重新运行同一检查"
              : verification.status === "passed"
                ? "本次检查通过，可用于确认代码修改后的行为"
                : "需要结合后续测试或构建结果确认实际影响"
          ].join("；")
        : clip(cleanPreview, 180) || toolSummary;
      const firstFailure = verification?.status === "failed" ? verification.failureLocations?.[0] : undefined;
      focusHint = firstFailure
        ? `优先打开 ${formatFailureLocation(firstFailure)}，对照报错检查该处实现并重新验证。`
        : verification?.status === "passed"
          ? "本次检查已通过；可回看对应代码改动，确认测试或构建覆盖了刚才修改的路径。"
          : "结合命令输出确认前面阅读路径上的假设是否成立。";
      socraticQuestion = "如果这条命令报错，我们应该回退到前几步的哪个节点重新检查？";
      socraticHint = "顺着报错堆栈的文件路径，在左侧代码视图回看对应行。";
      break;
    }

    case "delegate": {
      transitionLabel = "委派子任务";
      const delegation = input.delegation;
      const rawLabel = sanitizeDelegationProse(delegation?.label, 40) || sanitizeDelegationProse(toolSummary, 40);
      const taskLabel = rawLabel || "一项独立子任务";
      const agentBits = [
        delegation?.agentType ? `子 Agent 类型 ${clip(delegation.agentType, 28)}` : "",
        delegation?.agentModel ? `使用的模型 ${clip(delegation.agentModel, 36)}` : ""
      ].filter(Boolean);
      const agentDesc = agentBits.length
        ? `交给 ${agentBits.join("、")} 的子 Agent 独立执行`
        : "交给一个独立的子 Agent 单独执行";
      title = clip(`步骤 ${stepNo}：委派子任务（${taskLabel}）`, 64);
      why = clip(
        `${isContinuation ? `承接前面的探索结果${priorLead ? `（${priorLead}）` : ""}，` : ""}` +
          `主 Agent 把「${taskLabel}」这件可以独立完成的事${agentDesc}，` +
          "这样主线程不必自己逐条翻文件，两边可以并行推进后再汇总结论。",
        150
      );
      const statusLabel = delegationStatusLabel(delegation?.status);
      const childSteps = delegation?.childStepCount && delegation.childStepCount > 0
        ? `子任务已执行 ${delegation.childStepCount} 个步骤`
        : "";
      const editedFiles = [...new Set(delegation?.editedFiles ?? [])].slice(0, 4);
      const editedText = editedFiles.length
        ? `改动落在 ${editedFiles.join("、")}${(delegation?.editedFiles?.length ?? 0) > 4 ? " 等文件" : ""}`
        : "";
      const previewSummary = sanitizeDelegationProse(toolOutputPreview, 200);
      const foundParts = [
        `子任务「${taskLabel}」当前${statusLabel}`,
        childSteps,
        editedText,
        !childSteps && !editedText && previewSummary ? previewSummary : ""
      ].filter(Boolean);
      whatFound = clip(foundParts.join("；") || `已把「${taskLabel}」委派给子 Agent，等待其返回结果。`, 300);
      codeExplanation = undefined;
      focusHint = editedFiles.length
        ? `在左侧代码视图查看子任务改过的 ${editedFiles[0]}，核对它的实际改动是否与主任务一致。`
        : "在右侧探索图查看这次委派覆盖的子任务范围，必要时展开子 Agent 轨迹逐条核对。";
      socraticQuestion = "这次委派出去的子任务，产出的结论要怎么和主线程的判断对齐？";
      socraticHint = "先看子任务改了哪些文件、跑了哪些步骤，再判断是否需要主线程补充验证。";
      break;
    }

    default: {
      if (toolName?.toLowerCase() === "propose_edit") transitionLabel = "拟定改动";
      else if (actionKind === "summary") transitionLabel = "收敛总结";
      title =
        actionKind === "summary"
          ? `步骤 ${stepNo}：汇总核心调用链与模块职责`
          : `步骤 ${stepNo}：推理分析与路线规划`;
      why =
        intentFromCot ??
        (actionKind === "summary"
          ? "前面已完成核心入口、主干编排与关键子模块的局部核对，这一步把零散证据收束成完整架构结论。"
          : isContinuation
            ? `基于上一步拿到的结果${priorLead ? `（${priorLead}）` : ""}收敛判断，决定下一步深入哪个局部。`
            : "模型正在整合前面收集的证据，决定下一步该沿着哪条依赖边继续深入或收敛结论。");
      const summaryText = stripInternalToolNotices(input.assistantText || cleanPreview);
      whatFound =
        actionKind === "summary"
          ? summarizeFinalSummaryStep(summaryText, input.targetFiles, input.priorStepSummaries, language)
          : clip(summaryText, 180) || toolSummary;
      focusHint = primaryFile
        ? `在左侧代码视图查看 ${primaryFile}，对照右侧探索图回顾之前的线索。`
        : "在右侧探索图回顾已经发现的线索，对照最终结论核对关键入口文件。";
      socraticQuestion = "基于目前收集到的证据，你能串起从入口到核心输出的主调用链吗？";
      socraticHint = "可以结合右侧探索图的主干节点回顾每一步的因果承接。";
      break;
    }
  }

  if (isNewTurnStart && turnNo > 1) {
    const turnPrefix = turnPromptLead
      ? `第 ${turnNo} 轮新对话围绕「${turnPromptLead}」展开：`
      : `开启第 ${turnNo} 轮新对话：`;
    if (!why.startsWith(`第 ${turnNo} 轮`) && !why.startsWith("开启第")) {
      why = `${turnPrefix}${why}`;
    }
  }

  const pitfalls: string[] = [];
  let nextStepUsage: string | undefined;
  const next = input.nextStepContext;
  if (next) {
    const nextNo = next.stepIndex + 1;
    if (next.isNewTurnStart) {
      const nextTurnNo = next.nextTurnIndex ?? turnNo + 1;
      const nextPromptHint = next.nextTurnPrompt ? `「${clip(next.nextTurnPrompt, 48)}」` : "";
      nextStepUsage = `本轮探索至此收束；下一步 #${nextNo} 将开启第 ${nextTurnNo} 轮新对话${nextPromptHint ? `（${nextPromptHint}）` : ""}。`;
    } else {
    const formatSymbols = (symbols: NarratorSymbolRef[], limit: number) =>
      symbols.slice(0, limit).map((symbol) => `${symbol.name} (L${symbol.startLine})`).join("、");
    const nextTarget = next.primaryFile || next.toolSummary;
    const nextLabel = `#${nextNo}（${nextTarget}）`;
    const nextQuery = stringArg(next.toolArgs, "name", "symbol", "pattern", "query");
    const supportsRangeContracts =
      actionKind === "read" || actionKind === "edit" || actionKind === "write";
    const used = supportsRangeContracts ? formatSymbols(next.usedSymbolsFromCurrentRange, 6) : "";
    const outside = supportsRangeContracts ? formatSymbols(next.referencedSymbolsOutsideRange, 6) : "";
    const parts: string[] = [];
    if (next.bridgeClues?.length) {
      parts.push(`触发线索：${clip(next.bridgeClues[0], 110)}`);
    }
    if (used) {
      let symText = `${nextLabel} 用到了本步片段中的 ${used}。`;
      if (outside) symText += `这一步还引入或引用了同一文件当前片段之外的 ${outside}。`;
      parts.push(symText);
    } else if (outside) {
      parts.push(`${nextLabel} 尚未直接使用本步片段中的符号，已引入或引用同一文件当前片段之外的 ${outside}。`);
    } else if (next.toolName === "find_symbol" && nextQuery) {
      const sizeReason =
        next.targetFileLineCount && next.targetFileLineCount >= 250 && next.primaryFile
          ? `因 ${next.primaryFile} 达 ${next.targetFileLineCount} 行，未从头硬读，而是先`
          : "因此下一步先";
      const parallelNote = next.isParallelWithCurrent ? `与 #${nextNo} 同轮并行发起：` : "";
      parts.push(`${parallelNote}${sizeReason}在 #${nextNo} 调用 find_symbol「${nextQuery}」定位类/函数定义行号区间`);
    } else if (next.actionKind === "glob") {
      const parallelNote = next.isParallelWithCurrent ? `与 #${nextNo} 同轮并行，` : "";
      parts.push(`${parallelNote}${describeGlobNextStep(next)}`);
    } else if (next.primaryFile) {
      const parallelNote = next.isParallelWithCurrent ? `与 #${nextNo} 同轮并行核对，` : "";
      parts.push(`${parallelNote}顺着本步线索，#${nextNo} 转到 ${next.primaryFile}（${next.toolName || next.actionKind}）继续核对局部实现`);
    }
    if (next.isParallelWithCurrent && parts.length > 0 && !parts.some((p) => p.includes("并行"))) {
      parts.push(`本步与 #${nextNo} 同轮并行发起，入口与目标定义互相印证`);
    }
    if (parts.length > 0) {
      nextStepUsage = parts.join("；");
    }
    if (supportsRangeContracts && outside && focusRange) {
      pitfalls.push(
        `本步只查看了 L${focusRange.startLine}–${focusRange.endLine}，#${nextNo} 已引用同一文件尚未读到的 ${formatSymbols(next.referencedSymbolsOutsideRange, 4)}。`
      );
    }
    }
  }

  // Only emit downstream blast-radius pitfalls on actual edit/write/propose_edit steps, never as generic noise on scans/reads.
  const isMutationStep =
    actionKind === "edit" || actionKind === "write" || toolName?.toLowerCase() === "propose_edit";
  if (isMutationStep && fileCtx.downstreamCount > 0) {
    pitfalls.push(
      `定稿前核对直接调用方与相关测试，当前依赖图中共有 ${fileCtx.downstreamCount} 个下游文件依赖 ${basename(primaryFile) || "该文件"}。`
    );
  }

  return {
    source: "heuristic",
    status: "ready",
    ruleVersion: NARRATOR_RULE_VERSION,
    title,
    transitionLabel,
    why,
    whatFound,
    ...(codeExplanation?.length ? { codeExplanation } : {}),
    focusHint,
    architectureNote: fileCtx.architectureNote,
    discardedHypothesis,
    socraticQuestion,
    socraticHint,
    nextStepUsage,
    pitfalls: pitfalls.length ? pitfalls.slice(0, 3) : undefined
  };
}
