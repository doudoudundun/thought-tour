import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  isNoisePath,
  NARRATOR_RULE_VERSION,
  type ArchitectureLayerId,
  type CodeGraph,
  type CodeNode,
  type FocusRange,
  type SymbolInfo,
  type SymbolKind,
  type TourStep
} from "@thought-tour/shared";

const ONBOARDING_STAGES = [
  { id: 0, label: "入口与启动链路", short: "入口启动" },
  { id: 1, label: "核心契约与数据模型", short: "核心契约" },
  { id: 2, label: "核心引擎与业务主干", short: "核心主干" },
  { id: 3, label: "界面交互与外部集成", short: "界面集成" }
] as const;

const SYMBOL_KIND_ZH: Record<SymbolKind, string> = {
  class: "核心类/结构体",
  interface: "接口/协议契约",
  type: "类型定义",
  function: "函数入口",
  method: "成员方法",
  const: "配置/常量"
};

const NON_CODE_LANGS = new Set(["json", "markdown", "css", "html", "yaml", "other"]);
const ENTRY_BASENAME_RE = /^(?:index|main|cli|app|server|program|bootstrap|mod|lib)\.[a-z0-9]+$/i;
const CONTRACT_PATH_RE = /(?:^|\/)(?:types?|schemas?|models?|contracts?|protocol|constants?|config)(?:\.[a-z0-9]+|\/)/i;

export interface RepoOnboardingPlan {
  title: string;
  task: string;
  steps: TourStep[];
  summary: {
    repoName: string;
    totalNodes: number;
    selectedFiles: number;
    coveredModules: string[];
  };
}

function classifyOnboardingStage(
  node: CodeNode,
  layer: ArchitectureLayerId | undefined
): number {
  const base = node.id.split("/").pop() || node.id;
  if (layer === "shared" || CONTRACT_PATH_RE.test(node.id)) return 1;
  if (node.isEntryPoint || layer === "entry" || (ENTRY_BASENAME_RE.test(base) && node.outDegree >= 1)) {
    return 0;
  }
  if (layer === "ui" || layer === "infra") return 3;
  return 2;
}

function scoreNodeForOnboarding(node: CodeNode, stage: number): number {
  const exportedCount = node.symbols.filter((s) => s.exported).length;
  const entryBonus = stage === 0 && node.isEntryPoint ? 2.5 : 0;
  const hubScore = Math.log1p(node.inDegree * 1.4 + node.outDegree * 0.9);
  const symbolScore = Math.min(2.2, Math.log1p(exportedCount + node.symbols.length * 0.3));
  const prScore = (node.pageRank || 0) * 18;
  return entryBonus + hubScore + symbolScore + prScore;
}

function topoSortGroup(nodes: CodeNode[], graph: CodeGraph): CodeNode[] {
  if (nodes.length <= 1) return nodes;
  const idSet = new Set(nodes.map((n) => n.id));
  const inDeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    dependents.set(n.id, []);
  }
  for (const edge of graph.edges) {
    // edge.source imports edge.target -> target is upstream of source
    if (idSet.has(edge.source) && idSet.has(edge.target) && edge.source !== edge.target) {
      dependents.get(edge.target)!.push(edge.source);
      inDeg.set(edge.source, (inDeg.get(edge.source) ?? 0) + 1);
    }
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const scoreMap = new Map(nodes.map((n, idx) => [n.id, idx]));
  const queue = nodes
    .filter((n) => (inDeg.get(n.id) ?? 0) === 0)
    .sort((a, b) => (scoreMap.get(a.id) ?? 0) - (scoreMap.get(b.id) ?? 0));

  const out: CodeNode[] = [];
  const visited = new Set<string>();
  while (queue.length) {
    const cur = queue.shift()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    out.push(cur);
    for (const dep of dependents.get(cur.id) ?? []) {
      const next = (inDeg.get(dep) ?? 1) - 1;
      inDeg.set(dep, next);
      if (next <= 0 && !visited.has(dep)) {
        const depNode = byId.get(dep);
        if (depNode) queue.push(depNode);
      }
    }
  }
  for (const n of nodes) {
    if (!visited.has(n.id)) out.push(n);
  }
  return out;
}

