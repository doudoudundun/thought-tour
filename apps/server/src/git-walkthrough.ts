import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  isNoisePath,
  NARRATOR_RULE_VERSION,
  renderStepEditDiffUnified,
  type CodeGraph,
  type CodeNode,
  type FileChangeKind,
  type FocusRange,
  type StepEditDiff,
  type StepFileEditDiff,
  type TourStep,
  type WorkspaceGitDiffResponse,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";

const LAYER_META = [
  { id: 0, label: "契约与基础配置", short: "契约/配置" },
  { id: 1, label: "核心实现层（按依赖序）", short: "核心实现" },
  { id: 2, label: "下游入口与集成层", short: "入口/集成" },
  { id: 3, label: "测试与文档验证", short: "测试/文档" }
] as const;

const CHANGE_KIND_ZH: Record<FileChangeKind, string> = {
  modify: "修改",
  create: "新增",
  delete: "删除",
  rename: "重命名"
};

const SCOPE_LABELS_ZH: Record<WorkspaceGitDiffScope, string> = {
  worktree: "工作区未提交改动",
  staged: "已暂存改动",
  unstaged: "未暂存改动",
  head: "最近一次提交 (HEAD)",
  ref: "自定义 Git 范围"
};

function classifyFileLayer(filePath: string, node?: CodeNode): number {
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

function findChangedSymbols(fileDiff: StepFileEditDiff, node?: CodeNode): string[] {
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

function firstFocusRange(fileDiff: StepFileEditDiff, changedSymbols: readonly string[]): FocusRange | undefined {
  const firstHunk = fileDiff.hunks[0];
  if (!firstHunk) return undefined;
  const changedLines = firstHunk.lines.filter((l) => l.kind === "add" || l.kind === "del");
  const startLine = changedLines[0]?.newLine ?? Math.max(1, firstHunk.newStart);
  const lastChanged = changedLines[changedLines.length - 1];
  const endLine = Math.max(
    startLine,
    lastChanged?.newLine ?? (firstHunk.newStart + Math.max(1, firstHunk.newLines) - 1)
  );
  return {
    startLine,
    endLine: Math.min(endLine, startLine + 80),
    ...(changedSymbols[0] ? { symbolName: changedSymbols[0] } : {})
  };
}

/**
 * Topologically orders changed files so reviewers read upstream contracts & dependencies
 * before downstream callers, UI integration, and finally tests/docs.
 */
export function sortDiffFilesTopologically(
  files: readonly StepFileEditDiff[],
  graph: CodeGraph | null
): Array<{ file: StepFileEditDiff; layer: number; upstreamChanged: string[]; downstreamChanged: string[] }> {
  const nodeById = new Map<string, CodeNode>((graph?.nodes ?? []).map((n) => [n.id, n]));
  const changedSet = new Set(files.map((f) => f.filePath));

  // Build dependency adjacency among changed files:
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
  const layerOf = new Map(files.map((f) => [f.filePath, classifyFileLayer(f.filePath, nodeById.get(f.filePath))]));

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

export interface GitWalkthroughPlan {
  title: string;
  task: string;
  steps: TourStep[];
  summary: {
    totalFiles: number;
    totalAdditions: number;
    totalDeletions: number;
    scope: WorkspaceGitDiffScope;
    ref?: string;
    branch?: string;
  };
}

export function buildGitWalkthroughPlan(
  graph: CodeGraph | null,
  diffResp: WorkspaceGitDiffResponse,
  options: { title?: string; maxSteps?: number } = {}
): GitWalkthroughPlan {
  const diff = diffResp.diff;
  if (!diffResp.available || !diff || !diff.files.length) {
    throw new Error(diffResp.reason || "当前范围内没有可用于生成导览的代码改动。");
  }

  const maxSteps = Math.max(1, Math.min(40, options.maxSteps ?? 30));
  const ordered = sortDiffFilesTopologically(diff.files, graph).slice(0, maxSteps);
  const nodeById = new Map<string, CodeNode>((graph?.nodes ?? []).map((n) => [n.id, n]));

  const scopeLabel =
    diffResp.scope === "ref" && diffResp.ref
      ? `Git 范围 ${diffResp.ref}`
      : SCOPE_LABELS_ZH[diffResp.scope];
  const branchTag = diffResp.branch ? `（${diffResp.branch}）` : "";
  const title = options.title?.trim() || `PR / 变更拓扑导览 · ${scopeLabel}${branchTag}`;
  const task = `按依赖拓扑顺序审查 ${scopeLabel}${branchTag} 的 ${diff.files.length} 个改动文件（+${diff.totalAdditions} / -${diff.totalDeletions}），先看契约与上游依赖，再看下游调用方与测试验证。`;

  const now = new Date().toISOString();
  const steps: TourStep[] = ordered.map((item, idx) => {
    const { file, layer, upstreamChanged, downstreamChanged } = item;
    const node = nodeById.get(file.filePath);
    const layerInfo = LAYER_META[layer] ?? LAYER_META[1];
    const changeVerb = CHANGE_KIND_ZH[file.changeKind] ?? "修改";
    const baseName = file.filePath.split("/").pop() || file.filePath;
    const changedSymbols = findChangedSymbols(file, node);
    const focusRange = firstFocusRange(file, changedSymbols);
    const blast = graph ? computeBlastRadius(graph, file.filePath, 2) : null;
    const directCallers = blast?.directDownstream ?? [];
    const nextItem = ordered[idx + 1];

    const singleFileEditDiff: StepEditDiff = {
      files: [file],
      totalAdditions: file.additions,
      totalDeletions: file.deletions,
      unifiedDiff: renderStepEditDiffUnified({ files: [file] })
    };

    const whyParts: string[] = [
      `本文件归属「${layerInfo.label}」，在本次变更拓扑中排第 ${idx + 1}/${ordered.length} 步`
    ];
    if (upstreamChanged.length > 0) {
      whyParts.push(`它依赖前序已修改的 ${upstreamChanged.slice(0, 2).map((p) => p.split("/").pop()).join("、")}`);
    }
    if (downstreamChanged.length > 0) {
      whyParts.push(`后续 ${downstreamChanged.slice(0, 2).map((p) => p.split("/").pop()).join("、")} 依赖本文件，因此先审查此处`);
    }

    const symText = changedSymbols.length
      ? `主要触及符号：${changedSymbols.join("、")}。`
      : `共 ${file.hunks.length} 处代码差异块。`;
    const whatFound = `${changeVerb} ${file.filePath}（+${file.additions} / -${file.deletions} 行），${symText}`;

    const codeExplanation = file.hunks.slice(0, 5).map((hunk) => {
      const adds = hunk.lines.filter((l) => l.kind === "add").length;
      const dels = hunk.lines.filter((l) => l.kind === "del").length;
      const rangeEnd = Math.max(hunk.newStart, hunk.newStart + Math.max(1, hunk.newLines) - 1);
      const ctx = hunk.header?.replace(/^@@[^@]*@@\s*/, "").trim();
      return `L${Math.max(1, hunk.newStart)}–L${rangeEnd}${ctx ? `（${ctx.slice(0, 48)}）` : ""}：新增 ${adds} 行、删除 ${dels} 行。`;
    });

    const pitfalls: string[] = [];
    if (directCallers.length >= 3) {
      pitfalls.push(
        `高扇入枢纽文件：仓库内有 ${directCallers.length} 个文件直接引用此文件（如 ${directCallers.slice(0, 3).map((f) => f.split("/").pop()).join("、")}），审查时重点核对接口签名与向后兼容性。`
      );
    }
    if (file.changeKind === "delete") {
      pitfalls.push("文件被整体删除，请确认上游与下游引用点均已同步清理。");
    } else if (file.deletions > file.additions * 2 && file.deletions >= 20) {
      pitfalls.push("本文件删除行数明显多于新增行数，注意核对原有分支逻辑或错误处理是否被意外移除。");
    }

    const nextStepUsage = nextItem
      ? `看完本文件后，下一步 #${idx + 2} 将继续审查「${LAYER_META[nextItem.layer]?.short ?? "关联"}」层的 ${nextItem.file.filePath}。`
      : "这是本次变更拓扑导览的最后一步，可打开顶部「Review 清单」汇总批注或直接验证测试结果。";

    const architectureNote = node
      ? `位于模块 ${node.moduleId}（被 ${node.inDegree} 个文件引用，依赖 ${node.outDegree} 个文件）。`
      : `变更归类：${layerInfo.label}。`;

    return {
      id: `git-step-${idx + 1}-${randomUUID().slice(0, 8)}`,
      index: idx,
      timestamp: now,
      phase: "edit",
      actionKind: "edit",
      toolName: "git_diff",
      toolArgs: { file: file.filePath, scope: diffResp.scope, ...(diffResp.ref ? { ref: diffResp.ref } : {}) },
      toolSummary: `${changeVerb} ${file.filePath} (+${file.additions}/-${file.deletions})`,
      rawReasoning: "",
      targetFiles: [file.filePath],
      primaryFile: file.filePath,
      ...(focusRange ? { focusRange } : {}),
      transitionLabel: `${layerInfo.short} · ${changeVerb}`,
      blastRadiusFiles: directCallers.slice(0, 12),
      editDiff: singleFileEditDiff,
      turnIndex: 1,
      turnPrompt: title,
      narrator: {
        source: "heuristic",
        status: "ready",
        ruleVersion: NARRATOR_RULE_VERSION,
        title: `${changeVerb} ${baseName}（+${file.additions}/-${file.deletions}）`,
        why: whyParts.join("；") + "。",
        whatFound,
        ...(codeExplanation.length ? { codeExplanation } : {}),
        nextStepUsage,
        ...(pitfalls.length ? { pitfalls } : {}),
        focusHint: focusRange
          ? `建议先对照 L${focusRange.startLine}–L${focusRange.endLine} 的差异块，必要时选中代码点击「批注」记录审查意见。`
          : undefined,
        architectureNote
      }
    };
  });

  return {
    title,
    task,
    steps,
    summary: {
      totalFiles: diff.files.length,
      totalAdditions: diff.totalAdditions,
      totalDeletions: diff.totalDeletions,
      scope: diffResp.scope,
      ...(diffResp.ref ? { ref: diffResp.ref } : {}),
      ...(diffResp.branch ? { branch: diffResp.branch } : {})
    }
  };
}
