import {
  isNoisePath as isSharedNoisePath,
  type CodeEdge,
  type CodeGraph,
  type DiscoveredFileRole,
  type DiscoveredFileSignal,
  type StepActionKind,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

export const explorationNodeWidth = 308;
export const explorationNodeHeight = 78;
export const collapsedModuleNodeHeight = 58;
export const COLLAPSED_MODULE_PREFIX = "__module__:";
export const activeFocusWidth = 308;

export function isCollapsedModuleFile(file: string): boolean {
  return file.startsWith(COLLAPSED_MODULE_PREFIX);
}

export function extractCollapsedModuleId(file: string): string | null {
  return file.startsWith(COLLAPSED_MODULE_PREFIX)
    ? file.slice(COLLAPSED_MODULE_PREFIX.length)
    : null;
}
export const activeFocusHeight = 78;
export const satelliteNodeWidth = 204;
export const satelliteNodeHeight = 46;

const DOMAIN_PAD_X = 14;
const DOMAIN_PAD_TOP = 30;
const DOMAIN_PAD_BOTTOM = 12;
const DOMAIN_GAP_Y = 24;
const SPINE_ROW_GAP = 26;
const SATELLITE_GAP_X = 30;
const SATELLITE_ROW_GAP = 10;
const SATELLITE_COL_GAP = 12;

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

export type ExplorationRevealScope = "built" | "phase" | "active";

export interface ExplorationDomain {
  id: string;
  name: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fileCount: number;
  stepCount: number;
  row: number;
  col: number;
  active: boolean;
  upcoming: boolean;
  collapsed?: boolean;
}

export interface ExplorationCandidateSummary {
  file: string;
  reason?: string;
  firstStep: number;
  moduleId: string;
}

export interface ExplorationExcludedCandidate {
  file: string;
  stepIndex: number;
  reason: string;
  moduleId: string;
}

export interface ExplorationNode {
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  lane: "spine" | "satellite";
  moduleId: string;
  moduleColor: string;
  kind: ExplorationNodeKind;
  steps: number[];
  primarySteps: number[];
  firstStep: number;
  latestStep: number;
  visitedAt?: number;
  newlyDiscovered: boolean;
  isFrontier: boolean;
  active: boolean;
  activeRelated: boolean;
  upcoming: boolean;
  affected: boolean;
  excluded?: boolean;
  actionKind?: StepActionKind;
  summary?: string;
  reason?: string;
  focusedSymbols: string[];
  focusRangeLabel?: string;
  displaySublabel?: string;
  hasPivot?: boolean;
  phaseTitle?: string;
  inDegree: number;
  outDegree: number;
  lineCount?: number;
  isEntryPoint?: boolean;
  isCollapsedCluster?: boolean;
  collapsedFileCount?: number;
  collapsedFiles?: string[];
}

export interface ExplorationEdge {
  id: string;
  from: string;
  to: string;
  kind: "trail" | "dependency" | "clue" | "blast";
  active?: boolean;
  activeRelated?: boolean;
  reached?: boolean;
  upcoming?: boolean;
  fromStepIndex?: number;
  stepIndex?: number;
  label?: string;
  summary?: string;
  relationship?: CodeEdge["kind"];
  symbols?: string[];
  isPivot?: boolean;
  isParallel?: boolean;
  /** True when this trail hop starts a new conversation turn. */
  isNewTurn?: boolean;
  turnIndex?: number;
  phaseTitle?: string;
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
  excludedCandidates: ExplorationExcludedCandidate[];
}

export interface BuildExplorationOptions {
  showBlast?: boolean;
  showCandidates?: boolean;
  showExcluded?: boolean;
  revealScope?: ExplorationRevealScope;
  collapsedModules?: ReadonlySet<string>;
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

function fallbackGraphSymbols(file: string, graph: CodeGraph | null): string[] {
  const graphNode = graph?.nodes.find((n) => n.id === file);
  if (!graphNode?.symbols.length) return [];
  const exported = graphNode.symbols.filter((s) => s.exported).map((s) => s.name);
  const pool = exported.length ? exported : graphNode.symbols.map((s) => s.name);
  return [...new Set(pool)].slice(0, 2);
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

function cleanStepTitle(step: TourStep): string | undefined {
  const raw =
    step.narrator?.title?.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() ||
    step.toolSummary?.trim();
  return clipSummary(raw, 56);
}

function normalizeReasoning(raw?: string): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function areParallelTurnSteps(a?: TourStep, b?: TourStep): boolean {
  if (!a || !b) return false;
  const ra = normalizeReasoning(a.rawReasoning);
  const rb = normalizeReasoning(b.rawReasoning);
  return ra.length >= 20 && ra === rb;
}

function extractTargetClue(step: TourStep): string | undefined {
  const args = step.toolArgs;
  if (args) {
    for (const key of ["name", "symbol", "pattern", "query"] as const) {
      const val = args[key];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed && trimmed.length <= 32 && !/[\r\n]|\s{2,}/.test(trimmed)) {
          return trimmed;
        }
      }
    }
  }
  const sym = step.focusRange?.symbolName?.trim();
  return sym || undefined;
}

function buildTrailLabel(
  step: TourStep,
  isParallel: boolean,
  isNewTurn = false
): string | undefined {
  const baseLabel = (step.narrator?.transitionLabel || step.transitionLabel)?.trim();
  const clue = extractTargetClue(step);
  if (isNewTurn) {
    const turnTag = `第 ${step.turnIndex ?? 2} 轮`;
    const suffix = clue ?? baseLabel;
    return suffix ? `${turnTag} · ${clipSummary(suffix, 20)}` : `${turnTag} · 新对话`;
  }
  if (isParallel) {
    const suffix = clue ?? baseLabel;
    return suffix ? `⇄ 并行 · ${clipSummary(suffix, 24)}` : "⇄ 并行";
  }
  if (baseLabel) {
    if (clue && !baseLabel.includes(clue) && baseLabel.length + clue.length <= 26) {
      return `${baseLabel} · ${clue}`;
    }
    return baseLabel;
  }
  if (clue) {
    return `→ ${clipSummary(clue, 24)}`;
  }
  return undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findDiscardedHypothesisMention(
  file: string,
  discardedEntries: Array<{ stepIndex: number; text: string }>
): string | undefined {
  if (!discardedEntries.length) return undefined;
  const base = basename(file);
  const baseRe = base.includes(".")
    ? new RegExp(`(?:^|[^A-Za-z0-9_./\\\\-])${escapeRegExp(base)}(?:$|[^A-Za-z0-9_.-])`)
    : null;
  for (const entry of discardedEntries) {
    if (entry.text.includes(file) || (baseRe && baseRe.test(entry.text))) {
      return clipSummary(entry.text, 72);
    }
  }
  return undefined;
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
    const astEdges = (graph?.symbolEdges ?? []).filter(
      (se) => se.sourceFile === edge.from && se.targetFile === edge.to
    );
    let symbolsHint: string | undefined;
    if (astEdges.length > 0) {
      const calls = astEdges
        .slice(0, 3)
        .map((se) => `${se.sourceSymbol ? `${se.sourceSymbol}→` : ""}${se.targetSymbol}`);
      symbolsHint = `调用/引用：${[...new Set(calls)].join(" · ")}`;
    } else if (edge.symbols?.length) {
      symbolsHint = `导入符号：${edge.symbols.slice(0, 4).join(" · ")}`;
    } else {
      const targetSymbols = graph?.nodes
        .find((n) => n.id === edge.to)
        ?.symbols.slice(0, 3)
        .map((s) => s.name)
        .filter(Boolean);
      symbolsHint = targetSymbols?.length
        ? `目标符号：${targetSymbols.join(" · ")}`
        : undefined;
    }
    return { badge, direction, detail, symbolsHint };
  }

  if (edge.kind === "trail") {
    const stepSpan =
      typeof edge.fromStepIndex === "number" && typeof edge.stepIndex === "number"
        ? `第 ${edge.fromStepIndex + 1}→${edge.stepIndex + 1} 步`
        : typeof edge.stepIndex === "number"
          ? `第 ${edge.stepIndex + 1} 步`
          : "探索跳转";
    const badge = edge.isNewTurn
      ? `新轮次 · 第 ${edge.turnIndex ?? 2} 轮 · ${stepSpan}`
      : edge.isPivot
        ? edge.isParallel
          ? `探索转折（并行）· ${stepSpan}`
          : `探索转折 · ${stepSpan}`
        : edge.isParallel
          ? `并行探索 · ${stepSpan}`
          : `探索轨迹 · ${stepSpan}`;
    const label = edge.label?.trim();
    const summary = edge.summary?.trim();
    const baseDetail =
      label && summary && !summary.startsWith(label)
        ? `${label}：${summary}`
        : summary || label || "模型按阅读顺序从上一个文件跳转到当前文件";
    const detail =
      edge.isParallel && !baseDetail.includes("并行")
        ? `${baseDetail}（同回合并行探索）`
        : baseDetail;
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

interface StepNodeDetail {
  summary?: string;
  actionKind: StepActionKind;
  symbols: string[];
  rangeLabel?: string;
  reason?: string;
}

interface RawDiscovery {
  file: string;
  moduleId: string;
  kind: ExplorationNodeKind;
  steps: number[];
  primarySteps: number[];
  firstStep: number;
  latestStep: number;
  visitedAt?: number;
  reason?: string;
  focusedSymbols: string[];
  focusRangeLabel?: string;
  perStep: Map<number, StepNodeDetail>;
}

interface TrailAccum {
  edge: ExplorationEdge;
  earliestStep: number;
}

function selectStepDetail(
  item: RawDiscovery,
  isActive: boolean,
  activeIndex: number
): StepNodeDetail | undefined {
  if (isActive && item.perStep.has(activeIndex)) {
    return item.perStep.get(activeIndex);
  }
  const primarySet = new Set(item.primarySteps);
  const entries = [...item.perStep.entries()].sort((a, b) => a[0] - b[0]);

  for (let i = entries.length - 1; i >= 0; i--) {
    const [idx, detail] = entries[i];
    if (idx <= activeIndex && primarySet.has(idx)) return detail;
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const [idx, detail] = entries[i];
    if (idx <= activeIndex) return detail;
  }
  for (const [idx, detail] of entries) {
    if (primarySet.has(idx)) return detail;
  }
  return entries[0]?.[1];
}

export function buildExplorationGraph(
  graph: CodeGraph | null,
  session: (Pick<TourSession, "repoRoot" | "activeStepIndex" | "steps"> & {
    dossier?: Pick<NonNullable<TourSession["dossier"]>, "phases" | "structuredPivots">
  }) | null,
  options: boolean | BuildExplorationOptions = false
): ExplorationGraphResult {
  const showBlast = typeof options === "boolean" ? options : Boolean(options.showBlast);
  const showCandidates =
    typeof options === "boolean" ? false : Boolean(options.showCandidates);
  const showExcluded =
    typeof options === "boolean" ? false : Boolean(options.showExcluded);
  const revealScope: ExplorationRevealScope =
    typeof options === "boolean" ? "built" : (options.revealScope ?? "built");

  if (
    !session ||
    session.activeStepIndex < 0 ||
    !session.steps.length ||
    (graph && session.repoRoot !== graph.repoRoot)
  ) {
    return { nodes: [], edges: [], domains: [], hiddenCandidates: [], excludedCandidates: [] };
  }

  const activeIndex = Math.min(session.activeStepIndex, session.steps.length - 1);
  const activePhase = session.dossier?.phases.find(
    (p) => activeIndex >= p.startStep && activeIndex <= p.endStep
  );
  const minBuildIndex =
    revealScope === "phase" && activePhase ? Math.max(0, activePhase.startStep) : 0;
  const maxBuildIndex =
    revealScope === "active"
      ? activeIndex
      : revealScope === "phase" && activePhase
        ? Math.min(session.steps.length - 1, activePhase.endStep)
        : session.steps.length - 1;
  const activeStep = session.steps[activeIndex];
  const activeSignals = extractStepSignals(activeStep);
  const activePrimary = activeSignals.primary?.file ?? activeStep.primaryFile;

  const activeStepFiles = new Set<string>();
  if (activeSignals.primary?.file) activeStepFiles.add(activeSignals.primary.file);
  for (const rel of activeSignals.related) activeStepFiles.add(rel.file);
  for (const f of activeStep.targetFiles) {
    if (f) activeStepFiles.add(f);
  }
  for (const hit of activeStep.searchHits ?? []) {
    if (hit.file) activeStepFiles.add(hit.file);
  }

  const pivotSteps = new Set<number>(
    (session.dossier?.structuredPivots ?? []).map((p) => p.stepIndex)
  );
  session.steps.forEach((st, idx) => {
    if (st.narrator.discardedHypothesis?.trim()) pivotSteps.add(idx);
  });
  const phaseTitleForStep = (stepIdx: number): string | undefined =>
    session.dossier?.phases.find((p) => stepIdx >= p.startStep && stepIdx <= p.endStep)?.title;

  const graphNodeByFile = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
  const discoveries = new Map<string, RawDiscovery>();
  const primaryFiles = new Set<string>();
  const trails = new Map<string, TrailAccum>();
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
    isPrimary: boolean,
    reason?: string
  ) {
    const sym = extractSymbolsForStep(file, step, graph);
    const stepSummary = isPrimary
      ? cleanStepTitle(step)
      : clipSummary(reason, 56) ?? cleanStepTitle(step);
    const existing = discoveries.get(file);

    if (existing) {
      if (!existing.steps.includes(index)) {
        existing.steps.push(index);
      }
      if (isPrimary && !existing.primarySteps.includes(index)) {
        existing.primarySteps.push(index);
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
        existing.focusedSymbols = sym.symbols.length ? sym.symbols : existing.focusedSymbols;
        existing.focusRangeLabel = sym.rangeLabel ?? existing.focusRangeLabel;
      }
      const prevDetail = existing.perStep.get(index);
      if (!prevDetail || isPrimary) {
        existing.perStep.set(index, {
          summary: stepSummary,
          actionKind: step.actionKind,
          symbols: sym.symbols,
          rangeLabel: sym.rangeLabel,
          reason
        });
      }
      return;
    }

    const isDeep = kind === "visited" || kind === "edited";
    const perStep = new Map<number, StepNodeDetail>();
    perStep.set(index, {
      summary: stepSummary,
      actionKind: step.actionKind,
      symbols: sym.symbols,
      rangeLabel: sym.rangeLabel,
      reason
    });

    discoveries.set(file, {
      file,
      moduleId: inferModuleId(file, graph),
      kind,
      steps: [index],
      primarySteps: isPrimary ? [index] : [],
      firstStep: index,
      latestStep: index,
      visitedAt: isDeep ? index : undefined,
      reason,
      focusedSymbols: sym.symbols,
      focusRangeLabel: sym.rangeLabel,
      perStep
    });
  }

  for (let index = minBuildIndex; index <= maxBuildIndex; index++) {
    const step = session.steps[index];
    const signals = extractStepSignals(step);
    const primary = signals.primary?.file;
    if (primary) {
      primaryFiles.add(primary);
      recordDiscovery(primary, index, signals.primary!.kind, step, true, signals.primary!.reason);
    }

    const anchorForClues = primary ?? previousFile;
    for (const rel of signals.related) {
      const existedBefore = discoveries.has(rel.file);
      recordDiscovery(rel.file, index, rel.kind, step, false, rel.reason);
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
      const prevStep =
        typeof previousStepIndex === "number" ? session.steps[previousStepIndex] : undefined;
      const isNewTurn = Boolean(
        prevStep &&
          typeof prevStep.turnIndex === "number" &&
          typeof step.turnIndex === "number" &&
          prevStep.turnIndex > 0 &&
          step.turnIndex > 0 &&
          prevStep.turnIndex !== step.turnIndex
      );
      const isParallel =
        !isNewTurn &&
        typeof previousStepIndex === "number" &&
        (index === previousStepIndex + 1
          ? areParallelTurnSteps(prevStep, step)
          : areParallelTurnSteps(prevStep, step) &&
            areParallelTurnSteps(session.steps[index - 1], step));
      const label = buildTrailLabel(step, isParallel, isNewTurn);
      const summary = clipSummary(
        isNewTurn && step.turnPrompt
          ? `第 ${step.turnIndex} 轮新对话：${step.turnPrompt}`
          : step.narrator?.why || step.narrator?.title || step.toolSummary,
        110
      );
      const existing = trails.get(id);
      const earliestStep = existing?.earliestStep ?? index;
      const isActiveHop = index === activeIndex;
      const isPivot = pivotSteps.has(index);
      const phaseTitle = phaseTitleForStep(index);

      if (isActiveHop) {
        trails.set(id, {
          earliestStep,
          edge: {
            id,
            from: previousFile,
            to: primary,
            kind: "trail",
            fromStepIndex: previousStepIndex,
            stepIndex: index,
            active: true,
            label,
            summary,
            ...(isPivot ? { isPivot: true } : {}),
            ...(isParallel ? { isParallel: true } : {}),
            ...(isNewTurn ? { isNewTurn: true, turnIndex: step.turnIndex } : {}),
            ...(phaseTitle ? { phaseTitle } : {})
          }
        });
      } else if (existing?.edge.active) {
        // Keep the active step's hop intact instead of letting later traversals overwrite it.
      } else if (!existing || index <= activeIndex) {
        trails.set(id, {
          earliestStep,
          edge: {
            id,
            from: previousFile,
            to: primary,
            kind: "trail",
            fromStepIndex: previousStepIndex,
            stepIndex: index,
            active: false,
            label,
            summary,
            ...(isPivot || existing?.edge.isPivot ? { isPivot: true } : {}),
            ...(isParallel ? { isParallel: true } : {}),
            ...(isNewTurn ? { isNewTurn: true, turnIndex: step.turnIndex } : {}),
            ...(phaseTitle ? { phaseTitle } : {})
          }
        });
      }
    }
    if (primary) {
      previousFile = primary;
      previousStepIndex = index;
    }
  }

  // Identify excluded noise candidates (tests/, runs/, scripts/, etc., or discardedHypothesis mentions)
  // that stayed strictly `candidate` and are not the active step's primary focus.
  const discardedEntries: Array<{ stepIndex: number; text: string }> = [];
  for (let idx = minBuildIndex; idx <= maxBuildIndex; idx++) {
    const dh = session.steps[idx]?.narrator?.discardedHypothesis?.trim();
    if (dh) discardedEntries.push({ stepIndex: idx, text: dh });
  }
  const excludedFiles = new Set<string>();
  const excludedReasons = new Map<string, string>();
  for (const d of discoveries.values()) {
    if (d.kind !== "candidate" || d.file === activePrimary) continue;
    const isNoisePath = isSharedNoisePath(d.file);
    const discardedReason = findDiscardedHypothesisMention(d.file, discardedEntries);
    if (isNoisePath || discardedReason) {
      excludedFiles.add(d.file);
      excludedReasons.set(
        d.file,
        d.reason?.trim() || discardedReason || "非核心路径（测试/脚本/运行产物）"
      );
    }
  }

  // Spine nodes = non-candidate discoveries or any file anchored as a step's primary focus (excluding folded noise).
  // Secondary unread candidates fold into hiddenCandidates once spine nodes exist, keeping the graph clean.
  const spineFiles = new Set<string>();
  for (const d of discoveries.values()) {
    if (!excludedFiles.has(d.file) && (d.kind !== "candidate" || primaryFiles.has(d.file))) {
      spineFiles.add(d.file);
    }
  }
  const hasSpine = spineFiles.size > 0;
  const visibleDiscoveries: RawDiscovery[] = [];
  const hiddenCandidates: ExplorationCandidateSummary[] = [];
  const excludedCandidates: ExplorationExcludedCandidate[] = [];

  for (const d of discoveries.values()) {
    if (excludedFiles.has(d.file)) {
      excludedCandidates.push({
        file: d.file,
        stepIndex: d.firstStep,
        reason: excludedReasons.get(d.file) ?? "非核心路径（测试/脚本/运行产物）",
        moduleId: d.moduleId
      });
      if (showExcluded) {
        visibleDiscoveries.push(d);
      }
      continue;
    }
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

  // Group visible nodes into emergent module bands stacked vertically in first-discovery order.
  // Within each module: spine chain first (down the primary column), then candidates & blast satellites in a neat right lane.
  const orderedForModules: RawDiscovery[] = [
    ...visibleDiscoveries.filter((d) => spineFiles.has(d.file)),
    ...visibleDiscoveries.filter((d) => !spineFiles.has(d.file)),
    ...blastExtra.map(
      (b): RawDiscovery => ({
        file: b.file,
        moduleId: b.moduleId,
        kind: "blast",
        steps: [],
        primarySteps: [],
        firstStep: activeIndex,
        latestStep: activeIndex,
        focusedSymbols: [],
        perStep: new Map()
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
  const fileToVisibleId = new Map<string, string>();
  const collapsedModules = typeof options === "object" && options ? options.collapsedModules : undefined;
  let cursorY = 0;

  moduleOrder.forEach((moduleId, rowIdx) => {
    const meta = inferModuleMeta(moduleId, graph);
    const items = moduleNodesMap.get(moduleId)!;
    const domainX = 0;
    const domainY = cursorY;

    const spineItems = items.filter((d) => spineFiles.has(d.file) && d.kind !== "blast");
    const satelliteItems = items.filter((d) => !spineFiles.has(d.file) || d.kind === "blast");

    let maxRight = domainX + explorationNodeWidth + DOMAIN_PAD_X;
    let maxBottom = domainY + DOMAIN_PAD_TOP;
    const domainNodes: ExplorationNode[] = [];
    const uniqueSteps = new Set<number>();

    if (collapsedModules?.has(moduleId) && items.length > 0) {
      const clusterFile = `${COLLAPSED_MODULE_PREFIX}${moduleId}`;
      const stepSet = new Set<number>();
      const primaryStepSet = new Set<number>();
      let bestKind: ExplorationNodeKind = items[0].kind;
      let firstStep = Infinity;
      let latestStep = -1;
      let visitedAt: number | undefined;
      let isActive = false;
      let isActiveRelated = false;
      let isAffected = false;
      let hasPivot = false;
      let isFrontier = false;
      let newlyDiscovered = false;
      const symSet = new Set<string>();
      let totalIn = 0;
      let totalOut = 0;

      for (const item of items) {
        fileToVisibleId.set(item.file, clusterFile);
        for (const s of item.steps) {
          stepSet.add(s);
          uniqueSteps.add(s);
          if (pivotSteps.has(s)) hasPivot = true;
        }
        for (const ps of item.primarySteps) primaryStepSet.add(ps);
        if (KIND_PRIORITY[item.kind] > KIND_PRIORITY[bestKind]) bestKind = item.kind;
        if (item.firstStep < firstStep) firstStep = item.firstStep;
        if (item.latestStep > latestStep) latestStep = item.latestStep;
        if (item.visitedAt !== undefined && (visitedAt === undefined || item.visitedAt < visitedAt)) {
          visitedAt = item.visitedAt;
        }
        if (item.file === activePrimary && item.kind !== "blast") isActive = true;
        if (activeStepFiles.has(item.file) && item.kind !== "blast") isActiveRelated = true;
        if (affectedSet.has(item.file)) isAffected = true;
        if (item.kind !== "blast" && item.latestStep === session.steps.length - 1) isFrontier = true;
        if (item.kind === "blast" || item.firstStep === maxBuildIndex) newlyDiscovered = true;
        for (const sym of item.focusedSymbols) {
          if (symSet.size < 2) symSet.add(sym);
        }
        const gn = graphNodeByFile.get(item.file);
        if (gn) {
          totalIn += gn.inDegree;
          totalOut += gn.outDegree;
        }
      }

      const sortedSteps = [...stepSet].sort((a, b) => a - b);
      const sortedPrimarySteps = [...primaryStepSet].sort((a, b) => a - b);
      const previewNames = items
        .slice(0, 2)
        .map((it) => basename(it.file))
        .join("、");
      const summary = `已折叠 ${items.length} 个文件：${previewNames}${items.length > 2 ? " 等" : ""}`;
      const upcoming = items.every((it) => it.kind !== "blast" && it.firstStep > activeIndex);

      const clusterNode: ExplorationNode = {
        file: clusterFile,
        x: domainX + DOMAIN_PAD_X,
        y: domainY + DOMAIN_PAD_TOP,
        width: explorationNodeWidth,
        height: collapsedModuleNodeHeight,
        lane: "spine",
        moduleId,
        moduleColor: meta.color,
        kind: bestKind,
        steps: sortedSteps,
        primarySteps: sortedPrimarySteps,
        firstStep: Number.isFinite(firstStep) ? firstStep : activeIndex,
        latestStep: latestStep >= 0 ? latestStep : activeIndex,
        visitedAt,
        newlyDiscovered,
        isFrontier,
        active: isActive,
        activeRelated: !isActive && isActiveRelated,
        upcoming,
        affected: isAffected,
        summary,
        focusedSymbols: [...symSet],
        hasPivot,
        phaseTitle: phaseTitleForStep(isActive ? activeIndex : Math.max(0, latestStep)),
        inDegree: totalIn,
        outDegree: totalOut,
        isCollapsedCluster: true,
        collapsedFileCount: items.length,
        collapsedFiles: items.map((it) => it.file)
      };

      nodes.push(clusterNode);
      domainNodes.push(clusterNode);
      nodeByFile.set(clusterFile, clusterNode);
      maxRight = Math.max(maxRight, clusterNode.x + clusterNode.width);
      maxBottom = Math.max(maxBottom, clusterNode.y + clusterNode.height);

      const domainWidth = Math.max(
        explorationNodeWidth + DOMAIN_PAD_X * 2,
        maxRight - domainX + DOMAIN_PAD_X
      );
      const domainHeight = maxBottom - domainY + DOMAIN_PAD_BOTTOM;

      domains.push({
        id: moduleId,
        name: meta.name,
        color: meta.color,
        x: domainX,
        y: domainY,
        width: domainWidth,
        height: domainHeight,
        fileCount: items.length,
        stepCount: uniqueSteps.size,
        row: rowIdx,
        col: 0,
        active: clusterNode.active || clusterNode.activeRelated,
        upcoming: clusterNode.upcoming,
        collapsed: true
      });

      cursorY = domainY + domainHeight + DOMAIN_GAP_Y;
      return;
    }

    const buildNode = (
      item: RawDiscovery,
      x: number,
      y: number,
      width: number,
      height: number,
      lane: "spine" | "satellite"
    ): ExplorationNode => {
      for (const s of item.steps) uniqueSteps.add(s);
      const isActive = item.file === activePrimary && item.kind !== "blast";
      const activeRelated =
        !isActive && activeStepFiles.has(item.file) && item.kind !== "blast";
      const upcoming = item.kind !== "blast" && item.firstStep > activeIndex;
      const isFrontier =
        item.kind !== "blast" && item.latestStep === session.steps.length - 1;
      const chosen = selectStepDetail(item, isActive, activeIndex);
      const graphNode = graphNodeByFile.get(item.file);
      const focusedSymbols = chosen?.symbols.length
        ? chosen.symbols
        : item.focusedSymbols.length
          ? item.focusedSymbols
          : fallbackGraphSymbols(item.file, graph);
      const focusRangeLabel = chosen?.rangeLabel ?? item.focusRangeLabel;
      const isExcluded = excludedFiles.has(item.file);
      const summary =
        chosen?.summary ??
        item.reason ??
        (isExcluded ? excludedReasons.get(item.file) : undefined) ??
        clipSummary(chosen?.reason, 56);

      const node: ExplorationNode = {
        file: item.file,
        x,
        y,
        width,
        height,
        lane,
        moduleId,
        moduleColor: meta.color,
        kind: item.kind,
        steps: [...item.steps],
        primarySteps: [...item.primarySteps],
        firstStep: item.firstStep,
        latestStep: item.latestStep,
        visitedAt: item.visitedAt,
        newlyDiscovered: item.kind === "blast" || item.firstStep === maxBuildIndex,
        isFrontier,
        active: isActive,
        activeRelated,
        upcoming,
        affected: affectedSet.has(item.file),
        ...(isExcluded ? { excluded: true } : {}),
        actionKind: chosen?.actionKind,
        summary,
        reason: item.reason,
        focusedSymbols,
        focusRangeLabel,
        hasPivot: item.steps.some((s) => pivotSteps.has(s)),
        phaseTitle: phaseTitleForStep(isActive ? activeIndex : item.latestStep),
        inDegree: graphNode?.inDegree ?? 0,
        outDegree: graphNode?.outDegree ?? 0,
        lineCount: graphNode?.lineCount,
        isEntryPoint: graphNode?.isEntryPoint
      };
      maxRight = Math.max(maxRight, x + width);
      maxBottom = Math.max(maxBottom, y + height);
      nodes.push(node);
      domainNodes.push(node);
      nodeByFile.set(item.file, node);
      fileToVisibleId.set(item.file, item.file);
      return node;
    };

    spineItems.forEach((item, i) => {
      buildNode(
        item,
        domainX + DOMAIN_PAD_X,
        domainY + DOMAIN_PAD_TOP + i * (explorationNodeHeight + SPINE_ROW_GAP),
        explorationNodeWidth,
        explorationNodeHeight,
        "spine"
      );
    });

    const satBaseX =
      spineItems.length > 0
        ? domainX + DOMAIN_PAD_X + explorationNodeWidth + SATELLITE_GAP_X
        : domainX + DOMAIN_PAD_X;
    const satRowsPerCol = Math.max(6, Math.min(10, Math.max(spineItems.length, 6)));

    satelliteItems.forEach((item, idx) => {
      const satCol = Math.floor(idx / satRowsPerCol);
      const satRow = idx % satRowsPerCol;
      buildNode(
        item,
        satBaseX + satCol * (satelliteNodeWidth + SATELLITE_COL_GAP),
        domainY + DOMAIN_PAD_TOP + satRow * (satelliteNodeHeight + SATELLITE_ROW_GAP),
        satelliteNodeWidth,
        satelliteNodeHeight,
        "satellite"
      );
    });

    const domainWidth = Math.max(
      explorationNodeWidth + DOMAIN_PAD_X * 2,
      maxRight - domainX + DOMAIN_PAD_X
    );
    const domainHeight = maxBottom - domainY + DOMAIN_PAD_BOTTOM;

    domains.push({
      id: moduleId,
      name: meta.name,
      color: meta.color,
      x: domainX,
      y: domainY,
      width: domainWidth,
      height: domainHeight,
      fileCount: items.length,
      stepCount: uniqueSteps.size,
      row: rowIdx,
      col: 0,
      active: domainNodes.some((n) => n.active || n.activeRelated),
      upcoming: domainNodes.length > 0 && domainNodes.every((n) => n.upcoming)
    });

    cursorY = domainY + domainHeight + DOMAIN_GAP_Y;
  });

  // Edges only between currently visible nodes (re-routing through collapsed module clusters)
  const edges: ExplorationEdge[] = [];
  const connectedPairs = new Set<string>();
  const emittedEdgeKeys = new Set<string>();
  const markConnected = (a: string, b: string) => {
    connectedPairs.add(`${a}=>${b}`);
    connectedPairs.add(`${b}=>${a}`);
  };
  const resolveVisible = (file: string): string | undefined => {
    const mapped = fileToVisibleId.get(file);
    return mapped && nodeByFile.has(mapped) ? mapped : undefined;
  };

  for (const edge of graph?.edges ?? []) {
    const fromId = resolveVisible(edge.source);
    const toId = resolveVisible(edge.target);
    if (!fromId || !toId || fromId === toId) continue;
    const dedupeKey = `dependency:${fromId}=>${toId}`;
    if (emittedEdgeKeys.has(dedupeKey)) continue;
    emittedEdgeKeys.add(dedupeKey);
    const fromNode = nodeByFile.get(fromId)!;
    const toNode = nodeByFile.get(toId)!;
    const upcoming = fromNode.upcoming || toNode.upcoming;
    edges.push({
      id: `dependency:${fromId}=>${toId}`,
      from: fromId,
      to: toId,
      kind: "dependency",
      relationship: edge.kind,
      ...(edge.symbols?.length ? { symbols: edge.symbols } : {}),
      activeRelated: Boolean(
        activePrimary && (edge.source === activePrimary || edge.target === activePrimary)
      ),
      upcoming,
      reached: !upcoming
    });
    markConnected(fromId, toId);
  }

  for (const trail of trails.values()) {
    const { edge, earliestStep } = trail;
    const fromId = resolveVisible(edge.from);
    const toId = resolveVisible(edge.to);
    if (!fromId || !toId || fromId === toId) continue;
    const dedupeKey = `trail:${fromId}=>${toId}`;
    if (emittedEdgeKeys.has(dedupeKey)) continue;
    emittedEdgeKeys.add(dedupeKey);
    const upcoming = earliestStep > activeIndex;
    edges.push({
      ...edge,
      id: fromId === edge.from && toId === edge.to ? edge.id : `trail:${JSON.stringify([fromId, toId])}`,
      from: fromId,
      to: toId,
      reached: earliestStep <= activeIndex,
      upcoming
    });
    markConnected(fromId, toId);
  }

  for (const clue of clues.values()) {
    const fromId = resolveVisible(clue.from);
    const toId = resolveVisible(clue.to);
    if (!fromId || !toId || fromId === toId) continue;
    if (connectedPairs.has(`${fromId}=>${toId}`)) continue;
    const dedupeKey = `clue:${fromId}=>${toId}`;
    if (emittedEdgeKeys.has(dedupeKey)) continue;
    emittedEdgeKeys.add(dedupeKey);
    const upcoming = clue.stepIndex > activeIndex;
    edges.push({
      id: `clue:${JSON.stringify([fromId, toId])}`,
      from: fromId,
      to: toId,
      kind: "clue",
      stepIndex: clue.stepIndex,
      summary: clue.reason,
      active: clue.stepIndex === activeIndex,
      upcoming,
      reached: !upcoming
    });
  }

  if (showBlast && activeRaw) {
    const activeVisibleId = resolveVisible(activeRaw.file);
    for (const file of affectedSet) {
      const targetVisibleId = resolveVisible(file);
      if (!activeVisibleId || !targetVisibleId || activeVisibleId === targetVisibleId) continue;
      const dedupeKey = `blast:${activeVisibleId}=>${targetVisibleId}`;
      if (emittedEdgeKeys.has(dedupeKey)) continue;
      emittedEdgeKeys.add(dedupeKey);
      edges.push({
        id: `blast:${JSON.stringify([activeVisibleId, targetVisibleId])}`,
        from: activeVisibleId,
        to: targetVisibleId,
        kind: "blast",
        active: true,
        reached: true,
        upcoming: false
      });
    }
  }

  // Disambiguate colliding basenames when duplicates appear in visible graph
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

  return { nodes, edges, domains, hiddenCandidates, excludedCandidates };
}
