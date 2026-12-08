import { basename, posix } from "node:path";
import type {
  ArchitectureLayerId,
  CodeEdge,
  CodeModule,
  CodeNode,
  RepoBlueprint,
  RepoFlowStep,
  RepoModuleSummary,
  SymbolReferenceEdge
} from "@thought-tour/shared";
import type { ScannedFile } from "./scanner.js";

const LAYER_ORDER: ReadonlyArray<{ id: ArchitectureLayerId; label: string }> = [
  { id: "entry", label: "入口层" },
  { id: "ui", label: "界面层" },
  { id: "orchestration", label: "编排层" },
  { id: "domain", label: "核心领域" },
  { id: "shared", label: "共享契约" },
  { id: "infra", label: "基础设施" }
];

function compactText(raw: string | undefined, max = 180): string {
  const clean = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length <= max ? clean : clean.slice(0, max - 1) + "…";
}

function extractReadmeSummary(readme: string | undefined): string {
  if (!readme) return "";
  const lines = readme.split(/\r?\n/);
  const paragraph: string[] = [];
  let inFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (
      trimmed.startsWith("#") ||
      trimmed.startsWith("<!--") ||
      trimmed.startsWith("![") ||
      trimmed.startsWith("[![") ||
      /^<[^>]+>/.test(trimmed) ||
      /^[-*_]{3,}$/.test(trimmed)
    ) {
      if (paragraph.length > 0) break;
      continue;
    }
    const plain = trimmed
      .replace(/^>\s*/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "");
    if (plain.trim()) paragraph.push(plain.trim());
  }

  return compactText(paragraph.join(" "), 180);
}

