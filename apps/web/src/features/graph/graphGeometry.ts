import type { StepActionKind } from "@thought-tour/shared";
import type {
  ExplorationEdge,
  ExplorationNode,
  ExplorationNodeKind
} from "../../lib/explorationGraph.js";

export interface Size {
  width: number;
  height: number;
}

export interface Camera {
  x: number;
  y: number;
  scale: number;
}

export const STARTER_TASKS = [
  "梳理项目入口与主调用链",
  "追踪 API 路由与核心状态流转",
  "分析核心模块间的依赖边界"
];

export const KIND_LABELS: Record<ExplorationNodeKind, string> = {
  visited: "已访问",
  edited: "编辑 / 改动目标",
  candidate: "搜索线索",
  dependency: "关联依赖",
  blast: "影响范围"
};

export const ACTION_TAG_LABELS: Partial<Record<StepActionKind, string>> = {
  read: "精读",
  edit: "编辑",
  write: "新建",
  grep: "搜索",
  glob: "搜索",
  deps: "依赖",
  summary: "总结",
  bash: "命令",
  delegate: "委派",
  thought: "思考"
};

export function actionTagTone(kind?: StepActionKind): string {
  switch (kind) {
    case "edit":
    case "write":
      return "is-edit";
    case "grep":
    case "glob":
      return "is-search";
    case "deps":
      return "is-deps";
    case "summary":
      return "is-summary";
    case "bash":
      return "is-command";
    default:
      return "is-read";
  }
}

export function computeGraphBounds(
  nodes: Array<{ x: number; y: number; width: number; height: number }>,
  domains: Array<{ x: number; y: number; width: number; height: number }>
): { left: number; right: number; top: number; bottom: number } {
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;

  for (const d of domains) {
    left = Math.min(left, d.x);
    right = Math.max(right, d.x + d.width);
    top = Math.min(top, d.y);
    bottom = Math.max(bottom, d.y + d.height);
  }
  for (const node of nodes) {
    left = Math.min(left, node.x);
    right = Math.max(right, node.x + node.width);
    top = Math.min(top, node.y);
    bottom = Math.max(bottom, node.y + node.height);
  }
  return { left, right, top, bottom };
}

export function fit(
  nodes: Array<{ x: number; y: number; width: number; height: number }>,
  domains: Array<{ x: number; y: number; width: number; height: number }>,
  { width, height }: Size,
  bottomPad = 48
): Camera {
  if (!nodes.length || width <= 0 || height <= 0) {
    return { x: 24, y: 56, scale: 1 };
  }
  const raw = computeGraphBounds(nodes, domains);
  const left = raw.left - 36;
  const right = raw.right + 36;
  const top = raw.top;
  const bottom = raw.bottom;

  const padX = 48;
  const topPad = 20;
  const availW = Math.max(1, width - padX);
  const availH = Math.max(1, height - topPad - bottomPad);
  const scale = Math.min(
    1,
    Math.max(
      0.26,
      Math.min(
        availW / Math.max(1, right - left),
        availH / Math.max(1, bottom - top)
      )
    )
  );
  return {
    x: (width - (left + right) * scale) / 2,
    y: topPad + (availH - (top + bottom) * scale) / 2,
    scale
  };
}

export function center(node: ExplorationNode, size: Size, scale = 0.96): Camera {
  return {
    x: size.width / 2 - (node.x + node.width / 2) * scale,
    y: Math.max(0, size.height - 34) / 2 - (node.y + node.height / 2) * scale,
    scale
  };
}

