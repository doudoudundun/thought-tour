import { randomUUID } from "node:crypto";
import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  findDiffChangedSymbols,
  GIT_WALKTHROUGH_LAYERS,
  NARRATOR_RULE_VERSION,
  renderStepEditDiffUnified,
  sortDiffFilesTopologically,
  type CodeGraph,
  type CodeNode,
  type FileChangeKind,
  type FocusRange,
  type StepDiffHunk,
  type StepEditDiff,
  type StepFileEditDiff,
  type SymbolInfo,
  type TourStep,
  type WorkspaceGitDiffResponse,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";

export { sortDiffFilesTopologically };

const LAYER_META = GIT_WALKTHROUGH_LAYERS;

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

interface HunkSemantics {
  addedDefs: string[];
  removedDefs: string[];
  changedDefs: string[];
  addedImports: string[];
  removedImports: string[];
  routes: string[];
  wsEvents: string[];
  cliFlags: string[];
  testCases: string[];
  cssClasses: string[];
  behaviorTags: string[];
  overlappingSymbols: SymbolInfo[];
}

const DEF_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/,
  /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:async\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*\{/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/
];

const NON_METHOD_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "else", "try", "do", "new", "throw", "typeof", "await", "function"
]);

function extractDefNames(lines: readonly string[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) continue;
    for (const re of DEF_PATTERNS) {
      const m = re.exec(raw);
      if (m && m[1] && !NON_METHOD_KEYWORDS.has(m[1]) && !seen.has(m[1])) {
        seen.add(m[1]);
        names.push(m[1]);
        break;
      }
    }
  }
  return names;
}

function extractImportSpecs(lines: readonly string[]): string[] {
  const specs: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const m =
      /\bfrom\s+["']([^"']+)["']/.exec(line) ||
      /\bimport\s+["']([^"']+)["']/.exec(line) ||
      /\brequire\(\s*["']([^"']+)["']\s*\)/.exec(line);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      specs.push(m[1]);
    }
  }
  return specs;
}

