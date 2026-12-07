export type WorkbenchPaneId = "code" | "guide" | "graph" | "intent" | "chat" | "tool";

export type DockDropZone = "left" | "right" | "top" | "bottom" | "tab" | "swap";

export type WorkbenchLayoutPresetId =
  | "balanced"
  | "graph-focus"
  | "stage-review"
  | "collab"
  | "compact-tabs";

export interface LayoutLeafNode {
  kind: "leaf";
  id: string;
  pane: WorkbenchPaneId;
  tabs?: WorkbenchPaneId[];
}

export interface LayoutSplitNode {
  kind: "split";
  id: string;
  direction: "row" | "column";
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
}

export type LayoutNode = LayoutLeafNode | LayoutSplitNode;

export interface WorkbenchLayoutPreset {
  id: WorkbenchLayoutPresetId;
  label: string;
  description: string;
  layout: LayoutNode;
}

export interface CustomLayoutPreset {
  id: string;
  label: string;
  layout: LayoutNode;
  createdAt: string;
}

const MAX_CUSTOM_PRESETS = 6;

export const WORKBENCH_PANE_LABELS: Record<WorkbenchPaneId, string> = {
  code: "源码视图",
  guide: "步骤精讲",
  graph: "探索图谱",
  intent: "意图与阶段",
  tool: "工具输出",
  chat: "双模型对话"
};

const VALID_PANES = new Set<WorkbenchPaneId>(["code", "guide", "graph", "intent", "tool", "chat"]);

let splitSeq = 1;

function nextSplitId(): string {
  return `split-${splitSeq++}`;
}

export function getLeafPanes(node: LayoutLeafNode): WorkbenchPaneId[] {
  if (!Array.isArray(node.tabs) || node.tabs.length <= 1) {
    return [node.pane];
  }
  const seen = new Set<WorkbenchPaneId>();
  const ordered: WorkbenchPaneId[] = [];
  for (const pane of node.tabs) {
    if (!seen.has(pane)) {
      seen.add(pane);
      ordered.push(pane);
    }
  }
  if (!seen.has(node.pane)) ordered.push(node.pane);
  return ordered;
}

export function leaf(pane: WorkbenchPaneId, id?: string): LayoutLeafNode {
  return { kind: "leaf", id: id ?? `pane-${pane}`, pane };
}

export function tabGroup(
  panes: readonly WorkbenchPaneId[],
  activePane?: WorkbenchPaneId,
  id?: string
): LayoutLeafNode {
  const seen = new Set<WorkbenchPaneId>();
  const unique: WorkbenchPaneId[] = [];
  for (const pane of panes) {
    if (VALID_PANES.has(pane) && !seen.has(pane)) {
      seen.add(pane);
      unique.push(pane);
    }
  }
  if (unique.length === 0) return leaf("guide", id);
  if (unique.length === 1) return leaf(unique[0], id);
  const active = activePane && seen.has(activePane) ? activePane : unique[0];
  return {
    kind: "leaf",
    id: id ?? `tabs-${unique.join("-")}`,
    pane: active,
    tabs: unique
  };
}

export function split(
  direction: "row" | "column",
  ratio: number,
  a: LayoutNode,
  b: LayoutNode,
  id?: string
): LayoutSplitNode {
  return {
    kind: "split",
    id: id ?? nextSplitId(),
    direction,
    ratio: clampRatio(ratio),
    a,
    b
  };
}

export function clampRatio(ratio: number): number {
  const safe = Number.isFinite(ratio) ? ratio : 0.5;
  return Number(Math.min(0.85, Math.max(0.15, safe)).toFixed(4));
}

export function listAvailablePaneIds(isVsCodeEmbed: boolean): WorkbenchPaneId[] {
  return isVsCodeEmbed
    ? ["guide", "graph", "intent", "tool", "chat"]
    : ["code", "guide", "graph", "intent", "tool", "chat"];
}