function pickPrimaryFocusRange(node: CodeNode): FocusRange | undefined {
  const candidates = node.symbols.filter((s) => s.kind !== "method");
  const pool = candidates.length ? candidates : node.symbols;
  if (!pool.length) {
    return node.lineCount > 0 ? { startLine: 1, endLine: Math.min(node.lineCount, 48) } : undefined;
  }
  const ranked = [...pool].sort((a, b) => {
    const expDiff = Number(b.exported) - Number(a.exported);
    if (expDiff !== 0) return expDiff;
    const kindWeight = (k: SymbolKind) =>
      k === "class" ? 4 : k === "interface" ? 3 : k === "function" ? 3 : k === "type" ? 2 : 1;
    const kwDiff = kindWeight(b.kind) - kindWeight(a.kind);
    if (kwDiff !== 0) return kwDiff;
    return a.startLine - b.startLine;
  });
  const top = ranked[0];
  return {
    startLine: Math.max(1, top.startLine),
    endLine: Math.max(top.startLine, Math.min(top.endLine, top.startLine + 65)),
    symbolName: top.name
  };
}

function buildCodeExplanation(node: CodeNode): string[] {
  const primarySymbols: SymbolInfo[] = node.symbols
    .filter((s) => s.kind !== "method")
    .sort((a, b) => Number(b.exported) - Number(a.exported) || a.startLine - b.startLine)
    .slice(0, 5);
  const list = primarySymbols.length ? primarySymbols : node.symbols.slice(0, 5);

  if (!list.length) {
    return [
      `L1–L${Math.max(1, Math.min(node.lineCount || 40, 48))}：该文件共 ${node.lineCount || 1} 行，承担模块 ${node.moduleId} 的初始化或胶水串联职责。`
    ];
  }

  return list.map((sym) => {
    const range =
      sym.endLine > sym.startLine ? `L${sym.startLine}–L${sym.endLine}` : `L${sym.startLine}`;
    const role = SYMBOL_KIND_ZH[sym.kind] ?? "代码定义";
    const vis = sym.exported ? "对外暴露的" : "内部辅助";
    return `${range}：定义了${vis}${role} \`${sym.name}\`，作为当前文件的关键逻辑分段。`;
  });
}

/**
 * Generates a zero-prompt, deterministic architectural onboarding walkthrough directly
 * from a repository's CodeGraph and Blueprint — covering entrypoints, core contracts,
 * topologically ordered domain hubs, and UI/integration boundaries.
 */
