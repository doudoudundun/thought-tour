import type {
  CodeEdge,
  CodeGraph,
  DiscoveredFileRole,
  DiscoveredFileSignal,
  TourSession,
  TourStep
} from "@thought-tour/shared";

export const explorationNodeWidth = 176;
export const explorationNodeHeight = 40;
const columnGap = 244;
const rowGap = 82;

export type ExplorationNodeKind =
  | "candidate"
  | "visited"
  | "dependency"
  | "edited"
  | "blast";

interface Slot {
  column: number;
  row: number;
}

export interface ExplorationNode {
  file: string;
  x: number;
  y: number;
  kind: ExplorationNodeKind;
  steps: number[];
  firstStep: number;
  latestStep: number;
  visitedAt?: number;
  newlyDiscovered: boolean;
  active: boolean;
  affected: boolean;
  reason?: string;
  displaySublabel?: string;
}

export interface ExplorationEdge {
  id: string;
  from: string;
  to: string;
  kind: "trail" | "dependency" | "clue" | "blast";
  active?: boolean;
  stepIndex?: number;
  label?: string;
  relationship?: CodeEdge["kind"];
}

export interface ExplorationGraphResult {
  nodes: ExplorationNode[];
  edges: ExplorationEdge[];
}

const columnCount = 5;
const occupiedKey = (column: number, row: number) => `${column}:${row}`;

const KIND_PRIORITY: Record<ExplorationNodeKind, number> = {
  blast: 0,
  candidate: 1,
  dependency: 2,
  visited: 3,
  edited: 4
};

function reserveSlot(occupied: Set<string>, parent?: Slot): Slot {
  const preferred = parent
    ? {
        column: (parent.column + 1) % columnCount,
        row: parent.row + Number(parent.column === columnCount - 1)
      }
    : { column: 0, row: 0 };
  // Search outwards from the parent's next column, filling the closest free cell.
  // Reserving cells in discovery order means a later step cannot move an earlier node.
  for (let distance = 0; ; distance++) {
    for (let horizontal = 0; horizontal <= Math.min(distance, columnCount - 1); horizontal++) {
      const vertical = distance - horizontal;
      for (const column of horizontal
        ? [preferred.column + horizontal, preferred.column - horizontal]
        : [preferred.column]) {
        if (column < 0 || column >= columnCount) continue;
        for (const row of vertical
          ? [preferred.row + vertical, preferred.row - vertical]
          : [preferred.row]) {
          const key = occupiedKey(column, row);
          if (occupied.has(key)) continue;
          occupied.add(key);
          return { column, row };
        }
      }
    }
  }
}