function readPackageDescriptions(manifests: readonly ScannedFile[]): {
  rootDescription?: string;
  byDir: Map<string, string>;
} {
  let rootDescription: string | undefined;
  const byDir = new Map<string, string>();
  for (const file of manifests) {
    if (basename(file.relPath) !== "package.json") continue;
    try {
      const parsed = JSON.parse(file.content) as { description?: unknown };
      if (typeof parsed.description !== "string" || !parsed.description.trim()) continue;
      const desc = compactText(parsed.description, 160);
      const dir = posix.dirname(file.relPath);
      if (dir === ".") {
        rootDescription = desc;
      } else {
        byDir.set(dir, desc);
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  return { rootDescription, byDir };
}

function classifyModuleLayer(
  moduleId: string,
  moduleName: string,
  modNodes: CodeNode[],
  dependsOn: string[],
  dependedBy: string[]
): ArchitectureLayerId {
  const identity = `${moduleId} ${moduleName}`.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  if (
    /(?:^|[\s/_.-])(?:shared|types|contracts?|schemas?|protocol|common|models?|themes?|tokens?|core|base|foundation)(?:$|[\s/_.-])/i.test(
      identity
    ) ||
    (dependedBy.length >= 2 && dependsOn.length === 0)
  ) {
    return "shared";
  }

  if (/^app$/i.test(moduleId) && dependedBy.length === 0) {
    return "entry";
  }

  if (
    /(?:^|[\s/_.-])(?:scripts?|tools?|config|infra|db|storage|store|tests?|privacy\w*|gdpr|compliance)(?:$|[\s/_.-])/i.test(
      identity
    ) ||
    /gdpr$/i.test(moduleId)
  ) {
    return "infra";
  }

  if (
    /(?:^|[\s/_.-])(?:server|api|gateway|orchestrat\w*|controller|router|workflow|runtime|bridge)(?:$|[\s/_.-])/i.test(
      identity
    ) ||
    /\w*bridge$/i.test(moduleId)
  ) {
    return "orchestration";
  }

  const tsxCount = modNodes.filter((n) => /\.(?:tsx|jsx)$/i.test(n.id)).length;
  if (
    /(?:^|[\s/_.-])(?:web|ui|frontend|client|vscode|extension|webview|appcompat|material|compose|widgets?|design|bottomsheet|listitem|animations?|blur|guide)(?:$|[\s/_.-])/i.test(
      identity
    ) ||
    (modNodes.length > 0 && tsxCount / modNodes.length >= 0.3)
  ) {
    return "ui";
  }

  if (dependsOn.length >= 2) {
    return "orchestration";
  }

  const hasEntryLike = modNodes.some(
    (n) =>
      n.isEntryPoint &&
      (/(?:^|\/)(?:cli|main|index|server|Program|Startup)\.[^/]+$/i.test(n.id) ||
        /(?:^|\/)(?:MainActivity|Application)\.(?:kt|java)$/i.test(n.id) ||
        /(?:^|\/)main\.(?:c|cc|cpp|cxx)$/i.test(n.id))
  );
  if (hasEntryLike && dependedBy.length === 0) {
    return "entry";
  }

  return "domain";
}

const TEST_FILE_RE = /(?:\.test\.|\.spec\.|__tests__|\/(?:test|androidTest|unitTest)\/|Test\.(?:kt|java)$|Tests?\.cs$)/i;

function isTestFile(path: string): boolean {
  return TEST_FILE_RE.test(path);
}

function synthesizeModuleRole(
  layerLabel: string,
  entryFiles: string[],
  hubFiles: string[],
  keyExports: string[]
): string {
  const focusPool = [...new Set([...entryFiles, ...hubFiles])];
  const prodFocus = focusPool.filter((f) => !isTestFile(f));
  const focusFiles = (prodFocus.length ? prodFocus : focusPool).slice(0, 2).map((f) => basename(f));
  const parts: string[] = [layerLabel];
  if (focusFiles.length) parts.push(`聚焦 ${focusFiles.join("、")}`);
  if (keyExports.length) parts.push(`提供 ${keyExports.slice(0, 3).join(" / ")}`);
  return compactText(parts.join("，"), 160);
}

export interface BuildBlueprintParams {
  repoName: string;
  nodes: CodeNode[];
  edges: CodeEdge[];
  modules: CodeModule[];
  symbolEdges: SymbolReferenceEdge[];
  manifests: ScannedFile[];
  readme?: string;
}

export function buildRepoBlueprint(params: BuildBlueprintParams): RepoBlueprint {
  const { repoName, nodes, edges, modules, symbolEdges, manifests, readme } = params;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodesByModule = new Map<string, CodeNode[]>();
  for (const node of nodes) {
    const list = nodesByModule.get(node.moduleId) ?? [];
    list.push(node);
    nodesByModule.set(node.moduleId, list);
  }

  const dependsMap = new Map<string, Set<string>>();
  const dependedByMap = new Map<string, Set<string>>();
  const flowCounts = new Map<string, { from: string; to: string; edgeCount: number; symbols: string[] }>();

  for (const edge of edges) {
    const src = nodeById.get(edge.source);
    const tgt = nodeById.get(edge.target);
    if (!src || !tgt || src.moduleId === tgt.moduleId) continue;

    let deps = dependsMap.get(src.moduleId);
    if (!deps) {
      deps = new Set();
      dependsMap.set(src.moduleId, deps);
    }
    deps.add(tgt.moduleId);

    let rev = dependedByMap.get(tgt.moduleId);
    if (!rev) {
      rev = new Set();
      dependedByMap.set(tgt.moduleId, rev);
    }
    rev.add(src.moduleId);

    const flowKey = `${src.moduleId}->${tgt.moduleId}`;
    let flow = flowCounts.get(flowKey);
    if (!flow) {
      flow = { from: src.moduleId, to: tgt.moduleId, edgeCount: 0, symbols: [] };
      flowCounts.set(flowKey, flow);
    }
    flow.edgeCount += 1;
    for (const sym of edge.symbols ?? []) {
      if (!flow.symbols.includes(sym)) flow.symbols.push(sym);
    }
  }

  const flowSymbolPriority = new Map<string, Array<{ name: string; rank: number }>>();
  const kindRank = { call: 0, type: 1, reference: 2 } as const;
  for (const symEdge of symbolEdges) {
    const src = nodeById.get(symEdge.sourceFile);
    const tgt = nodeById.get(symEdge.targetFile);
    if (!src || !tgt || src.moduleId === tgt.moduleId) continue;
    const flowKey = `${src.moduleId}->${tgt.moduleId}`;
    const list = flowSymbolPriority.get(flowKey) ?? [];
    list.push({ name: symEdge.targetSymbol, rank: kindRank[symEdge.kind] });
    flowSymbolPriority.set(flowKey, list);
  }

  const { rootDescription, byDir } = readPackageDescriptions(manifests);
  const layerLabelMap = new Map(LAYER_ORDER.map((l) => [l.id, l.label]));

  const moduleSummaries: RepoModuleSummary[] = modules.map((mod) => {
    const modNodes = nodesByModule.get(mod.id) ?? [];
    const dependsOn = [...(dependsMap.get(mod.id) ?? [])].sort();
    const dependedBy = [...(dependedByMap.get(mod.id) ?? [])].sort();
    const layer = classifyModuleLayer(mod.id, mod.name, modNodes, dependsOn, dependedBy);

    const entryPool = modNodes.filter((n) => n.isEntryPoint);
    const prodEntries = entryPool.filter((n) => !isTestFile(n.id));
    const entryFiles = (prodEntries.length ? prodEntries : entryPool)
      .sort((a, b) => b.pageRank - a.pageRank || a.id.localeCompare(b.id))
      .slice(0, 3)
      .map((n) => n.id);

    const prodNodes = modNodes.filter((n) => !isTestFile(n.id));
    const hubPool = prodNodes.length ? prodNodes : modNodes;
    const hubFiles = [...hubPool]
      .sort(
        (a, b) =>
          b.inDegree * 2 + b.outDegree + b.pageRank * 4 - (a.inDegree * 2 + a.outDegree + a.pageRank * 4) ||
          a.id.localeCompare(b.id)
      )
      .slice(0, 3)
      .map((n) => n.id);

    const keyExports: string[] = [];
    const seenExports = new Set<string>();
    const sortedByRank = [...modNodes].sort((a, b) => b.pageRank - a.pageRank || b.inDegree - a.inDegree);
    for (const node of sortedByRank) {
      const pool = node.symbols.filter((s) => s.exported);
      const list = pool.length ? pool : node.symbols;
      for (const sym of list) {
        if (!seenExports.has(sym.name)) {
          seenExports.add(sym.name);
          keyExports.push(sym.name);
        }
        if (keyExports.length >= 6) break;
      }
      if (keyExports.length >= 6) break;
    }

    const pkgDesc = byDir.get(mod.id);
    const role =
      pkgDesc ??
      synthesizeModuleRole(layerLabelMap.get(layer) ?? "模块", entryFiles, hubFiles, keyExports);

    return {
      id: mod.id,
      name: mod.name,
      layer,
      role,
      fileCount: mod.fileCount,
      entryFiles,
      hubFiles,
      keyExports,
      dependsOn,
      dependedBy
    };
  });

  const layers = LAYER_ORDER.map((layer) => ({
    id: layer.id,
    label: layer.label,
    moduleIds: moduleSummaries.filter((m) => m.layer === layer.id).map((m) => m.id)
  })).filter((layer) => layer.moduleIds.length > 0);

  const coreHubPool = nodes.filter((n) => !isTestFile(n.id));
  const summaryByModule = new Map(moduleSummaries.map((m) => [m.id, m]));
  const coreHubs = [...(coreHubPool.length ? coreHubPool : nodes)]
    .sort(
      (a, b) =>
        b.inDegree * 2 + b.outDegree + b.pageRank * 4 - (a.inDegree * 2 + a.outDegree + a.pageRank * 4) ||
        a.id.localeCompare(b.id)
    )
    .slice(0, 6)
    .map((node) => {
      const exported = node.symbols.filter((s) => s.exported);
      const directSymbols = (exported.length ? exported : node.symbols).slice(0, 4).map((s) => s.name);
      const topSymbols = directSymbols.length
        ? directSymbols
        : (summaryByModule.get(node.moduleId)?.keyExports.slice(0, 4) ?? []);
      return {
        file: node.id,
        moduleId: node.moduleId,
        inDegree: node.inDegree,
        outDegree: node.outDegree,
        topSymbols
      };
    });

  const moduleFlows: RepoFlowStep[] = [...flowCounts.entries()]
    .map(([key, flow]) => {
      const symCandidates = [...(flowSymbolPriority.get(key) ?? [])].sort((a, b) => a.rank - b.rank);
      const sampleSymbols: string[] = [];
      for (const item of symCandidates) {
        if (!sampleSymbols.includes(item.name)) sampleSymbols.push(item.name);
        if (sampleSymbols.length >= 4) break;
      }
      if (sampleSymbols.length < 4) {
        for (const sym of flow.symbols) {
          if (!sampleSymbols.includes(sym)) sampleSymbols.push(sym);
          if (sampleSymbols.length >= 4) break;
        }
      }
      return {
        fromModule: flow.from,
        toModule: flow.to,
        edgeCount: flow.edgeCount,
        sampleSymbols
      };
    })
    .sort((a, b) => b.edgeCount - a.edgeCount || a.fromModule.localeCompare(b.fromModule) || a.toModule.localeCompare(b.toModule))
    .slice(0, 24);

  const hubSummary = coreHubs
    .slice(0, 3)
    .map((hub) => basename(hub.file))
    .join("、");
  const overview =
    extractReadmeSummary(readme) ||
    rootDescription ||
    (moduleSummaries.length
      ? `${repoName} 包含 ${moduleSummaries.length} 个模块、${nodes.length} 个源码节点${hubSummary ? `，核心枢纽集中在 ${hubSummary}` : ""}。`
      : `${repoName} 暂无可用源码节点。`);

  return {
    overview,
    layers,
    modules: moduleSummaries,
    coreHubs,
    moduleFlows
  };
}