export function buildRepoOnboardingPlan(
  graph: CodeGraph,
  options: { maxSteps?: number; title?: string } = {}
): RepoOnboardingPlan {
  const maxSteps = Math.max(3, Math.min(24, options.maxSteps ?? 12));
  const layerByModule = new Map<string, ArchitectureLayerId>(
    (graph.blueprint?.modules ?? []).map((m) => [m.id, m.layer])
  );
  const modNameById = new Map<string, string>(
    graph.modules.map((m) => [m.id, m.name || m.id])
  );

  const nonNoise = graph.nodes.filter((n) => !isNoisePath(n.id));
  const sourcePool = nonNoise.filter((n) => !NON_CODE_LANGS.has(n.language));
  const candidates = sourcePool.length ? sourcePool : nonNoise.length ? nonNoise : graph.nodes;

  if (!candidates.length) {
    throw new Error("当前代码库尚未扫描出可用于生成入门导览的源码文件。");
  }

  const annotated = candidates.map((node) => {
    const stage = classifyOnboardingStage(node, layerByModule.get(node.moduleId));
    return {
      node,
      stage,
      score: scoreNodeForOnboarding(node, stage)
    };
  });

  // Diversity-aware selection across stages & modules
  const selected: Array<{ node: CodeNode; stage: number; score: number }> = [];
  const selectedIds = new Set<string>();
  const modulePickCount = new Map<string, number>();

  const pickBest = (
    pool: Array<{ node: CodeNode; stage: number; score: number }>,
    quota: number,
    maxPerModule: number
  ) => {
    const sorted = [...pool].sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id));
    let taken = 0;
    for (const item of sorted) {
      if (taken >= quota || selected.length >= maxSteps) break;
      if (selectedIds.has(item.node.id)) continue;
      const curCount = modulePickCount.get(item.node.moduleId) ?? 0;
      if (curCount >= maxPerModule) continue;
      selected.push(item);
      selectedIds.add(item.node.id);
      modulePickCount.set(item.node.moduleId, curCount + 1);
      taken += 1;
    }
  };

  const perStage = (s: number) => annotated.filter((a) => a.stage === s);
  const entryQuota = Math.max(1, Math.min(3, Math.round(maxSteps * 0.22)));
  const contractQuota = Math.max(1, Math.min(3, Math.round(maxSteps * 0.2)));
  const domainQuota = Math.max(2, Math.round(maxSteps * 0.42));
  const uiQuota = Math.max(1, maxSteps - entryQuota - contractQuota - domainQuota);

  pickBest(perStage(0), entryQuota, 2);
  pickBest(perStage(1), contractQuota, 2);
  pickBest(perStage(2), domainQuota, 2);
  pickBest(perStage(3), uiQuota, 2);

  // Fill remaining slots with highest-ranked unselected files
  if (selected.length < maxSteps) {
    pickBest(annotated, maxSteps - selected.length, 4);
  }

  // Order by onboarding stage, with topological ordering inside each stage
  const ordered: Array<{ node: CodeNode; stage: number }> = [];
  for (const stageMeta of ONBOARDING_STAGES) {
    const stageNodes = selected
      .filter((item) => item.stage === stageMeta.id)
      .map((item) => item.node);
    const topo = topoSortGroup(stageNodes, graph);
    for (const node of topo) {
      ordered.push({ node, stage: stageMeta.id });
    }
  }

  const importsByFile = new Map<string, string[]>();
  const importedByFile = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const outList = importsByFile.get(edge.source) ?? [];
    outList.push(edge.target);
    importsByFile.set(edge.source, outList);
    const inList = importedByFile.get(edge.target) ?? [];
    inList.push(edge.source);
    importedByFile.set(edge.target, inList);
  }

  const repoName = graph.repoName || "当前仓库";
  const coveredModules = [...new Set(ordered.map((o) => o.node.moduleId))];
  const title = options.title?.trim() || `${repoName} · 架构全景入门导览`;
  const task = `零门槛从入口出发，按「入口启动 → 核心契约 → 核心主干 → 界面集成」顺序精读 ${repoName} 的 ${ordered.length} 个核心文件（覆盖 ${coveredModules.length} 个模块），快速建立整体心理地图。`;

  const now = new Date().toISOString();
  const steps: TourStep[] = ordered.map((entry, idx) => {
    const { node, stage } = entry;
    const stageMeta = ONBOARDING_STAGES[stage] ?? ONBOARDING_STAGES[2];
    const baseName = node.id.split("/").pop() || node.id;
    const modName = modNameById.get(node.moduleId) ?? node.moduleId;
    const focusRange = pickPrimaryFocusRange(node);
    const blast = computeBlastRadius(graph, node.id, 2);
    const directCallers = blast.directDownstream ?? [];
    const upstreamFiles = (importsByFile.get(node.id) ?? []).filter((f) => !isNoisePath(f));
    const downstreamFiles = (importedByFile.get(node.id) ?? []).filter((f) => !isNoisePath(f));
    const exportedNames = node.symbols
      .filter((s) => s.exported && s.kind !== "method")
      .map((s) => s.name)
      .slice(0, 4);
    const nextEntry = ordered[idx + 1];

    const whyParts: string[] = [
      `本文件归属「${stageMeta.label}」阶段（模块 ${modName}），在仓库入门主线中排第 ${idx + 1}/${ordered.length} 步`
    ];
    if (node.isEntryPoint) {
      whyParts.push("它是项目的核心启动入口之一，先从这里看清整体调用起点");
    } else if (downstreamFiles.length >= 3) {
      whyParts.push(`仓库中有 ${downstreamFiles.length} 个文件直接依赖它，属于承上启下的核心枢纽`);
    } else if (upstreamFiles.length > 0) {
      whyParts.push(
        `它串联调用了 ${upstreamFiles
          .slice(0, 2)
          .map((f) => f.split("/").pop())
          .join("、")} 等上游模块`
      );
    }

    const whatFound = exportedNames.length
      ? `${node.id}（共 ${node.lineCount} 行）对外暴露了 ${exportedNames.join("、")} 等核心定义，被 ${node.inDegree} 个文件引用、依赖 ${node.outDegree} 个内部文件。`
      : `${node.id}（共 ${node.lineCount} 行）位于模块 ${modName}，被 ${node.inDegree} 个文件引用、依赖 ${node.outDegree} 个内部文件。`;

    const pitfalls: string[] = [];
    if (node.inDegree >= 4) {
      pitfalls.push(
        `高扇入枢纽文件：全仓有 ${node.inDegree} 个文件直接引用此处（如 ${downstreamFiles
          .slice(0, 3)
          .map((f) => f.split("/").pop())
          .join("、")}），后续二次开发修改签名时务必核对调用方兼容性。`
      );
    }
    if (node.lineCount >= 450) {
      pitfalls.push(
        `文件体量较大（${node.lineCount} 行），建议先对照右侧符号大纲与本步聚焦行范围快速把握主干，再按需下钻细节。`
      );
    }

    const nextStepUsage = nextEntry
      ? `建立本文件职责认知后，下一步 #${idx + 2} 将进入「${ONBOARDING_STAGES[nextEntry.stage]?.short ?? "核心"}」阶段的 ${nextEntry.node.id}。`
      : `已完成 ${repoName} 的架构主干入门导览！你可以随时点击符号查看多跳调用链，或在拆解助手中针对任意模块继续追问。`;

    const codeExplanation = buildCodeExplanation(node);

    return {
      id: `onboard-step-${idx + 1}-${randomUUID().slice(0, 8)}`,
      index: idx,
      timestamp: now,
      phase: "read",
      actionKind: "read",
      toolName: "onboarding_tour",
      toolArgs: { file: node.id, moduleId: node.moduleId, stage: stageMeta.label },
      toolSummary: `精读 ${node.id}${focusRange?.symbolName ? ` · ${focusRange.symbolName}` : ""}`,
      rawReasoning: "",
      targetFiles: [node.id],
      primaryFile: node.id,
      ...(focusRange ? { focusRange } : {}),
      transitionLabel: `${stageMeta.short} · ${modName}`,
      blastRadiusFiles: directCallers.slice(0, 12),
      turnIndex: 1,
      turnPrompt: title,
      narrator: {
        source: "heuristic",
        status: "ready",
        ruleVersion: NARRATOR_RULE_VERSION,
        title: `${stageMeta.short} · ${baseName}`,
        why: whyParts.join("；") + "。",
        whatFound,
        codeExplanation,
        nextStepUsage,
        ...(pitfalls.length ? { pitfalls } : {}),
        focusHint: focusRange
          ? `建议先重点看 L${focusRange.startLine}–L${focusRange.endLine}${focusRange.symbolName ? ` 的 ${focusRange.symbolName}` : ""}，必要时选中符号点击「调用链」追踪上下游。`
          : undefined,
        architectureNote: `所属模块：${modName}（架构阶段：${stageMeta.label}，入度 ${node.inDegree} / 出度 ${node.outDegree}）。`
      }
    };
  });

  return {
    title,
    task,
    steps,
    summary: {
      repoName,
      totalNodes: graph.nodes.length,
      selectedFiles: ordered.length,
      coveredModules
    }
  };
}
