import type {
  ArchitectureLayerId,
  CodeGraph,
  RepoModuleSummary,
  TourSession
} from "@thought-tour/shared";

export const BLUEPRINT_MOD_W = 248;
export const BLUEPRINT_MOD_H = 88;

const LAYER_PAD_X = 16;
const LAYER_PAD_TOP = 32;
const LAYER_PAD_BOTTOM = 14;
const MOD_GAP_X = 20;
const MOD_GAP_Y = 16;
const LAYER_GAP_Y = 24;

const LAYER_COLORS: Record<ArchitectureLayerId, string> = {
  entry: "#34d399",
  ui: "#38bdf8",
  orchestration: "#a78bfa",
  domain: "#2dd4bf",
  shared: "#fbbf24",
  infra: "#94a3b8"
};

export type BlueprintCoverageStatus = "active" | "visited" | "gap" | "unvisited";

export interface BlueprintLayerBand {
  id: ArchitectureLayerId;
  label: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  moduleCount: number;
}

export interface BlueprintModuleNode {
  id: string;
  name: string;
  layer: ArchitectureLayerId;
  role: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fileCount: number;
  entryFiles: string[];
  hubFiles: string[];
  keyExports: string[];
  dependsOn: string[];
  dependedBy: string[];
  coverageStatus: BlueprintCoverageStatus;
  visitedFileCount: number;
  stepIndices: number[];
  gapReason?: string;
}

export interface BlueprintFlowEdge {
  id: string;
  fromModule: string;
  toModule: string;
  edgeCount: number;
  sampleSymbols: string[];
  active: boolean;
  visited: boolean;
}

export interface BlueprintGraphResult {
  layers: BlueprintLayerBand[];
  modules: BlueprintModuleNode[];
  flows: BlueprintFlowEdge[];
  width: number;
  height: number;
}