export function blueprintFlowGeometry(
  from: { x: number; y: number; width: number; height: number },
  to: { x: number; y: number; width: number; height: number }
): { d: string; midX: number; midY: number } {
  const sameRow = Math.abs(from.y - to.y) < 12;
  if (sameRow) {
    const forward = to.x > from.x;
    const x1 = forward ? from.x + from.width : from.x;
    const x2 = forward ? to.x : to.x + to.width;
    const y1 = from.y + from.height / 2;
    const y2 = to.y + to.height / 2;
    const bow = Math.abs(x2 - x1) * 0.25;
    return {
      d: `M ${x1} ${y1} Q ${(x1 + x2) / 2} ${y1 - bow}, ${x2} ${y2}`,
      midX: (x1 + x2) / 2,
      midY: y1 - bow * 0.5
    };
  }
  const downward = to.y > from.y;
  const x1 = from.x + from.width / 2;
  const x2 = to.x + to.width / 2;
  const y1 = downward ? from.y + from.height : from.y;
  const y2 = downward ? to.y : to.y + to.height;
  const dy = (y2 - y1) * 0.48;
  return {
    d: `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2
  };
}

export function edgeGeometry(
  from: ExplorationNode,
  to: ExplorationNode,
  kind: ExplorationEdge["kind"],
  allNodes: ExplorationNode[] = []
): { d: string; midX: number; midY: number; isVerticalShort?: boolean } {
  const offset =
    kind === "dependency" ? 8 : kind === "clue" ? -8 : kind === "blast" ? -12 : 0;

  if (from === to) {
    return {
      d: `M ${from.x + from.width - 26} ${from.y} c 30 -32 46 -18 22 12`,
      midX: from.x + from.width + 8,
      midY: from.y - 16
    };
  }

  // Same vertical column: prioritize top-to-bottom spine connections, gutter arcs for jumps/returns
  if (Math.abs(from.x - to.x) < 24) {
    const verticalGap = to.y - (from.y + from.height);
    const hasIntervening = allNodes.some(
      (n) => n !== from && n !== to && Math.abs(n.x - from.x) < 24 && n.y > from.y && n.y < to.y
    );

    if (verticalGap > 0 && verticalGap <= 115 && !hasIntervening) {
      const dx =
        kind === "trail" ? -6 : kind === "dependency" ? 12 : kind === "clue" ? -18 : 22;
      const x1 = from.x + from.width / 2 + dx;
      const x2 = to.x + to.width / 2 + dx;
      const y1 = from.y + from.height;
      const y2 = to.y;
      const ctrlOffset = verticalGap * 0.45;
      return {
        d: `M ${x1} ${y1} C ${x1} ${y1 + ctrlOffset}, ${x2} ${y2 - ctrlOffset}, ${x2} ${y2}`,
        midX: (x1 + x2) / 2,
        midY: (y1 + y2) / 2,
        isVerticalShort: true
      };
    }

    if (to.y > from.y) {
      const x1 = from.x + from.width;
      const x2 = to.x + to.width;
      const y1 = from.y + from.height / 2 + offset * 0.6;
      const y2 = to.y + to.height / 2 + offset * 0.6;
      const bow = Math.min(92, 28 + Math.abs(y2 - y1) * 0.12) + Math.abs(offset) * 1.4;
      const ctrlX = Math.max(x1, x2) + bow;
      return {
        d: `M ${x1} ${y1} C ${ctrlX} ${y1}, ${ctrlX} ${y2}, ${x2} ${y2}`,
        midX: Math.max(x1, x2) + bow * 0.72,
        midY: (y1 + y2) / 2
      };
    }

    // Upward return / backtrack jump cleanly arcs out the left gutter
    const x1 = from.x;
    const x2 = to.x;
    const y1 = from.y + from.height / 2 + offset * 0.6;
    const y2 = to.y + to.height / 2 + offset * 0.6;
    const bow = Math.min(92, 28 + Math.abs(y2 - y1) * 0.12) + Math.abs(offset) * 1.4;
    const ctrlX = Math.min(x1, x2) - bow;
    return {
      d: `M ${x1} ${y1} C ${ctrlX} ${y1}, ${ctrlX} ${y2}, ${x2} ${y2}`,
      midX: Math.min(x1, x2) - bow * 0.72,
      midY: (y1 + y2) / 2
    };
  }

  // Cross-column connection (spine <-> satellite lane)
  const forward = to.x > from.x;
  const x1 = forward ? from.x + from.width : from.x;
  const x2 = forward ? to.x : to.x + to.width;
  const y1 = from.y + from.height / 2 + offset * 0.5;
  const y2 = to.y + to.height / 2 + offset * 0.5;
  const bend = (x2 - x1) * 0.45;
  const lift = kind === "trail" && Math.abs(y1 - y2) < 10 ? -14 : 0;
  return {
    d: `M ${x1} ${y1} C ${x1 + bend} ${y1 + lift}, ${x2 - bend} ${y2 + lift}, ${x2} ${y2}`,
    midX: (x1 + x2) / 2,
    midY: (y1 + y2) / 2 + lift * 0.75
  };
}

export const basename = (path: string) => path.split("/").at(-1) ?? path;

export function estimateTextWidth(text: string, asciiPx = 6.3, cjkPx = 10.6): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x2e7f ? cjkPx : asciiPx;
  }
  return width;
}

export function clipTextByWidth(
  text: string,
  maxPx: number,
  asciiPx = 6.3,
  cjkPx = 10.6
): string {
  if (estimateTextWidth(text, asciiPx, cjkPx) <= maxPx) return text;
  const chars = Array.from(text);
  const ellipsisW = asciiPx * 1.3;
  let acc = 0;
  let out = "";
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0;
    const cw = code > 0x2e7f ? cjkPx : asciiPx;
    if (acc + cw + ellipsisW > maxPx) break;
    out += ch;
    acc += cw;
  }
  return out ? `${out}…` : `${chars.slice(0, 1).join("")}…`;
}

export function shortFileName(file: string, maxPx: number, asciiPx = 7.0, cjkPx = 11.4): string {
  const name = basename(file);
  if (estimateTextWidth(name, asciiPx, cjkPx) <= maxPx) return name;
  const chars = Array.from(name);
  if (chars.length <= 10) return clipTextByWidth(name, maxPx, asciiPx, cjkPx);
  const tail = chars.slice(-6).join("");
  const tailW = estimateTextWidth(tail, asciiPx, cjkPx) + asciiPx * 1.3;
  const availHead = Math.max(asciiPx * 3, maxPx - tailW);
  let acc = 0;
  let head = "";
  for (const ch of chars.slice(0, chars.length - 6)) {
    const code = ch.codePointAt(0) ?? 0;
    const cw = code > 0x2e7f ? cjkPx : asciiPx;
    if (acc + cw > availHead) break;
    head += ch;
    acc += cw;
  }
  return head ? `${head}…${tail}` : clipTextByWidth(name, maxPx, asciiPx, cjkPx);
}

export function pickDisplaySteps(entry: ExplorationNode, activeIdx: number): number[] {
  const raw = entry.primarySteps.length
    ? entry.primarySteps
    : entry.kind === "visited" || entry.kind === "edited"
      ? [entry.firstStep]
      : [];
  const unique = [...new Set(raw)];
  if (unique.length <= 3) return unique;
  const idxPos = unique.indexOf(activeIdx);
  if (idxPos >= 0) {
    if (idxPos === 0) return unique.slice(0, 3);
    if (idxPos === unique.length - 1) return unique.slice(-3);
    return [unique[0], activeIdx, unique[unique.length - 1]];
  }
  return [...unique.slice(0, 2), unique[unique.length - 1]];
}

export function satelliteRoleLabel(entry: ExplorationNode): string {
  if (entry.kind === "blast" || entry.affected) return "影响";
  if (entry.kind === "dependency") return "依赖";
  if (entry.kind === "edited") return "编辑";
  if (entry.kind === "visited") return "已读";
  return "线索";
}