export function listVisiblePanes(node: LayoutNode): WorkbenchPaneId[] {
  if (node.kind === "leaf") return getLeafPanes(node);
  const seen = new Set<WorkbenchPaneId>();
  const ordered: WorkbenchPaneId[] = [];
  for (const pane of [...listVisiblePanes(node.a), ...listVisiblePanes(node.b)]) {
    if (!seen.has(pane)) {
      seen.add(pane);
      ordered.push(pane);
    }
  }
  return ordered;
}

export function hasPane(node: LayoutNode, pane: WorkbenchPaneId): boolean {
  if (node.kind === "leaf") return getLeafPanes(node).includes(pane);
  return hasPane(node.a, pane) || hasPane(node.b, pane);
}

export function findSplitRatio(node: LayoutNode, splitId: string): number | null {
  if (node.kind === "leaf") return null;
  if (node.id === splitId) return node.ratio;
  return findSplitRatio(node.a, splitId) ?? findSplitRatio(node.b, splitId);
}

export function updateSplitRatio(node: LayoutNode, splitId: string, ratio: number): LayoutNode {
  if (node.kind === "leaf") return node;
  if (node.id === splitId) {
    return { ...node, ratio: clampRatio(ratio) };
  }
  const nextA = updateSplitRatio(node.a, splitId, ratio);
  const nextB = updateSplitRatio(node.b, splitId, ratio);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

function findLeafContaining(node: LayoutNode, pane: WorkbenchPaneId): LayoutLeafNode | null {
  if (node.kind === "leaf") {
    return getLeafPanes(node).includes(pane) ? node : null;
  }
  return findLeafContaining(node.a, pane) ?? findLeafContaining(node.b, pane);
}

export function activateTab(root: LayoutNode, pane: WorkbenchPaneId): LayoutNode {
  if (root.kind === "leaf") {
    const panes = getLeafPanes(root);
    if (!panes.includes(pane) || root.pane === pane) return root;
    return tabGroup(panes, pane, root.id);
  }
  const nextA = activateTab(root.a, pane);
  const nextB = activateTab(root.b, pane);
  if (nextA === root.a && nextB === root.b) return root;
  return { ...root, a: nextA, b: nextB };
}

function appendTabToTargetLeaf(
  node: LayoutNode,
  targetPane: WorkbenchPaneId,
  newPane: WorkbenchPaneId
): LayoutNode {
  if (node.kind === "leaf") {
    const panes = getLeafPanes(node);
    if (!panes.includes(targetPane)) return node;
    return tabGroup([...panes, newPane], newPane, node.id);
  }
  const nextA = appendTabToTargetLeaf(node.a, targetPane, newPane);
  const nextB = appendTabToTargetLeaf(node.b, targetPane, newPane);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function dockAsTab(
  root: LayoutNode,
  source: WorkbenchPaneId,
  target: WorkbenchPaneId
): LayoutNode {
  if (!hasPane(root, target)) return root;
  if (source === target) return activateTab(root, source);
  const targetLeaf = findLeafContaining(root, target);
  if (targetLeaf && getLeafPanes(targetLeaf).includes(source)) {
    return activateTab(root, source);
  }
  const base = hasPane(root, source) ? removePaneUnchecked(root, source) : root;
  if (!base || !hasPane(base, target)) return root;
  return appendTabToTargetLeaf(base, target, source);
}

function removePaneUnchecked(node: LayoutNode, pane: WorkbenchPaneId): LayoutNode | null {
  if (node.kind === "leaf") {
    const panes = getLeafPanes(node);
    const removedIdx = panes.indexOf(pane);
    if (removedIdx < 0) return node;
    if (panes.length <= 1) return null;
    const remaining = panes.filter((p) => p !== pane);
    const nextActive =
      node.pane !== pane ? node.pane : remaining[Math.min(removedIdx, remaining.length - 1)];
    return tabGroup(remaining, nextActive, node.id);
  }
  const nextA = removePaneUnchecked(node.a, pane);
  const nextB = removePaneUnchecked(node.b, pane);
  if (!nextA && !nextB) return null;
  if (!nextA) return nextB;
  if (!nextB) return nextA;
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function removePane(root: LayoutNode, pane: WorkbenchPaneId): LayoutNode {
  if (!hasPane(root, pane) || listVisiblePanes(root).length <= 1) {
    return root;
  }
  return removePaneUnchecked(root, pane) ?? root;
}

function splitTargetLeaf(
  node: LayoutNode,
  targetPane: WorkbenchPaneId,
  newPane: WorkbenchPaneId,
  zone: Exclude<DockDropZone, "swap" | "tab">,
  ratio: number
): LayoutNode {
  if (node.kind === "leaf") {
    if (!getLeafPanes(node).includes(targetPane)) return node;
    const direction: "row" | "column" = zone === "left" || zone === "right" ? "row" : "column";
    const inserted = leaf(newPane);
    if (zone === "left" || zone === "top") {
      return split(direction, ratio, inserted, node);
    }
    return split(direction, 1 - ratio, node, inserted);
  }
  const nextA = splitTargetLeaf(node.a, targetPane, newPane, zone, ratio);
  const nextB = splitTargetLeaf(node.b, targetPane, newPane, zone, ratio);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function dockPane(
  root: LayoutNode,
  pane: WorkbenchPaneId,
  anchorPane?: WorkbenchPaneId,
  zone: Exclude<DockDropZone, "swap" | "tab"> = "right",
  ratio = 0.36
): LayoutNode {
  if (hasPane(root, pane)) return root;
  if (anchorPane && hasPane(root, anchorPane)) {
    return splitTargetLeaf(root, anchorPane, pane, zone, ratio);
  }
  const direction: "row" | "column" = zone === "left" || zone === "right" ? "row" : "column";
  const inserted = leaf(pane);
  if (zone === "left" || zone === "top") {
    return split(direction, ratio, inserted, root);
  }
  return split(direction, 1 - ratio, root, inserted);
}

function swapLeafPanes(
  node: LayoutNode,
  source: WorkbenchPaneId,
  target: WorkbenchPaneId
): LayoutNode {
  if (node.kind === "leaf") {
    const panes = getLeafPanes(node);
    if (!panes.includes(source) && !panes.includes(target)) return node;
    const mapPane = (p: WorkbenchPaneId) => (p === source ? target : p === target ? source : p);
    return tabGroup(panes.map(mapPane), mapPane(node.pane), node.id);
  }
  const nextA = swapLeafPanes(node.a, source, target);
  const nextB = swapLeafPanes(node.b, source, target);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function moveOrDockPane(
  root: LayoutNode,
  source: WorkbenchPaneId,
  target: WorkbenchPaneId,
  zone: DockDropZone,
  ratio = 0.5
): LayoutNode {
  if (!hasPane(root, target)) return root;

  if (zone === "tab") {
    return source === target ? activateTab(root, source) : dockAsTab(root, source, target);
  }

  if (zone === "swap") {
    if (source === target) return root;
    if (hasPane(root, source)) {
      return swapLeafPanes(root, source, target);
    }
    return splitTargetLeaf(root, target, source, "right", ratio);
  }

  if (source === target) {
    const sourceLeaf = findLeafContaining(root, source);
    if (!sourceLeaf) return root;
    const remaining = getLeafPanes(sourceLeaf).filter((p) => p !== source);
    if (remaining.length === 0) return root;
    const base = removePaneUnchecked(root, source);
    if (!base) return root;
    return splitTargetLeaf(base, remaining[0], source, zone, ratio);
  }

  const base = hasPane(root, source) ? removePaneUnchecked(root, source) : root;
  if (!base || !hasPane(base, target)) return root;
  return splitTargetLeaf(base, target, source, zone, ratio);
}

export function getLayoutPresets(isVsCodeEmbed: boolean): WorkbenchLayoutPreset[] {
  if (isVsCodeEmbed) {
    return [
      {
        id: "balanced",
        label: "默认均衡",
        description: "步骤精讲在上，探索图谱在下方主区域",
        layout: split("column", 0.36, leaf("guide"), leaf("graph"), "embed-balanced-root")
      },
      {
        id: "graph-focus",
        label: "图谱优先",
        description: "精讲在左、图谱在右并排浏览",
        layout: split("row", 0.36, leaf("guide"), leaf("graph"), "embed-graph-root")
      },
      {
        id: "stage-review",
        label: "长任务复盘",
        description: "停靠意图与阶段面板，按阶段串联精讲与图谱",
        layout: split(
          "column",
          0.36,
          leaf("intent"),
          split("column", 0.4, leaf("guide"), leaf("graph"), "embed-stage-lower"),
          "embed-stage-root"
        )
      },
      {
        id: "collab",
        label: "问答协作",
        description: "下方停靠双模型对话面板，随查随问",
        layout: split(
          "column",
          0.6,
          split("column", 0.38, leaf("guide"), leaf("graph"), "embed-collab-upper"),
          leaf("chat"),
          "embed-collab-root"
        )
      },
      {
        id: "compact-tabs",
        label: "多标签紧凑",
        description: "顶部多标签堆叠精讲、意图与对话，下方留足图谱空间",
        layout: split(
          "column",
          0.42,
          tabGroup(["guide", "intent", "chat"], "guide", "embed-compact-tabs"),
          leaf("graph"),
          "embed-compact-root"
        )
      }
    ];
  }

  return [
    {
      id: "balanced",
      label: "默认均衡",
      description: "左侧源码对照，右侧精讲与探索图谱上下分屏",
      layout: split(
        "row",
        0.46,
        leaf("code"),
        split("column", 0.36, leaf("guide"), leaf("graph"), "web-balanced-right"),
        "web-balanced-root"
      )
    },
    {
      id: "graph-focus",
      label: "图谱优先",
      description: "右侧全高展示探索图谱，左侧源码与精讲上下配合",
      layout: split(
        "row",
        0.34,
        split("column", 0.54, leaf("code"), leaf("guide"), "web-graph-left"),
        leaf("graph"),
        "web-graph-root"
      )
    },
    {
      id: "stage-review",
      label: "长任务复盘",
      description: "源码、阶段意图与精讲图谱三列停靠，适合长轨迹梳理",
      layout: split(
        "row",
        0.36,
        leaf("code"),
        split(
          "row",
          0.35,
          leaf("intent"),
          split("column", 0.38, leaf("guide"), leaf("graph"), "web-stage-inner"),
          "web-stage-mid"
        ),
        "web-stage-root"
      )
    },
    {
      id: "collab",
      label: "问答协作",
      description: "右侧独立停靠双模型对话栏，边读边提问",
      layout: split(
        "row",
        0.34,
        leaf("code"),
        split(
          "row",
          0.64,
          split("column", 0.36, leaf("guide"), leaf("graph"), "web-collab-mid"),
          leaf("chat"),
          "web-collab-right"
        ),
        "web-collab-root"
      )
    },
    {
      id: "compact-tabs",
      label: "多标签紧凑",
      description: "右侧上方多标签合并精讲、意图、对话与工具，释放源码与图谱视野",
      layout: split(
        "row",
        0.44,
        leaf("code"),
        split(
          "column",
          0.42,
          tabGroup(["guide", "intent", "chat", "tool"], "guide", "web-compact-tabs"),
          leaf("graph"),
          "web-compact-right"
        ),
        "web-compact-root"
      )
    }
  ];
}

export function getDefaultLayout(isVsCodeEmbed: boolean): LayoutNode {
  return getLayoutPresets(isVsCodeEmbed)[0].layout;
}

export function sanitizeLayoutTree(raw: unknown, isVsCodeEmbed: boolean): LayoutNode | null {
  const seenPanes = new Set<WorkbenchPaneId>();
  const seenSplitIds = new Set<string>();

  function walk(node: unknown): LayoutNode | null {
    if (!node || typeof node !== "object") return null;
    const item = node as Record<string, unknown>;
    if (item.kind === "leaf") {
      const candidateList: WorkbenchPaneId[] = [];
      const pushValid = (val: unknown) => {
        if (typeof val !== "string" || !VALID_PANES.has(val as WorkbenchPaneId)) return;
        const pane = val as WorkbenchPaneId;
        if (isVsCodeEmbed && pane === "code") return;
        if (seenPanes.has(pane)) return;
        seenPanes.add(pane);
        candidateList.push(pane);
      };
      if (Array.isArray(item.tabs)) {
        for (const tabPane of item.tabs) pushValid(tabPane);
      }
      pushValid(item.pane);
      if (candidateList.length === 0) return null;
      const requestedActive =
        typeof item.pane === "string" && candidateList.includes(item.pane as WorkbenchPaneId)
          ? (item.pane as WorkbenchPaneId)
          : candidateList[0];
      const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
      return tabGroup(candidateList, requestedActive, rawId);
    }
    if (item.kind === "split") {
      if (item.direction !== "row" && item.direction !== "column") return null;
      const a = walk(item.a);
      const b = walk(item.b);
      if (!a && !b) return null;
      if (!a) return b;
      if (!b) return a;
      const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
      const id = rawId && !seenSplitIds.has(rawId) ? rawId : nextSplitId();
      seenSplitIds.add(id);
      const ratio = typeof item.ratio === "number" ? clampRatio(item.ratio) : 0.5;
      return split(item.direction, ratio, a, b, id);
    }
    return null;
  }

  return walk(raw);
}

function layoutStorageKey(isVsCodeEmbed: boolean): string {
  return isVsCodeEmbed ? "thought-tour:layout:v2:embed" : "thought-tour:layout:v2:web";
}

function customPresetsStorageKey(isVsCodeEmbed: boolean): string {
  return isVsCodeEmbed ? "thought-tour:custom-layouts:v1:embed" : "thought-tour:custom-layouts:v1:web";
}

export function loadSavedLayout(isVsCodeEmbed: boolean): LayoutNode {
  try {
    const raw = window.localStorage.getItem(layoutStorageKey(isVsCodeEmbed));
    if (raw) {
      const sanitized = sanitizeLayoutTree(JSON.parse(raw), isVsCodeEmbed);
      if (sanitized) return sanitized;
    }
  } catch {
    // Ignore storage access restrictions or corrupted payloads.
  }
  return getDefaultLayout(isVsCodeEmbed);
}

export function saveLayout(tree: LayoutNode, isVsCodeEmbed: boolean): void {
  try {
    window.localStorage.setItem(layoutStorageKey(isVsCodeEmbed), JSON.stringify(tree));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function loadCustomPresets(isVsCodeEmbed: boolean): CustomLayoutPreset[] {
  try {
    const raw = window.localStorage.getItem(customPresetsStorageKey(isVsCodeEmbed));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: CustomLayoutPreset[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Partial<CustomLayoutPreset>;
      if (typeof item.id !== "string" || !item.id.trim() || typeof item.label !== "string" || !item.label.trim()) {
        continue;
      }
      const layout = sanitizeLayoutTree(item.layout, isVsCodeEmbed);
      if (!layout) continue;
      results.push({
        id: item.id,
        label: item.label.trim().slice(0, 24),
        layout,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : ""
      });
      if (results.length >= MAX_CUSTOM_PRESETS) break;
    }
    return results;
  } catch {
    return [];
  }
}

export function saveCustomPresets(presets: readonly CustomLayoutPreset[], isVsCodeEmbed: boolean): void {
  try {
    window.localStorage.setItem(
      customPresetsStorageKey(isVsCodeEmbed),
      JSON.stringify(presets.slice(0, MAX_CUSTOM_PRESETS))
    );
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}
