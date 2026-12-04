import type {
  CodeEdge,
  CodeGraph,
  DiscoveredFileRole,
  DiscoveredFileSignal,
  TourSession,
  TourStep
} from "@thought-tour/shared";

export const explorationNodeWidth = 204;
export const explorationNodeHeight = 48;
export const activeFocusWidth = 224;
export const activeFocusHeight = 68;

const DOMAIN_PAD_X = 18;
const DOMAIN_PAD_TOP = 38;
const DOMAIN_PAD_BOTTOM = 16;
const DOMAIN_GAP_X = 48;
const DOMAIN_COL_W = activeFocusWidth + DOMAIN_PAD_X * 2;
const COLUMN_PITCH = DOMAIN_COL_W + DOMAIN_GAP_X;
const ROW_PITCH = 88;

const FALLBACK_COLORS = [
  "#8adac3",
  "#60a5fa",
  "#a78bfa",
  "#fbbf24",
  "#2dd4bf",
  "#f472b6"
];

export type ExplorationNodeKind =
  | "candidate"
  | "visited"
  | "dependency"
  | "edited"
  | "blast";

export interface ExplorationDomain {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fileCount: number;
  col: number;
}

export interface ExplorationCandidateSummary {
  file: string;
  reason?: string;
  firstStep: number;
  moduleId: string;
}

export interface ExplorationNode {
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  moduleId: string;
  moduleColor: string;
  kind: ExplorationNodeKind;
  steps: number[];
  firstStep: number;
  latestStep: number;
  visitedAt?: number;
  newlyDiscovered: boolean;
  active: boolean;
  affected: boolean;
  reason?: string;
  focusedSymbols: string[];
  focusRangeLabel?: string;
  displaySublabel?: string;
}

export interface ExplorationEdge {
  id: string;
  from: string;
  to: string;
  kind: "trail" | "dependency" | "clue" | "blast";
  active?: boolean;
  fromStepIndex?: number;
  stepIndex?: number;
  label?: string;
  summary?: string;
  relationship?: CodeEdge["kind"];
}

export interface ExplorationEdgeDescription {
  badge: string;
  direction: string;
  detail: string;
  symbolsHint?: string;
}

export interface ExplorationGraphResult {
  nodes: ExplorationNode[];
  edges: ExplorationEdge[];
  domains: ExplorationDomain[];
  hiddenCandidates: ExplorationCandidateSummary[];
}

export interface BuildExplorationOptions {
  showBlast?: boolean;
  showCandidates?: boolean;
}

const KIND_PRIORITY: Record<ExplorationNodeKind, number> = {
  blast: 0,
  candidate: 1,
  dependency: 2,
  visited: 3,
  edited: 4
};

function inferModuleId(file: string, graph: CodeGraph | null): string {
  const fromGraph = graph?.nodes.find((n) => n.id === file)?.moduleId;
  if (fromGraph) return fromGraph;
  const parts = file.split("/").filter(Boolean);
  if (parts.length >= 3 && (parts[0] === "apps" || parts[0] === "packages")) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 2) return parts[0];
  return "root";
}

function inferModuleMeta(
  moduleId: string,
  graph: CodeGraph | null
): { name: string; color: string } {
  const mod = graph?.modules.find((m) => m.id === moduleId);
  if (mod) return { name: mod.name, color: mod.color };
  let hash = 0;
  for (let i = 0; i < moduleId.length; i++) {
    hash = (hash * 31 + moduleId.charCodeAt(i)) >>> 0;
  }
  return {
    name: moduleId === "root" ? "根目录" : moduleId,
    color: FALLBACK_COLORS[hash % FALLBACK_COLORS.length]
  };
}

function mapSignalRole(role: DiscoveredFileRole, step: TourStep): ExplorationNodeKind {
  if (role === "edited") return "edited";
  if (role === "dependency") return "dependency";
  if (role === "candidate") return "candidate";
  if (role === "focus" && (step.actionKind === "edit" || step.actionKind === "write")) {
    return "edited";
  }
  return "visited";
}

function stepPrimaryKind(step: TourStep): ExplorationNodeKind {
  if (step.actionKind === "edit" || step.actionKind === "write") return "edited";
  if (step.actionKind === "read") return "visited";
  if (step.actionKind === "deps") return "visited";
  if (step.actionKind === "summary") {
    return step.targetFiles.length ? "visited" : "candidate";
  }
  return "candidate";
}

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function parentFolderHint(path: string): string | undefined {
  const idx = path.lastIndexOf("/");
  if (idx <= 0) return undefined;
  const dir = path.slice(0, idx);
  const parts = dir.split("/");
  return parts.length <= 2 ? dir : parts.slice(-2).join("/");
}

