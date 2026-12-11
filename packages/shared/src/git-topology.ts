import { isNoisePath } from "./hygiene-rules.js";
import type { CodeGraph, CodeNode, StepFileEditDiff } from "./types.js";

export const GIT_WALKTHROUGH_LAYERS = [
  { id: 0, label: "契约与基础配置", short: "契约/配置", en: "contracts-and-config" },
  { id: 1, label: "核心实现层（按依赖序）", short: "核心实现", en: "core-implementation" },
  { id: 2, label: "下游入口与集成层", short: "入口/集成", en: "entrypoints-and-ui" },
  { id: 3, label: "测试与文档验证", short: "测试/文档", en: "tests-and-docs" }
] as const;

const SAFE_GIT_REF_SEGMENT_RE = /^[A-Za-z0-9._/@^~-]+$/;

/**
 * Validates a user-supplied git revision or range (e.g. `main..HEAD`, `HEAD~2..HEAD`)
 * while rejecting flag injection, whitespace, colons, reflog syntax, and path escapes.
 */
export function validateGitDiffRef(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/[\x00-\x1f\x7f\s:]/.test(trimmed) || trimmed.includes("@{")) return null;
  const rangeParts = trimmed.split(/\.{2,3}/);
  if (rangeParts.length > 2) return null;
  for (const part of rangeParts) {
    if (!part) return null;
    if (part.startsWith("-") || part.startsWith("/") || part.endsWith("/") || part.endsWith(".lock")) {
      return null;
    }
    if (part.includes("..") || part.includes("//") || !SAFE_GIT_REF_SEGMENT_RE.test(part)) {
      return null;
    }
  }
  return trimmed;
}

export function classifyDiffFileLayer(filePath: string, node?: CodeNode): number {
  const lower = filePath.toLowerCase();
  if (isNoisePath(filePath) || /(?:^|\/)(?:docs?|readme|changelog)/i.test(lower) || lower.endsWith(".md")) {
    return 3;
  }
  if (
    /(?:^|\/)(?:types?|schema|contracts?|models?|constants?|hygiene-rules)\.[^/]+$/i.test(lower) ||
    /(?:^|\/)(?:package\.json|Cargo\.toml|go\.mod|tsconfig[^/]*\.json|tauri[^/]*\.conf\.json)$/i.test(lower) ||
    lower.includes("packages/shared/")
  ) {
    return 0;
  }
  if (
    node?.isEntryPoint ||
    /(?:^|\/)(?:App\.tsx|TopBar\.tsx|cli\.ts|server\.ts|main\.rs|lib\.rs|extension\.ts|index\.ts)$/i.test(filePath)
  ) {
    return 2;
  }
  return 1;
}

export function findDiffChangedSymbols(fileDiff: StepFileEditDiff, node?: CodeNode): string[] {
  if (!node?.symbols.length || !fileDiff.hunks.length) return [];
  const touchedRanges = fileDiff.hunks.map((h) => ({
    start: Math.max(1, h.newStart),
    end: Math.max(h.newStart, h.newStart + Math.max(1, h.newLines) - 1)
  }));
  const matched: string[] = [];
  for (const sym of node.symbols) {
    const overlaps = touchedRanges.some(
      (r) => sym.startLine <= r.end && sym.endLine >= r.start
    );
    if (overlaps && !matched.includes(sym.name)) {
      matched.push(sym.name);
      if (matched.length >= 6) break;
    }
  }
  return matched;
}

export interface TopologicalDiffEntry {
  file: StepFileEditDiff;
  layer: number;
  upstreamChanged: string[];
  downstreamChanged: string[];
}

/**
 * Topologically orders changed files so reviewers read upstream contracts & dependencies
 * before downstream callers, UI integration, and finally tests/docs.
 */
export function sortDiffFilesTopologically(
  files: readonly StepFileEditDiff[],
  graph: CodeGraph | null
): TopologicalDiffEntry[] {
  const nodeById = new Map<string, CodeNode>((graph?.nodes ?? []).map((n) => [n.id, n]));
  const changedSet = new Set(files.map((f) => f.filePath));

  // If A imports B (edge A -> B), reviewer should read B (dependency) BEFORE A (dependent).
  const depsOf = new Map<string, Set<string>>();
  const dependentsOf = new Map<string, Set<string>>();
  for (const f of files) {
    depsOf.set(f.filePath, new Set());
    dependentsOf.set(f.filePath, new Set());
  }

  for (const edge of graph?.edges ?? []) {
    if (edge.source === edge.target) continue;
    if (changedSet.has(edge.source) && changedSet.has(edge.target)) {
      depsOf.get(edge.source)!.add(edge.target);
      dependentsOf.get(edge.target)!.add(edge.source);
    }
  }

  const byPath = new Map(files.map((f) => [f.filePath, f]));
  const layerOf = new Map(files.map((f) => [f.filePath, classifyDiffFileLayer(f.filePath, nodeById.get(f.filePath))]));

  const scoreItem = (path: string): number => {
    const node = nodeById.get(path);
    const diff = byPath.get(path)!;
    const fanIn = (dependentsOf.get(path)?.size ?? 0) * 10 + (node?.inDegree ?? 0);
    const churn = Math.min(200, diff.additions + diff.deletions);
    return fanIn * 5 + churn;
  };

  // Group by coarse review layer first, and Kahn-sort within each layer using in-layer dependencies.
  const orderedPaths: string[] = [];
  for (const layerId of [0, 1, 2, 3]) {
    const group = files.filter((f) => layerOf.get(f.filePath) === layerId).map((f) => f.filePath);
    if (!group.length) continue;
    const groupSet = new Set(group);
    const inDeg = new Map<string, number>();
    for (const p of group) {
      const count = [...(depsOf.get(p) ?? [])].filter((dep) => groupSet.has(dep)).length;
      inDeg.set(p, count);
    }
    const placed = new Set<string>();
    while (placed.size < group.length) {
      const ready = group
        .filter((p) => !placed.has(p) && (inDeg.get(p) ?? 0) === 0)
        .sort((a, b) => scoreItem(b) - scoreItem(a) || a.localeCompare(b));
      const pick =
        ready[0] ??
        group
          .filter((p) => !placed.has(p))
          .sort((a, b) => (inDeg.get(a) ?? 0) - (inDeg.get(b) ?? 0) || scoreItem(b) - scoreItem(a) || a.localeCompare(b))[0];
      placed.add(pick);
      orderedPaths.push(pick);
      for (const dependent of dependentsOf.get(pick) ?? []) {
        if (groupSet.has(dependent) && !placed.has(dependent)) {
          inDeg.set(dependent, Math.max(0, (inDeg.get(dependent) ?? 0) - 1));
        }
      }
    }
  }

  return orderedPaths.map((path) => ({
    file: byPath.get(path)!,
    layer: layerOf.get(path) ?? 1,
    upstreamChanged: [...(depsOf.get(path) ?? [])].sort(),
    downstreamChanged: [...(dependentsOf.get(path) ?? [])].sort()
  }));
}