function extractHunkSemantics(
  hunk: StepDiffHunk,
  filePath: string,
  node?: CodeNode
): HunkSemantics {
  const addedLines = hunk.lines.filter((l) => l.kind === "add").map((l) => l.text);
  const deletedLines = hunk.lines.filter((l) => l.kind === "del").map((l) => l.text);
  const addedText = addedLines.join("\n");

  const rawAddedDefs = extractDefNames(addedLines);
  const rawDeletedDefs = extractDefNames(deletedLines);
  const delSet = new Set(rawDeletedDefs);
  const addSet = new Set(rawAddedDefs);

  const changedDefs = rawAddedDefs.filter((n) => delSet.has(n));
  const addedDefs = rawAddedDefs.filter((n) => !delSet.has(n));
  const removedDefs = rawDeletedDefs.filter((n) => !addSet.has(n));

  const rawAddImp = extractImportSpecs(addedLines);
  const rawDelImp = extractImportSpecs(deletedLines);
  const delImpSet = new Set(rawDelImp);
  const addImpSet = new Set(rawAddImp);
  const addedImports = rawAddImp.filter((s) => !delImpSet.has(s));
  const removedImports = rawDelImp.filter((s) => !addImpSet.has(s));

  const routes = [...new Set([...addedText.matchAll(/["'`](\/api\/[a-zA-Z0-9_/:.-]+)["'`]/g)].map((m) => m[1]))].slice(0, 4);
  const wsEvents = [...new Set([...addedText.matchAll(/\btype\s*:\s*["']([a-z]+\.[a-z_]+)["']/g)].map((m) => m[1]))].slice(0, 4);
  const cliFlags = [...new Set([...addedText.matchAll(/["'](--[a-z][a-z0-9-]*)["']/g)].map((m) => m[1]))].slice(0, 4);

  const testCases: string[] = [];
  if (/\.(?:test|spec)\.[a-z0-9]+$/i.test(filePath)) {
    for (const m of addedText.matchAll(/\b(?:it|test)\(\s*["'`]([^"'`]{4,80})["'`]/g)) {
      if (!testCases.includes(m[1])) testCases.push(m[1]);
      if (testCases.length >= 3) break;
    }
  }

  const cssClasses: string[] = [];
  if (/\.css$/i.test(filePath)) {
    for (const m of addedText.matchAll(/^\s*(\.[a-zA-Z][a-zA-Z0-9_-]{2,40})\b/gm)) {
      if (!cssClasses.includes(m[1])) cssClasses.push(m[1]);
      if (cssClasses.length >= 4) break;
    }
  }

  const behaviorTags: string[] = [];
  if (/\b(?:hasSecretPathSegment|redact|403)\b/.test(addedText)) {
    behaviorTags.push("安全路径拦截/敏感信息脱敏");
  }
  if (/\b(?:throw\s+new\s+\w*Error|InputError|409|400)\b/.test(addedText)) {
    behaviorTags.push("参数边界校验与错误兜底");
  }
  if (/\b(?:watch\(|FSWatcher|setTimeout|debounce|clearTimeout)\b/.test(addedText)) {
    behaviorTags.push("防抖/实时监听与定时器清理");
  }
  if (/\b(?:localStorage|Blob|URL\.createObjectURL|writeFile)\b/.test(addedText)) {
    behaviorTags.push("本地持久化/文件导出逻辑");
  }
  if (/\b(?:broadcast|WebSocket|addEventListener|onclick)\b/.test(addedText)) {
    behaviorTags.push("事件推送与交互绑定");
  }
  if (/\b(?:merge|byId|Map|dedup|idempotent)\b/i.test(addedText) && addedLines.length >= 8) {
    behaviorTags.push("增量合并与去重状态同步");
  }

  const start = Math.max(1, hunk.newStart);
  const end = Math.max(start, start + Math.max(1, hunk.newLines) - 1);
  const overlappingSymbols = (node?.symbols ?? []).filter(
    (s) => s.startLine <= end && s.endLine >= start
  );

  return {
    addedDefs,
    removedDefs,
    changedDefs,
    addedImports,
    removedImports,
    routes,
    wsEvents,
    cliFlags,
    testCases,
    cssClasses,
    behaviorTags,
    overlappingSymbols
  };
}

function formatHunkExplanation(
  hunk: StepDiffHunk,
  sem: HunkSemantics
): string {
  const adds = hunk.lines.filter((l) => l.kind === "add").length;
  const dels = hunk.lines.filter((l) => l.kind === "del").length;
  const rangeStart = Math.max(1, hunk.newStart);
  const rangeEnd = Math.max(rangeStart, rangeStart + Math.max(1, hunk.newLines) - 1);
  const headerCtx = hunk.header?.replace(/^@@[^@]*@@\s*/, "").trim();

  // Prefer AST symbol names over raw diff header fragments
  const anchorLabel = sem.overlappingSymbols.length
    ? sem.overlappingSymbols.slice(0, 2).map((s) => s.name).join(" / ")
    : sem.addedDefs.length
      ? sem.addedDefs.slice(0, 2).join(" / ")
      : sem.changedDefs.length
        ? sem.changedDefs.slice(0, 2).join(" / ")
        : headerCtx && headerCtx.length <= 44
          ? headerCtx
          : undefined;

  const phrases: string[] = [];
  if (sem.addedDefs.length) {
    phrases.push(`新增定义 ${sem.addedDefs.slice(0, 3).map((n) => `\`${n}\``).join("、")}`);
  }
  if (sem.changedDefs.length) {
    phrases.push(`调整 ${sem.changedDefs.slice(0, 3).map((n) => `\`${n}\``).join("、")} 的签名或实现`);
  }
  if (sem.removedDefs.length) {
    phrases.push(`移除旧定义 ${sem.removedDefs.slice(0, 2).map((n) => `\`${n}\``).join("、")}`);
  }
  if (sem.routes.length) {
    phrases.push(`涉及接口路由 ${sem.routes.slice(0, 3).map((r) => `\`${r}\``).join("、")}`);
  }
  if (sem.wsEvents.length) {
    phrases.push(`处理实时事件 ${sem.wsEvents.slice(0, 3).map((e) => `\`${e}\``).join("、")}`);
  }
  if (sem.cliFlags.length) {
    phrases.push(`新增/解析命令参数 ${sem.cliFlags.slice(0, 3).map((f) => `\`${f}\``).join("、")}`);
  }
  if (sem.testCases.length) {
    phrases.push(`覆盖测试用例「${sem.testCases[0]}」${sem.testCases.length > 1 ? `等 ${sem.testCases.length} 项` : ""}`);
  }
  if (sem.cssClasses.length) {
    phrases.push(`补充样式规则 ${sem.cssClasses.slice(0, 3).map((c) => `\`${c}\``).join("、")}`);
  }
  if (sem.addedImports.length) {
    phrases.push(`引入模块依赖 ${sem.addedImports.slice(0, 2).map((i) => `\`${i}\``).join("、")}`);
  } else if (sem.removedImports.length) {
    phrases.push(`清理旧依赖 ${sem.removedImports.slice(0, 2).map((i) => `\`${i}\``).join("、")}`);
  }
  if (sem.behaviorTags.length && phrases.length < 3) {
    phrases.push(`包含${sem.behaviorTags.slice(0, 2).join("与")}`);
  }

  const statTag = `+${adds}/-${dels} 行`;
  if (!phrases.length) {
    const actionDesc =
      adds > 0 && dels === 0
        ? `补充 ${adds} 行实现细节`
        : dels > 0 && adds === 0
          ? `精简并删除 ${dels} 行冗余代码`
          : `重构此段逻辑（${statTag}）`;
    return `L${rangeStart}–L${rangeEnd}${anchorLabel ? `（${anchorLabel}）` : ""}：${actionDesc}。`;
  }

  return `L${rangeStart}–L${rangeEnd}${anchorLabel ? `（${anchorLabel}）` : ""}：${phrases.slice(0, 3).join("；")}（${statTag}）。`;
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
    const changedSymbols = findDiffChangedSymbols(file, node);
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

    const hunkSemantics = file.hunks.map((h) => extractHunkSemantics(h, file.filePath, node));
    const allAddedDefs = [...new Set(hunkSemantics.flatMap((s) => s.addedDefs))];
    const allChangedDefs = [...new Set(hunkSemantics.flatMap((s) => s.changedDefs))];
    const allRemovedDefs = [...new Set(hunkSemantics.flatMap((s) => s.removedDefs))];
    const allRoutes = [...new Set(hunkSemantics.flatMap((s) => s.routes))];
    const allWsEvents = [...new Set(hunkSemantics.flatMap((s) => s.wsEvents))];
    const allCliFlags = [...new Set(hunkSemantics.flatMap((s) => s.cliFlags))];
    const allBehaviors = [...new Set(hunkSemantics.flatMap((s) => s.behaviorTags))];

    const whyParts: string[] = [
      `本文件归属「${layerInfo.label}」，在本次变更拓扑中排第 ${idx + 1}/${ordered.length} 步`
    ];
    if (upstreamChanged.length > 0) {
      whyParts.push(`它依赖前序已修改的 ${upstreamChanged.slice(0, 3).map((p) => `\`${p.split("/").pop()}\``).join("、")}`);
    }
    if (downstreamChanged.length > 0) {
      whyParts.push(`后续 ${downstreamChanged.slice(0, 3).map((p) => `\`${p.split("/").pop()}\``).join("、")} 依赖本文件，因此先审查此处`);
    }

    const foundParts: string[] = [
      `${changeVerb} \`${file.filePath}\`（+${file.additions} / -${file.deletions} 行，共 ${file.hunks.length} 处改动块）`
    ];
    if (allAddedDefs.length) {
      foundParts.push(`新增 ${allAddedDefs.slice(0, 4).map((d) => `\`${d}\``).join("、")}${allAddedDefs.length > 4 ? ` 等 ${allAddedDefs.length} 个定义` : ""}`);
    }
    if (allChangedDefs.length || changedSymbols.length) {
      const touched = [...new Set([...allChangedDefs, ...changedSymbols])].filter((s) => !allAddedDefs.includes(s));
      if (touched.length) {
        foundParts.push(`主要改动符号：${touched.slice(0, 5).map((s) => `\`${s}\``).join("、")}`);
      }
    }
    if (allRoutes.length) {
      foundParts.push(`触及 API 路由 ${allRoutes.slice(0, 3).map((r) => `\`${r}\``).join("、")}`);
    }
    if (allWsEvents.length) {
      foundParts.push(`涉及实时事件 ${allWsEvents.slice(0, 3).map((e) => `\`${e}\``).join("、")}`);
    }
    if (allCliFlags.length) {
      foundParts.push(`涉及命令参数 ${allCliFlags.slice(0, 3).map((f) => `\`${f}\``).join("、")}`);
    }
    if (allBehaviors.length) {
      foundParts.push(`核心逻辑涵盖${allBehaviors.slice(0, 2).join("、")}`);
    }
    const whatFound = foundParts.join("；") + "。";

    const codeExplanation = file.hunks.slice(0, 8).map((hunk, hi) =>
      formatHunkExplanation(hunk, hunkSemantics[hi])
    );

    const pitfalls: string[] = [];
    if (directCallers.length >= 3) {
      pitfalls.push(
        `高扇入枢纽文件：仓库内有 ${directCallers.length} 个文件直接引用此文件（如 ${directCallers.slice(0, 4).map((f) => `\`${f.split("/").pop()}\``).join("、")}），审查时重点核对导出签名与向后兼容性。`
      );
    }
    if (file.changeKind === "delete") {
      pitfalls.push("文件被整体删除，请确认上游与下游引用点均已同步清理。");
    } else if (file.deletions > file.additions * 2 && file.deletions >= 20) {
      pitfalls.push("本文件删除行数明显多于新增行数，注意核对原有分支逻辑、模块拆分或错误处理是否已完整迁移。");
    }
    if (allRemovedDefs.length) {
      pitfalls.push(
        `移除了 ${allRemovedDefs.slice(0, 3).map((d) => `\`${d}\``).join("、")}，需确认仓库中无残留调用点。`
      );
    }
    if (allRoutes.length) {
      pitfalls.push("新增或变更 HTTP 接口时，请重点核对输入校验、敏感路径 403 拦截以及并发/繁忙状态互斥。");
    }
    if (allBehaviors.includes("防抖/实时监听与定时器清理")) {
      pitfalls.push("涉及文件监听或定时器时，请确认切换工作区、关闭服务和异常回调时均正确释放句柄，避免资源泄漏。");
    }

    const nextStepUsage = nextItem
      ? `看完本文件后，下一步 #${idx + 2} 将继续审查「${LAYER_META[nextItem.layer]?.short ?? "关联"}」层的 \`${nextItem.file.filePath}\`。`
      : "这是本次变更拓扑导览的最后一步，可打开顶部「概览 / 批注」汇总审查意见、复制 Fix Prompt 或 PR 评论。";

    const architectureNote = node
      ? `位于模块 \`${node.moduleId}\`（被 ${node.inDegree} 个文件引用，依赖 ${node.outDegree} 个文件，代码规模 ${node.lineCount} 行）。`
      : `变更归类：${layerInfo.label}。`;

    const primarySym = allAddedDefs[0] || changedSymbols[0];
    let socraticQuestion: string | undefined;
    let socraticHint: string | undefined;
    if (directCallers.length >= 3) {
      socraticQuestion = `本次修改影响 ${directCallers.length} 个下游调用方，现有调用者在未传新字段或遇到旧数据时能否平滑兼容？`;
      socraticHint = `重点核对 ${directCallers.slice(0, 3).map((f) => `\`${f.split("/").pop()}\``).join("、")} 对本文件导出接口的调用参数与返回值假设。`;
    } else if (allRoutes.length) {
      socraticQuestion = `针对 ${allRoutes[0]} 的非法参数、路径穿越（如 .env / ..）或并发重复请求，当前分支是否均有明确状态码兜底？`;
      socraticHint = `逐条检查路由入口的必填/可选参数校验以及 \`relativeRepositoryPath\` 安全守卫。`;
    } else if (primarySym) {
      socraticQuestion = `\`${primarySym}\` 在空输入、异常中断或重复触发场景下，状态更新是否保持幂等且无副作用残留？`;
      socraticHint = `对照代码释义中标出的核心行范围，核对边界分支与清理逻辑。`;
    }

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
          ? `建议先点击右侧或下方 L${focusRange.startLine}–L${focusRange.endLine} 定位核心改动块${primarySym ? `（\`${primarySym}\`）` : ""}，必要时点击行号记录审查批注。`
          : undefined,
        architectureNote,
        ...(socraticQuestion ? { socraticQuestion, socraticHint } : {})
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