function extractSymbolsForStep(
  file: string,
  step: TourStep,
  graph: CodeGraph | null
): { symbols: string[]; rangeLabel?: string } {
  if (step.primaryFile !== file || !step.focusRange) {
    return { symbols: [] };
  }
  const { startLine, endLine, symbolName } = step.focusRange;
  const rangeLabel =
    startLine === endLine ? `L${startLine}` : `L${startLine}–${endLine}`;
  const set = new Set<string>();
  if (symbolName) set.add(symbolName);
  const graphNode = graph?.nodes.find((n) => n.id === file);
  if (graphNode) {
    for (const sym of graphNode.symbols) {
      if (sym.startLine <= endLine && sym.endLine >= startLine) {
        set.add(sym.name);
        if (set.size >= 2) break;
      }
    }
  }
  return { symbols: [...set].slice(0, 2), rangeLabel };
}

function extractStepSignals(step: TourStep): {
  primary?: { file: string; kind: ExplorationNodeKind; reason?: string };
  related: Array<{ file: string; kind: ExplorationNodeKind; reason?: string }>;
} {
  if (step.discoveredFiles !== undefined) {
    const dedup = new Map<string, DiscoveredFileSignal>();
    for (const sig of step.discoveredFiles) {
      if (!sig.file) continue;
      const existing = dedup.get(sig.file);
      if (
        !existing ||
        KIND_PRIORITY[mapSignalRole(sig.role, step)] >
          KIND_PRIORITY[mapSignalRole(existing.role, step)]
      ) {
        dedup.set(sig.file, sig);
      }
    }
    const primaryFile =
      step.primaryFile ||
      [...dedup.values()].find((s) => s.role === "focus" || s.role === "edited")?.file;
    const primarySignal = primaryFile ? dedup.get(primaryFile) : undefined;
    const primary = primaryFile
      ? {
          file: primaryFile,
          kind: primarySignal ? mapSignalRole(primarySignal.role, step) : stepPrimaryKind(step),
          reason: primarySignal?.reason
        }
      : undefined;
    const related = [...dedup.values()]
      .filter((sig) => sig.file !== primaryFile)
      .map((sig) => ({
        file: sig.file,
        kind: mapSignalRole(sig.role, step),
        reason: sig.reason
      }));
    return { primary, related };
  }

  const broadWorkspaceList =
    (step.actionKind === "glob" || step.actionKind === "grep") &&
    !step.primaryFile &&
    step.targetFiles.length > 8;
  if (broadWorkspaceList) {
    const searchCandidates = [...new Set((step.searchHits ?? []).map((h) => h.file))].slice(0, 6);
    return {
      related: searchCandidates.map((file) => ({ file, kind: "candidate" }))
    };
  }

  const primary = step.primaryFile
    ? { file: step.primaryFile, kind: stepPrimaryKind(step) }
    : undefined;
  const isEdit = step.actionKind === "edit" || step.actionKind === "write";
  const seen = new Set<string>();
  const related: Array<{ file: string; kind: ExplorationNodeKind; reason?: string }> = [];
  for (const file of [...step.targetFiles, ...(step.searchHits ?? []).map((hit) => hit.file)]) {
    if (!file || file === primary?.file || seen.has(file)) continue;
    seen.add(file);
    const kind: ExplorationNodeKind =
      isEdit && step.targetFiles.includes(file)
        ? "edited"
        : step.actionKind === "deps"
          ? "dependency"
          : "candidate";
    related.push({ file, kind });
  }
  return { primary, related };
}