export function buildBlueprintGraph(
  graph: CodeGraph | null,
  session: (Pick<TourSession, "activeStepIndex" | "steps"> & {
    dossier?: Pick<NonNullable<TourSession["dossier"]>, "coverageGaps" | "subGoals">
  }) | null
): BlueprintGraphResult {
  const blueprint = graph?.blueprint;
  if (!graph || !blueprint || !blueprint.modules.length) {
    return { layers: [], modules: [], flows: [], width: 0, height: 0 };
  }

  const nodeModuleByFile = new Map(graph.nodes.map((n) => [n.id, n.moduleId]));
  const inferModule = (file?: string): string | undefined => {
    if (!file) return undefined;
    const direct = nodeModuleByFile.get(file);
    if (direct) return direct;
    const parts = file.split("/").filter(Boolean);
    if (parts.length <= 1) return "root";
    if (
      (parts[0] === "apps" || parts[0] === "packages" || parts[0] === "src" || parts[0] === "services") &&
      parts.length >= 3
    ) {
      return `${parts[0]}/${parts[1]}`;
    }
    return parts[0];
  };

  const steps = session?.steps ?? [];
  const activeIdx =
    session && session.activeStepIndex >= 0 && session.steps.length
      ? Math.min(session.activeStepIndex, session.steps.length - 1)
      : -1;
  const activeModule = activeIdx >= 0 ? inferModule(steps[activeIdx]?.primaryFile) : undefined;

  const visitedFilesByMod = new Map<string, Set<string>>();
  const stepIndicesByMod = new Map<string, Set<number>>();
  steps.forEach((step, idx) => {
    const deep =
      step.actionKind === "read" ||
      step.actionKind === "edit" ||
      step.actionKind === "write" ||
      step.actionKind === "deps" ||
      (step.actionKind === "summary" && step.targetFiles.length > 0);
    if (!deep) return;
    const touched = new Set([step.primaryFile, ...step.targetFiles].filter((f): f is string => Boolean(f)));
    for (const file of touched) {
      const mod = inferModule(file);
      if (!mod) continue;
      let files = visitedFilesByMod.get(mod);
      if (!files) {
        files = new Set();
        visitedFilesByMod.set(mod, files);
      }
      files.add(file);
      let sIndices = stepIndicesByMod.get(mod);
      if (!sIndices) {
        sIndices = new Set();
        stepIndicesByMod.set(mod, sIndices);
      }
      sIndices.add(idx);
    }
  });

  const gapReasonByMod = new Map<string, string>();
  for (const gap of session?.dossier?.coverageGaps ?? []) {
    if (!gapReasonByMod.has(gap.area)) gapReasonByMod.set(gap.area, gap.reason);
  }
  for (const goal of session?.dossier?.subGoals ?? []) {
    if (goal.status !== "unvisited") continue;
    for (const modId of goal.moduleIds ?? []) {
      if (!gapReasonByMod.has(modId)) {
        gapReasonByMod.set(modId, goal.summary || "目标子模块尚未阅读实现");
      }
    }
  }

  const modSummaryMap = new Map<string, RepoModuleSummary>(blueprint.modules.map((m) => [m.id, m]));
  const rawLayers = blueprint.layers.length
    ? blueprint.layers
    : [
        {
          id: "domain" as const,
          label: "项目模块",
          moduleIds: blueprint.modules.map((m) => m.id)
        }
      ];

  const layerItems = rawLayers
    .map((layer) => ({
      ...layer,
      items: layer.moduleIds
        .map((id) => modSummaryMap.get(id))
        .filter((m): m is RepoModuleSummary => Boolean(m))
    }))
    .filter((layer) => layer.items.length > 0);

  const maxCols = layerItems.reduce((acc, layer) => Math.max(acc, Math.min(3, layer.items.length)), 1);
  const bandWidth =
    LAYER_PAD_X * 2 + maxCols * BLUEPRINT_MOD_W + Math.max(0, maxCols - 1) * MOD_GAP_X;

  const layers: BlueprintLayerBand[] = [];
  const modules: BlueprintModuleNode[] = [];
  const moduleById = new Map<string, BlueprintModuleNode>();
  let cursorY = 0;

  for (const layer of layerItems) {
    const color = LAYER_COLORS[layer.id] ?? "#8adac3";
    const cols = Math.min(3, layer.items.length);
    const rows = Math.max(1, Math.ceil(layer.items.length / cols));
    const bandHeight =
      LAYER_PAD_TOP + rows * BLUEPRINT_MOD_H + Math.max(0, rows - 1) * MOD_GAP_Y + LAYER_PAD_BOTTOM;

    const bandY = cursorY;
    layers.push({
      id: layer.id,
      label: layer.label,
      color,
      x: 0,
      y: bandY,
      width: bandWidth,
      height: bandHeight,
      moduleCount: layer.items.length
    });

    layer.items.forEach((mod, idx) => {
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const itemsInRow = row === rows - 1 ? layer.items.length - row * cols : cols;
      const rowContentW = itemsInRow * BLUEPRINT_MOD_W + Math.max(0, itemsInRow - 1) * MOD_GAP_X;
      const rowStartX = (bandWidth - rowContentW) / 2;
      const x = rowStartX + col * (BLUEPRINT_MOD_W + MOD_GAP_X);
      const y = bandY + LAYER_PAD_TOP + row * (BLUEPRINT_MOD_H + MOD_GAP_Y);

      const visitedCount = visitedFilesByMod.get(mod.id)?.size ?? 0;
      const stepIndices = [...(stepIndicesByMod.get(mod.id) ?? [])].sort((a, b) => a - b);
      const gapReason = gapReasonByMod.get(mod.id);
      let coverageStatus: BlueprintCoverageStatus = "unvisited";
      if (mod.id === activeModule) coverageStatus = "active";
      else if (visitedCount > 0) coverageStatus = "visited";
      else if (gapReason) coverageStatus = "gap";

      const node: BlueprintModuleNode = {
        id: mod.id,
        name: mod.name,
        layer: mod.layer,
        role: mod.role,
        color,
        x,
        y,
        width: BLUEPRINT_MOD_W,
        height: BLUEPRINT_MOD_H,
        fileCount: mod.fileCount,
        entryFiles: mod.entryFiles,
        hubFiles: mod.hubFiles,
        keyExports: mod.keyExports,
        dependsOn: mod.dependsOn,
        dependedBy: mod.dependedBy,
        coverageStatus,
        visitedFileCount: visitedCount,
        stepIndices,
        ...(gapReason ? { gapReason } : {})
      };
      modules.push(node);
      moduleById.set(mod.id, node);
    });

    cursorY = bandY + bandHeight + LAYER_GAP_Y;
  }

  const flows: BlueprintFlowEdge[] = [];
  for (const flow of blueprint.moduleFlows) {
    const src = moduleById.get(flow.fromModule);
    const tgt = moduleById.get(flow.toModule);
    if (!src || !tgt) continue;
    flows.push({
      id: `${flow.fromModule}->${flow.toModule}`,
      fromModule: flow.fromModule,
      toModule: flow.toModule,
      edgeCount: flow.edgeCount,
      sampleSymbols: flow.sampleSymbols,
      active: src.coverageStatus === "active" || tgt.coverageStatus === "active",
      visited:
        (src.coverageStatus === "active" || src.coverageStatus === "visited") &&
        (tgt.coverageStatus === "active" || tgt.coverageStatus === "visited")
    });
  }

  return {
    layers,
    modules,
    flows,
    width: bandWidth,
    height: Math.max(0, cursorY - LAYER_GAP_Y)
  };
}