function createNode(
  file: string,
  slot: Slot,
  kind: ExplorationNodeKind,
  steps: number[],
  activeIndex: number,
  reason?: string
): ExplorationNode {
  const firstStep = steps[0] ?? activeIndex;
  const isDeep = kind === "visited" || kind === "edited";
  return {
    file,
    x: slot.column * columnGap,
    y: slot.row * rowGap,
    kind,
    steps: [...steps],
    firstStep,
    latestStep: steps[steps.length - 1] ?? activeIndex,
    visitedAt: isDeep ? firstStep : undefined,
    newlyDiscovered: kind === "blast" || firstStep === activeIndex,
    active: false,
    affected: false,
    reason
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

  // Fallback for legacy steps without structured `discoveredFiles`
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

export function buildExplorationGraph(
  graph: CodeGraph | null,
  session: TourSession | null,
  showBlast = false
): ExplorationGraphResult {
  const discoveries = new Map<string, { node: ExplorationNode; slot: Slot }>();
  const occupied = new Set<string>();
  const trails = new Map<string, ExplorationEdge>();
  const clues = new Map<string, { from: string; to: string; stepIndex: number }>();
  const edges: ExplorationEdge[] = [];

  if (
    !session ||
    session.activeStepIndex < 0 ||
    !session.steps.length ||
    (graph && session.repoRoot !== graph.repoRoot)
  ) {
    return { nodes: [], edges };
  }

  const activeIndex = Math.min(session.activeStepIndex, session.steps.length - 1);
  const activeStep = session.steps[activeIndex];
  let previousFile: string | undefined;

  function discover(
    file: string,
    index: number,
    kind: ExplorationNodeKind,
    parent?: Slot,
    reason?: string
  ): Slot {
    const existing = discoveries.get(file);
    if (existing) {
      if (!existing.node.steps.includes(index)) {
        existing.node.steps.push(index);
      }
      existing.node.latestStep = index;
      if (KIND_PRIORITY[kind] > KIND_PRIORITY[existing.node.kind]) {
        existing.node.kind = kind;
      }
      if (kind === "visited" || kind === "edited") {
        existing.node.visitedAt ??= index;
      }
      if (reason && (KIND_PRIORITY[kind] >= KIND_PRIORITY[existing.node.kind] || !existing.node.reason)) {
        existing.node.reason = reason;
      }
      return existing.slot;
    }
    const slot = reserveSlot(occupied, parent);
    discoveries.set(file, {
      node: createNode(file, slot, kind, [index], activeIndex, reason),
      slot
    });
    return slot;
  }

  for (let index = 0; index <= activeIndex; index++) {
    const step = session.steps[index];
    const signals = extractStepSignals(step);
    const primary = signals.primary?.file;
    const priorSlot = previousFile ? discoveries.get(previousFile)?.slot : undefined;
    const primarySlot = primary
      ? discover(primary, index, signals.primary!.kind, priorSlot, signals.primary!.reason)
      : priorSlot;

    const anchorForClues = primary ?? previousFile;
    for (const rel of signals.related) {
      const existedBefore = discoveries.has(rel.file);
      discover(rel.file, index, rel.kind, primarySlot, rel.reason);
      if (
        !existedBefore &&
        anchorForClues &&
        anchorForClues !== rel.file &&
        (rel.kind === "candidate" || rel.kind === "dependency")
      ) {
        const pairKey = `${anchorForClues}=>${rel.file}`;
        if (!clues.has(pairKey)) {
          clues.set(pairKey, { from: anchorForClues, to: rel.file, stepIndex: index });
        }
      }
    }

    if (primary && previousFile && primary !== previousFile) {
      const id = `trail:${JSON.stringify([previousFile, primary])}`;
      const label = step.narrator?.transitionLabel || step.transitionLabel;
      trails.set(id, {
        id,
        from: previousFile,
        to: primary,
        kind: "trail",
        stepIndex: index,
        active: index === activeIndex,
        label
      });
    }
    if (primary) previousFile = primary;
  }

  const active = activeStep.primaryFile ? discoveries.get(activeStep.primaryFile) : undefined;
  if (active) active.node.active = true;

  const connectedPairs = new Set<string>();
  const markConnected = (a: string, b: string) => {
    connectedPairs.add(`${a}=>${b}`);
    connectedPairs.add(`${b}=>${a}`);
  };

  for (const edge of graph?.edges ?? []) {
    if (discoveries.has(edge.source) && discoveries.has(edge.target)) {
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
    edges.push(trail);
    markConnected(trail.from, trail.to);
  }

  for (const clue of clues.values()) {
    if (connectedPairs.has(`${clue.from}=>${clue.to}`)) continue;
    edges.push({
      id: `clue:${JSON.stringify([clue.from, clue.to])}`,
      from: clue.from,
      to: clue.to,
      kind: "clue",
      stepIndex: clue.stepIndex,
      active: clue.stepIndex === activeIndex
    });
  }

  const nodes = [...discoveries.values()].map(({ node }) => node);

  if (showBlast && active) {
    for (const file of new Set(activeStep.blastRadiusFiles)) {
      if (!file || file === active.node.file) continue;
      const existing = discoveries.get(file)?.node;
      if (existing) {
        existing.affected = true;
      } else {
        const satellite = createNode(file, reserveSlot(occupied, active.slot), "blast", [], activeIndex);
        satellite.affected = true;
        nodes.push(satellite);
      }
      edges.push({
        id: `blast:${JSON.stringify([active.node.file, file])}`,
        from: active.node.file,
        to: file,
        kind: "blast"
      });
    }
  }

  // Disambiguate colliding basenames only when duplicates appear in the visible graph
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

  return { nodes, edges };
}