function clipSummary(raw: string | undefined, maxLen = 110): string | undefined {
  const text = raw?.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

export function describeExplorationEdge(
  edge: ExplorationEdge,
  graph: CodeGraph | null
): ExplorationEdgeDescription {
  const fromName = basename(edge.from);
  const toName = basename(edge.to);
  const direction = `${fromName} → ${toName}`;

  if (edge.kind === "dependency") {
    const rel = edge.relationship ?? "import";
    const badge =
      rel === "export"
        ? "静态导出 · export"
        : rel === "require"
          ? "静态依赖 · require"
          : "静态依赖 · import";
    const detail =
      rel === "export"
        ? `${fromName} 重新导出（export）了 ${edge.to} 的模块接口`
        : rel === "require"
          ? `${fromName} 通过 require 加载了 ${edge.to}`
          : `${fromName} 通过 import 引入了 ${edge.to}`;
    const targetSymbols = graph?.nodes
      .find((n) => n.id === edge.to)
      ?.symbols.slice(0, 3)
      .map((s) => s.name)
      .filter(Boolean);
    const symbolsHint = targetSymbols?.length
      ? `目标符号：${targetSymbols.join(" · ")}`
      : undefined;
    return { badge, direction, detail, symbolsHint };
  }

  if (edge.kind === "trail") {
    const stepSpan =
      typeof edge.fromStepIndex === "number" && typeof edge.stepIndex === "number"
        ? `第 ${edge.fromStepIndex + 1}→${edge.stepIndex + 1} 步`
        : typeof edge.stepIndex === "number"
          ? `第 ${edge.stepIndex + 1} 步`
          : "探索跳转";
    const badge = `探索轨迹 · ${stepSpan}`;
    const label = edge.label?.trim();
    const summary = edge.summary?.trim();
    const detail =
      label && summary && !summary.startsWith(label)
        ? `${label}：${summary}`
        : summary || label || "模型按阅读顺序从上一个文件跳转到当前文件";
    return { badge, direction, detail };
  }

  if (edge.kind === "clue") {
    const badge = `搜索线索${typeof edge.stepIndex === "number" ? ` · 第 ${edge.stepIndex + 1} 步` : ""}`;
    const reasonText = edge.summary?.trim();
    const detail = `探索 ${fromName} 时顺带发现的候选关联文件${reasonText ? `（${reasonText}）` : ""}，目前无直接静态依赖边`;
    return { badge, direction, detail };
  }

  return {
    badge: "改动影响 · Blast Radius",
    direction,
    detail: `修改 ${fromName} 时，${edge.to} 位于其上游依赖影响半径内，建议联动验证`
  };
}

interface RawDiscovery {
  file: string;
  moduleId: string;
  kind: ExplorationNodeKind;
  steps: number[];
  firstStep: number;
  latestStep: number;
  visitedAt?: number;
  reason?: string;
  focusedSymbols: string[];
  focusRangeLabel?: string;
}

export function buildExplorationGraph(
  graph: CodeGraph | null,
  session: TourSession | null,
  options: boolean | BuildExplorationOptions = false
): ExplorationGraphResult {
  const showBlast = typeof options === "boolean" ? options : Boolean(options.showBlast);
  const showCandidates =
    typeof options === "boolean" ? false : Boolean(options.showCandidates);

  if (
    !session ||
    session.activeStepIndex < 0 ||
    !session.steps.length ||
    (graph && session.repoRoot !== graph.repoRoot)
  ) {
    return { nodes: [], edges: [], domains: [], hiddenCandidates: [] };
  }

  const activeIndex = Math.min(session.activeStepIndex, session.steps.length - 1);
  const activeStep = session.steps[activeIndex];
  const discoveries = new Map<string, RawDiscovery>();
  const primaryFiles = new Set<string>();
  const trails = new Map<string, ExplorationEdge>();
  const clues = new Map<
    string,
    { from: string; to: string; stepIndex: number; reason?: string }
  >();
  let previousFile: string | undefined;
  let previousStepIndex: number | undefined;

  function recordDiscovery(
    file: string,
    index: number,
    kind: ExplorationNodeKind,
    step: TourStep,
    reason?: string
  ) {
    const sym = extractSymbolsForStep(file, step, graph);
    const existing = discoveries.get(file);
    if (existing) {
      if (!existing.steps.includes(index)) {
        existing.steps.push(index);
      }
      existing.latestStep = index;
      if (KIND_PRIORITY[kind] > KIND_PRIORITY[existing.kind]) {
        existing.kind = kind;
      }
      if (kind === "visited" || kind === "edited") {
        existing.visitedAt ??= index;
      }
      if (reason && (KIND_PRIORITY[kind] >= KIND_PRIORITY[existing.kind] || !existing.reason)) {
        existing.reason = reason;
      }
      if (sym.symbols.length || sym.rangeLabel) {
        existing.focusedSymbols = sym.symbols;
        existing.focusRangeLabel = sym.rangeLabel;
      }
      return;
    }

    const isDeep = kind === "visited" || kind === "edited";
    discoveries.set(file, {
      file,
      moduleId: inferModuleId(file, graph),
      kind,
      steps: [index],
      firstStep: index,
      latestStep: index,
      visitedAt: isDeep ? index : undefined,
      reason,
      focusedSymbols: sym.symbols,
      focusRangeLabel: sym.rangeLabel
    });
  }

  for (let index = 0; index <= activeIndex; index++) {
    const step = session.steps[index];
    const signals = extractStepSignals(step);
    const primary = signals.primary?.file;
    if (primary) {
      primaryFiles.add(primary);
      recordDiscovery(primary, index, signals.primary!.kind, step, signals.primary!.reason);
    }

    const anchorForClues = primary ?? previousFile;
    for (const rel of signals.related) {
      const existedBefore = discoveries.has(rel.file);
      recordDiscovery(rel.file, index, rel.kind, step, rel.reason);
      if (
        !existedBefore &&
        anchorForClues &&
        anchorForClues !== rel.file &&
        (rel.kind === "candidate" || rel.kind === "dependency")
      ) {
        const pairKey = `${anchorForClues}=>${rel.file}`;
        if (!clues.has(pairKey)) {
          clues.set(pairKey, {
            from: anchorForClues,
            to: rel.file,
            stepIndex: index,
            reason: rel.reason
          });
        }
      }
    }

    if (primary && previousFile && primary !== previousFile) {
      const id = `trail:${JSON.stringify([previousFile, primary])}`;
      const label = step.narrator?.transitionLabel || step.transitionLabel;
      const summary = clipSummary(
        step.narrator?.why || step.narrator?.title || step.toolSummary,
        110
      );
      trails.set(id, {
        id,
        from: previousFile,
        to: primary,
        kind: "trail",
        fromStepIndex: previousStepIndex,
        stepIndex: index,
        active: index === activeIndex,
        label,
        summary
      });
    }
    if (primary) {
      previousFile = primary;
      previousStepIndex = index;
    }
  }

  // Spine nodes = non-candidate discoveries or any file anchored as a step's primary focus.
  // Secondary unread candidates fold into hiddenCandidates once spine nodes exist, keeping the graph clean.
  const activePrimary = activeStep.primaryFile;
  const spineFiles = new Set<string>();
  for (const d of discoveries.values()) {
    if (d.kind !== "candidate" || primaryFiles.has(d.file)) {
      spineFiles.add(d.file);
    }
  }
  const hasSpine = spineFiles.size > 0;
  const visibleDiscoveries: RawDiscovery[] = [];
  const hiddenCandidates: ExplorationCandidateSummary[] = [];

  for (const d of discoveries.values()) {
    const visible = showCandidates || !hasSpine || spineFiles.has(d.file);
    if (visible) {
      visibleDiscoveries.push(d);
    } else {
      hiddenCandidates.push({
        file: d.file,
        reason: d.reason,
        firstStep: d.firstStep,
        moduleId: d.moduleId
      });
    }
  }

  // Blast satellites (strictly on demand)
  const blastExtra: Array<{ file: string; moduleId: string }> = [];
  const activeRaw = activePrimary ? discoveries.get(activePrimary) : undefined;
  const affectedSet = new Set<string>();
  if (showBlast && activeRaw) {
    for (const file of new Set(activeStep.blastRadiusFiles)) {
      if (!file || file === activeRaw.file) continue;
      affectedSet.add(file);
      const inVisible = visibleDiscoveries.some((d) => d.file === file);
      if (!inVisible) {
        const hidden = discoveries.get(file);
        if (hidden) {
          visibleDiscoveries.push(hidden);
        } else {
          blastExtra.push({ file, moduleId: inferModuleId(file, graph) });
        }
      }
    }
  }

  // Group visible nodes into emergent module domains ordered by first spine discovery
  // Within each module: spine nodes first (stable across candidate toggles!), then candidates, then blast satellites.
  const orderedForModules = [
    ...visibleDiscoveries.filter((d) => spineFiles.has(d.file)),
    ...visibleDiscoveries.filter((d) => !spineFiles.has(d.file)),
    ...blastExtra.map(
      (b): RawDiscovery => ({
        file: b.file,
        moduleId: b.moduleId,
        kind: "blast",
        steps: [],
        firstStep: activeIndex,
        latestStep: activeIndex,
        focusedSymbols: []
      })
    )
  ];

  const moduleOrder: string[] = [];
  const moduleNodesMap = new Map<string, RawDiscovery[]>();
  for (const item of orderedForModules) {
    let list = moduleNodesMap.get(item.moduleId);
    if (!list) {
      list = [];
      moduleNodesMap.set(item.moduleId, list);
      moduleOrder.push(item.moduleId);
    }
    list.push(item);
  }

  const nodes: ExplorationNode[] = [];
  const domains: ExplorationDomain[] = [];
  const nodeByFile = new Map<string, ExplorationNode>();

  moduleOrder.forEach((moduleId, colIdx) => {
    const meta = inferModuleMeta(moduleId, graph);
    const items = moduleNodesMap.get(moduleId)!;
    const domainX = colIdx * COLUMN_PITCH;
    let maxNodeW = explorationNodeWidth;

    items.forEach((item, rowIdx) => {
      const isActive = item.file === activePrimary && item.kind !== "blast";
      const hasExpandedDetail =
        isActive && (item.focusedSymbols.length > 0 || Boolean(item.focusRangeLabel));
      const width = hasExpandedDetail ? activeFocusWidth : explorationNodeWidth;
      const height = hasExpandedDetail ? activeFocusHeight : explorationNodeHeight;
      maxNodeW = Math.max(maxNodeW, width);

      const node: ExplorationNode = {
        file: item.file,
        x: domainX + DOMAIN_PAD_X,
        y: DOMAIN_PAD_TOP + rowIdx * ROW_PITCH,
        width,
        height,
        moduleId,
        moduleColor: meta.color,
        kind: item.kind,
        steps: [...item.steps],
        firstStep: item.firstStep,
        latestStep: item.latestStep,
        visitedAt: item.visitedAt,
        newlyDiscovered: item.kind === "blast" || item.firstStep === activeIndex,
        active: isActive,
        affected: affectedSet.has(item.file),
        reason: item.reason,
        focusedSymbols: isActive ? item.focusedSymbols : [],
        focusRangeLabel: isActive ? item.focusRangeLabel : undefined
      };
      nodes.push(node);
      nodeByFile.set(item.file, node);
    });

    const lastNode = nodes[nodes.length - 1];
    const lastBottom = lastNode.y + lastNode.height;
    domains.push({
      id: moduleId,
      name: meta.name,
      color: meta.color,
      x: domainX,
      y: 0,
      width: maxNodeW + DOMAIN_PAD_X * 2,
      height: lastBottom + DOMAIN_PAD_BOTTOM,
      fileCount: items.length,
      col: colIdx
    });
  });

  // Edges only between currently visible nodes
  const edges: ExplorationEdge[] = [];
  const connectedPairs = new Set<string>();
  const markConnected = (a: string, b: string) => {
    connectedPairs.add(`${a}=>${b}`);
    connectedPairs.add(`${b}=>${a}`);
  };

  for (const edge of graph?.edges ?? []) {
    if (nodeByFile.has(edge.source) && nodeByFile.has(edge.target)) {
      edges.push({
        id: `dependency:${edge.id}`,
        from: edge.source,
        to: edge.target,
        kind: "dependency",
        relationship: edge.kind
      });
      markConnected(edge.source, edge.target);
    }
  }

  for (const trail of trails.values()) {
    if (!nodeByFile.has(trail.from) || !nodeByFile.has(trail.to)) continue;
    edges.push(trail);
    markConnected(trail.from, trail.to);
  }

  for (const clue of clues.values()) {
    if (!nodeByFile.has(clue.from) || !nodeByFile.has(clue.to)) continue;
    if (connectedPairs.has(`${clue.from}=>${clue.to}`)) continue;
    edges.push({
      id: `clue:${JSON.stringify([clue.from, clue.to])}`,
      from: clue.from,
      to: clue.to,
      kind: "clue",
      stepIndex: clue.stepIndex,
      summary: clue.reason,
      active: clue.stepIndex === activeIndex
    });
  }

  if (showBlast && activeRaw) {
    for (const file of affectedSet) {
      if (!nodeByFile.has(file)) continue;
      edges.push({
        id: `blast:${JSON.stringify([activeRaw.file, file])}`,
        from: activeRaw.file,
        to: file,
        kind: "blast"
      });
    }
  }

  // Disambiguate colliding basenames only when duplicates appear in visible graph
  const basenameCounts = new Map<string, number>();
  for (const node of nodes) {
    const base = basename(node.file);
    basenameCounts.set(base, (basenameCounts.get(base) ?? 0) + 1);
  }
  for (const node of nodes) {
    if ((basenameCounts.get(basename(node.file)) ?? 0) > 1) {
      node.displaySublabel = parentFolderHint(node.file);
    }
  }

  return { nodes, edges, domains, hiddenCandidates };
}
