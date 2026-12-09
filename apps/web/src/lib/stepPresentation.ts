import {
  extractStepEditDiff,
  isNoisePath,
  resolveStepCommandVerification,
  type CodeGraph,
  type StepActionKind,
  type StepCommandVerification,
  type SubagentRunStatus,
  type SymbolKind,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

export interface StepActionSummary {
  toolLabel: string;
  verb?: string;
  targetLabel?: string;
  targetFile?: string;
  targetLine?: number;
  rangeLabel?: string;
  symbolLabel?: string;
  statLabel?: string;
  scopeMetric?: string;
  diffStats?: { additions: number; deletions: number; fileCount: number };
  verification?: StepCommandVerification;
}

export type StepActionAccent = "search" | "read" | "edit" | "deps" | "bash" | "summary" | "delegate";

export const SUBAGENT_STATUS_LABELS: Record<SubagentRunStatus, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  killed: "已终止",
  unknown: "状态未知"
};

export interface StepActionPresentation extends StepActionSummary {
  verb: string;
  accent: StepActionAccent;
  queryText?: string;
  scopeLabel?: string;
  focusFiles?: string[];
  commandText?: string;
}

export type StepEvidenceTone = "teal" | "emerald" | "violet" | "amber" | "neutral";

export interface StepEvidenceChip {
  label: string;
  meta?: string;
  file?: string;
  line?: number;
  tone: StepEvidenceTone;
  excluded?: boolean;
  tooltip?: string;
}

export interface StepEvidenceResult {
  resultText: string;
  chips: StepEvidenceChip[];
  overflowCount: number;
  rawOutput?: string;
  rawLineCount: number;
}

export interface PriorStepAnchor {
  stepIndex: number;
  title: string;
  whatFound: string;
  isParallelWithPrior?: boolean;
  /** True when the current step starts a brand-new conversation turn after the previous step. */
  isCrossTurn?: boolean;
  priorTurnIndex?: number;
  currentTurnIndex?: number;
  currentTurnPrompt?: string;
}

export interface NextStepLinkInfo {
  stepIndex: number;
  toolLabel: string;
  targetLabel?: string;
  isParallelWithCurrent: boolean;
  /** True when the next reading step continues reading the exact same file. */
  isSameFileContinuation?: boolean;
  /** True when the next step starts a new conversation turn. */
  isNewTurnStart?: boolean;
  nextTurnIndex?: number;
  nextTurnPrompt?: string;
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

function inferModuleGroup(file: string): string {
  const parts = file.split("/").filter(Boolean);
  if (parts.length >= 3 && (parts[0] === "apps" || parts[0] === "packages")) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 2) return parts[0];
  return "根目录";
}

function pickRepresentativeFile(files: string[]): string {
  return (
    files.find((file) =>
      /(?:^|\/)(?:server|app|index|cli|main|extension|types)\.[^/]+$/i.test(file)
    ) ?? files[0]
  );
}

const INTERNAL_TOOL_NOTICE_RE = /\[(?:Loop Guard|Budget Notice|Working Memory Checkpoint)[^\]]*\]\s*/g;

function stripInternalNotices(raw?: string): string {
  if (!raw) return "";
  return raw.replace(INTERNAL_TOOL_NOTICE_RE, "").replace(/^\s*\n+/g, "").trim();
}

function isStructuredOverviewOutput(cleaned: string, toolName?: string): boolean {
  if (toolName === "get_repo_overview") return true;
  return /^(?:Repository:|Overview:|Architecture Layers|Module:|# RepoMap Context)/m.test(
    cleaned.slice(0, 260)
  );
}

export function parseGlobFiles(toolOutputPreview?: string, toolName?: string): string[] {
  const cleaned = stripInternalNotices(toolOutputPreview);
  if (!cleaned || isStructuredOverviewOutput(cleaned, toolName)) return [];
  return cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        line !== "No files in the scanned graph" &&
        !line.startsWith("-") &&
        !line.startsWith("[") &&
        !/^(?:Repository|Overview|Architecture|Module):/i.test(line)
    );
}

function parseOverviewModuleChips(toolOutputPreview?: string): StepEvidenceChip[] {
  const cleaned = stripInternalNotices(toolOutputPreview);
  if (!cleaned) return [];
  const chips: StepEvidenceChip[] = [];
  const modLineRe = /^\s*-\s+([^\s(:]+)\s+\((\d+)\s+files?\)(?::\s*(.+))?$/gm;
  for (const match of cleaned.matchAll(modLineRe)) {
    const modName = match[1].trim();
    const count = Number(match[2]);
    const rest = match[3]?.trim() ?? "";
    const entryMatch = /entries:\s*([^\s|,;]+)/i.exec(rest);
    const entryFile = entryMatch?.[1]?.trim();
    chips.push({
      label: modName,
      meta: `${count} 文件`,
      file: entryFile,
      tone: "teal",
      tooltip: rest ? `${modName} (${count} 文件)\n${rest}` : `${modName} (${count} 文件)`
    });
    if (chips.length >= 6) break;
  }
  return chips;
}

function formatLineRange(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–${endLine}`;
}

function stringArg(args: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = args?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function clipOneLine(raw: string | undefined, maxLen = 220): string | undefined {
  const text = raw?.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function defaultToolLabel(actionKind: StepActionKind): string {
  switch (actionKind) {
    case "glob":
      return "list_files";
    case "grep":
      return "search_code";
    case "read":
      return "read_file";
    case "deps":
      return "inspect_dependencies";
    case "edit":
      return "edit_file";
    case "write":
      return "write_file";
    case "bash":
      return "command";
    case "summary":
      return "summary";
    case "delegate":
      return "delegate";
    default:
      return "reasoning";
  }
}

/** Format what tool/action a step ran, its target parameters, and quick count statistics. */
export function formatStepAction(step: TourStep): StepActionSummary {
  const toolLabel = step.toolName || defaultToolLabel(step.actionKind);
  const args = step.toolArgs;
  const rangeLabel = step.focusRange
    ? formatLineRange(step.focusRange.startLine, step.focusRange.endLine)
    : undefined;

  switch (step.actionKind) {
    case "delegate": {
      const { label, status, childStepCount, editedFiles } = step.delegation ?? {};
      const metrics = [];
      if (childStepCount !== undefined) metrics.push(`${childStepCount} 步`);
      if (editedFiles !== undefined) metrics.push(`${new Set(editedFiles).size} 文件`);
      return {
        toolLabel,
        verb: "委派子任务",
        targetLabel: label || step.toolSummary,
        scopeMetric: metrics.join(" · ") || SUBAGENT_STATUS_LABELS[status ?? "unknown"]
      };
    }
    case "glob": {
      if (toolLabel === "get_repo_overview") {
        const mod = stringArg(args, "module");
        return {
          toolLabel,
          targetLabel: mod || "项目架构全景",
          statLabel: mod
            ? step.targetFiles.length > 0 ? `${step.targetFiles.length} 焦点文件` : undefined
            : undefined
        };
      }
      const scope = stringArg(args, "path");
      const parsedFiles = parseGlobFiles(step.toolOutputPreview, toolLabel);
      const count = step.toolOutputPreview?.trim()
        ? parsedFiles.length
        : step.targetFiles.length;
      return {
        toolLabel,
        targetLabel: scope || "工作区目录",
        statLabel: step.toolOutputPreview?.trim() || count > 0 ? `${count} 个文件` : undefined
      };
    }

    case "grep": {
      const query =
        stringArg(args, "query") ?? stringArg(args, "name") ?? stringArg(args, "pattern");
      const scope = stringArg(args, "path");
      const hits = step.searchHits ?? [];
      const hitCount = hits.length > 0 ? hits.length : step.targetFiles.length;
      const uniqueFiles = new Set(
        hits.length > 0 ? hits.map((hit) => hit.file) : step.targetFiles
      );
      return {
        toolLabel,
        targetLabel: query ? `"${query}"${scope ? ` · ${scope}` : ""}` : step.toolSummary,
        statLabel:
          hitCount > 0 ? `${hitCount} 处命中 · ${uniqueFiles.size} 文件` : "0 处命中"
      };
    }

    case "read": {
      const targetFile = step.primaryFile || stringArg(args, "path");
      const lineCount = step.focusRange
        ? Math.max(1, step.focusRange.endLine - step.focusRange.startLine + 1)
        : undefined;
      return {
        toolLabel,
        targetLabel: targetFile || step.toolSummary,
        targetFile,
        targetLine: step.focusRange?.startLine,
        rangeLabel,
        symbolLabel:
          step.focusRange?.symbolName ||
          (toolLabel === "read_symbol" ? stringArg(args, "name") : undefined),
        statLabel: lineCount ? `${lineCount} 行` : undefined
      };
    }

    case "deps": {
      const targetFile = step.primaryFile || stringArg(args, "path");
      const depCount = (step.discoveredFiles ?? []).filter(
        (sig) => sig.role === "dependency"
      ).length;
      return {
        toolLabel,
        targetLabel: targetFile || step.toolSummary,
        targetFile,
        statLabel: depCount > 0 ? `${depCount} 关联依赖` : undefined
      };
    }

    default: {
      const diff = extractStepEditDiff(step);
      const verification = step.actionKind === "bash" && !diff ? resolveStepCommandVerification(step) : null;
      const targetFile = step.primaryFile || diff?.files[0]?.filePath || stringArg(args, "path");
      const ref = step.toolName === "git_diff" ? stringArg(args, "ref") : undefined;
      const targetLabel =
        targetFile ?? (ref ? `ref: ${ref}` : step.toolSummary);
      const diffStats = diff ? {
        additions: diff.totalAdditions,
        deletions: diff.totalDeletions,
        fileCount: diff.files.length
      } : undefined;
      const scopeMetric = diffStats && (diffStats.fileCount > 1
        ? `${diffStats.fileCount} 文件 · +${diffStats.additions} / -${diffStats.deletions}`
        : `+${diffStats.additions} / -${diffStats.deletions} 行`);
      return {
        toolLabel,
        targetLabel,
        targetFile,
        targetLine: step.focusRange?.startLine,
        rangeLabel,
        symbolLabel: step.focusRange?.symbolName,
        statLabel:
          step.targetFiles.length > 1 ? `${step.targetFiles.length} 个文件` : undefined,
        ...(diffStats && { diffStats, scopeMetric }),
        ...(verification && { verification })
      };
    }
  }
}

function resolveActionVerb(step: TourStep, toolLabel: string): string {
  switch (toolLabel) {
    case "pack_context":
      return "语义召回";
    case "find_symbol":
      return "定位符号";
    case "find_references":
      return "查找引用";
    case "search_code":
      return "搜索代码";
    case "read_symbol":
      return "精读符号";
    case "read_file":
      return "阅读源码";
    case "get_repo_overview":
      return "项目全景";
    case "list_files":
      return "扫描目录";
    case "inspect_dependencies":
      return "追踪依赖";
    case "propose_edit":
    case "edit_file":
      return "修改代码";
    case "write_file":
      return "写入文件";
    case "git_diff":
      return "查看变更";
    default:
      break;
  }
  switch (step.actionKind) {
    case "grep":
      return "搜索代码";
    case "glob":
      return "扫描目录";
    case "read":
      return "阅读源码";
    case "deps":
      return "追踪依赖";
    case "edit":
      return "修改代码";
    case "write":
      return "写入文件";
    case "bash":
      return extractStepEditDiff(step) ? "查看 Git Diff" : "执行命令";
    case "summary":
      return "阶段总结";
    default:
      return "推理分析";
  }
}

function resolveActionAccent(kind: StepActionKind): StepActionAccent {
  switch (kind) {
    case "grep":
    case "glob":
      return "search";
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "deps":
      return "deps";
    case "bash":
      return "bash";
    case "delegate":
      return "delegate";
    default:
      return "summary";
  }
}

/** Enrich a step's action summary with human-readable Chinese verb, structured query/scope, and accent category. */
export function describeStepAction(
  step: TourStep,
  baseSummary?: StepActionSummary
): StepActionPresentation {
  const base = baseSummary ?? formatStepAction(step);
  const args = step.toolArgs;
  const verb = base.verb ?? resolveActionVerb(step, base.toolLabel);
  const accent = resolveActionAccent(step.actionKind);

  const queryText =
    step.actionKind === "grep"
      ? stringArg(args, "query") ?? stringArg(args, "name") ?? stringArg(args, "pattern")
      : undefined;
  const scopeLabel = step.actionKind === "grep" ? stringArg(args, "path") : undefined;
  const rawFocus = args?.focusFiles;
  const focusFiles = Array.isArray(rawFocus)
    ? rawFocus
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
        .slice(0, 6)
    : undefined;
  const commandText =
    step.actionKind === "bash" && base.toolLabel !== "git_diff"
      ? stringArg(args, "command") ?? stringArg(args, "cmd")
      : undefined;

  const targetLabel =
    step.actionKind === "summary" && (!base.targetLabel || base.targetLabel === "summary")
      ? "汇总探索脉络与架构结论"
      : base.targetLabel;

  return {
    ...base,
    targetLabel,
    verb,
    accent,
    ...(queryText ? { queryText } : {}),
    ...(scopeLabel ? { scopeLabel } : {}),
    ...(focusFiles && focusFiles.length > 0 ? { focusFiles } : {}),
    ...(commandText ? { commandText } : {})
  };
}

/** Return files explicitly discarded or noise-path artifacts for a step (unless directly read/edited). */
export function extractExcludedStepFiles(
  step: TourStep | null,
  candidateFiles: string[]
): Set<string> {
  const excluded = new Set<string>();
  if (!step) return excluded;
  const pool = dedupeStrings([
    ...candidateFiles,
    ...(step.primaryFile ? [step.primaryFile] : []),
    ...step.targetFiles,
    ...(step.searchHits ?? []).map((hit) => hit.file).filter(Boolean)
  ]);
  const discarded = step.narrator.discardedHypothesis?.trim();
  if (discarded) {
    for (const file of extractMentionedFiles([discarded], pool)) {
      excluded.add(file);
    }
  }
  const isDirectInspect =
    step.actionKind === "read" || step.actionKind === "edit" || step.actionKind === "write";
  for (const file of pool) {
    if (!isNoisePath(file)) continue;
    if (isDirectInspect && step.primaryFile === file) continue;
    excluded.add(file);
  }
  return excluded;
}

/** Extract concrete post-execution results and clickable evidence chips for a step. */
export function extractStepEvidence(step: TourStep): StepEvidenceResult {
  const rawOutput = step.toolOutputPreview?.trim() || undefined;
  const cleanedOutput = stripInternalNotices(rawOutput) || undefined;
  const rawLineCount = rawOutput ? rawOutput.split(/\r?\n/).length : 0;
  const parsedGlobFiles =
    step.actionKind === "glob" ? parseGlobFiles(step.toolOutputPreview, step.toolName) : [];

  const resultText =
    stripInternalNotices(step.narrator.whatFound) ||
    clipOneLine(step.assistantText, 240) ||
    (step.actionKind === "glob" && parsedGlobFiles.length > 0
      ? `共扫描到 ${parsedGlobFiles.length} 个文件`
      : undefined) ||
    clipOneLine(cleanedOutput, 220) ||
    step.toolSummary;

  const chips: StepEvidenceChip[] = [];
  let overflowCount = 0;

  if (step.actionKind === "glob") {
    if (step.toolName === "get_repo_overview") {
      const overviewChips = parseOverviewModuleChips(step.toolOutputPreview);
      if (overviewChips.length > 0) {
        return { resultText, chips: overviewChips, overflowCount: 0, rawOutput, rawLineCount };
      }
    }
    const files =
      parsedGlobFiles.length > 0
        ? parsedGlobFiles
        : [...new Set(step.targetFiles.filter(Boolean))];
    if (files.length <= 6) {
      for (const file of files) {
        chips.push({
          label: basename(file),
          meta: parentFolderHint(file),
          file,
          tone: "teal",
          tooltip: file
        });
      }
    } else {
      const groups = new Map<string, string[]>();
      for (const file of files) {
        const group = inferModuleGroup(file);
        const list = groups.get(group);
        if (list) list.push(file);
        else groups.set(group, [file]);
      }
      const ranked = [...groups.entries()].sort(
        (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
      );
      overflowCount = Math.max(0, ranked.length - 6);
      for (const [group, groupFiles] of ranked.slice(0, 6)) {
        const repFile = pickRepresentativeFile(groupFiles);
        chips.push({
          label: group,
          meta: `${groupFiles.length} 文件`,
          file: repFile,
          tone: "teal",
          tooltip: `点击打开 ${repFile}\n包含：${groupFiles.slice(0, 5).join("、")}${
            groupFiles.length > 5 ? " 等" : ""
          }`
        });
      }
    }
    return { resultText, chips, overflowCount, rawOutput, rawLineCount };
  }

  if (step.actionKind === "grep") {
    const hits = step.searchHits ?? [];
    if (hits.length > 0) {
      const byFile = new Map<
        string,
        { count: number; line?: number; preview?: string; order: number }
      >();
      let seq = 0;
      for (const hit of hits) {
        if (!hit.file) continue;
        const entry = byFile.get(hit.file);
        if (entry) {
          entry.count++;
          entry.line ??= hit.line;
          entry.preview ??= hit.preview;
        } else {
          byFile.set(hit.file, {
            count: 1,
            line: hit.line,
            preview: hit.preview,
            order: seq++
          });
        }
      }
      const excludedFiles = extractExcludedStepFiles(step, [...byFile.keys()]);
      const sorted = [...byFile.entries()].sort((a, b) => {
        const aEx = excludedFiles.has(a[0]) ? 1 : 0;
        const bEx = excludedFiles.has(b[0]) ? 1 : 0;
        if (aEx !== bEx) return aEx - bEx;
        return b[1].count - a[1].count || a[1].order - b[1].order;
      });
      overflowCount = Math.max(0, sorted.length - 5);
      for (const [file, info] of sorted.slice(0, 5)) {
        const isExcluded = excludedFiles.has(file);
        chips.push({
          label: `${basename(file)}${info.line ? `:${info.line}` : ""}`,
          meta: info.count > 1 ? `×${info.count}` : undefined,
          file,
          line: info.line,
          tone: isExcluded ? "neutral" : "teal",
          ...(isExcluded ? { excluded: true } : {}),
          tooltip: `${file}${info.line ? `:${info.line}` : ""}${
            isExcluded ? "（已排噪/排除）" : ""
          }${info.preview ? `\n${info.preview}` : ""}`
        });
      }
      return { resultText, chips, overflowCount, rawOutput, rawLineCount };
    }
  }

  if (step.actionKind === "deps") {
    const deps = (step.discoveredFiles ?? []).filter(
      (sig) => sig.file && sig.role === "dependency"
    );
    const seen = new Set<string>();
    const uniqueDeps = deps.filter((sig) => {
      if (seen.has(sig.file)) return false;
      seen.add(sig.file);
      return true;
    });
    overflowCount = Math.max(0, uniqueDeps.length - 6);
    for (const sig of uniqueDeps.slice(0, 6)) {
      chips.push({
        label: basename(sig.file),
        meta: sig.reason || parentFolderHint(sig.file),
        file: sig.file,
        line: sig.line,
        tone: "violet",
        tooltip: `${sig.file}${sig.reason ? ` · ${sig.reason}` : ""}`
      });
    }
    return { resultText, chips, overflowCount, rawOutput, rawLineCount };
  }

  if (step.actionKind === "read") {
    const seen = new Set<string>();
    if (step.primaryFile) {
      seen.add(step.primaryFile);
      const range = step.focusRange
        ? formatLineRange(step.focusRange.startLine, step.focusRange.endLine)
        : undefined;
      const meta =
        [range, step.focusRange?.symbolName].filter(Boolean).join(" · ") ||
        parentFolderHint(step.primaryFile);
      chips.push({
        label: basename(step.primaryFile),
        meta,
        file: step.primaryFile,
        line: step.focusRange?.startLine,
        tone: "emerald",
        tooltip: step.primaryFile
      });
    }
    const others = (step.discoveredFiles ?? []).filter((sig) => {
      if (!sig.file || seen.has(sig.file)) return false;
      seen.add(sig.file);
      return true;
    });
    overflowCount = Math.max(0, others.length - 3);
    for (const sig of others.slice(0, 3)) {
      chips.push({
        label: basename(sig.file),
        meta: sig.reason || parentFolderHint(sig.file),
        file: sig.file,
        line: sig.line,
        tone: "neutral",
        tooltip: sig.file
      });
    }
    return { resultText, chips, overflowCount, rawOutput, rawLineCount };
  }

  // Fallback for grep (without searchHits), edit, write, bash, summary, thought
  const tone: StepEvidenceTone =
    step.actionKind === "edit" || step.actionKind === "write"
      ? "emerald"
      : step.actionKind === "grep"
        ? "teal"
        : "neutral";
  const seen = new Set<string>();
  const combined: Array<{ file: string; line?: number; meta?: string }> = [];
  for (const sig of step.discoveredFiles ?? []) {
    if (!sig.file || seen.has(sig.file)) continue;
    seen.add(sig.file);
    combined.push({
      file: sig.file,
      line: sig.line,
      meta: sig.reason || parentFolderHint(sig.file)
    });
  }
  for (const file of step.targetFiles) {
    if (!file || seen.has(file)) continue;
    seen.add(file);
    combined.push({ file, meta: parentFolderHint(file) });
  }
  overflowCount = Math.max(0, combined.length - 5);
  for (const item of combined.slice(0, 5)) {
    chips.push({
      label: basename(item.file),
      meta: item.meta,
      file: item.file,
      line: item.line,
      tone,
      tooltip: item.file
    });
  }
  return { resultText, chips, overflowCount, rawOutput, rawLineCount };
}

const META_DISCARDED_UI_RE =
  /(?:只读探索|只读梳理|代码修复|改动方案|提交代码|不转向代码改动|无明确用户问题|working memory checkpoint|the task is vague|read-only tools|system-style instruction)/i;

const REAL_CODE_EVIDENCE_UI_RE =
  /(?:[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}\b|(?:tests?|runs|scripts|fixtures|examples|artifacts|tmp|mocks?)\/|\b[A-Z][a-z]+[A-Z][A-Za-z0-9_]*\b|\b_[A-Za-z][A-Za-z0-9_]{2,}\b|\b[a-z]+_[a-z][a-z0-9_]*\b)/;

/** Filter out meta-prompt boilerplate so the card's `排除` row only displays genuine technical exclusions. */
export function sanitizeDiscardedHypothesis(text?: string): string | undefined {
  const clean = text?.trim();
  if (!clean) return undefined;
  if (META_DISCARDED_UI_RE.test(clean) && !REAL_CODE_EVIDENCE_UI_RE.test(clean)) {
    return undefined;
  }
  return clean;
}

function isCrossTurnPair(a?: TourStep, b?: TourStep): boolean {
  if (!a || !b) return false;
  return Boolean(
    typeof a.turnIndex === "number" &&
      typeof b.turnIndex === "number" &&
      a.turnIndex > 0 &&
      b.turnIndex > 0 &&
      a.turnIndex !== b.turnIndex
  );
}

function areParallelSteps(a?: TourStep, b?: TourStep): boolean {
  if (!a || !b || isCrossTurnPair(a, b)) return false;
  const ra = (a.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  const rb = (b.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  return ra.length >= 20 && ra === rb;
}

/** Return the previous step's title and finding summary so Step 2+ can link back cleanly. */
export function getPriorStepAnchor(
  session: TourSession | null,
  activeIndex: number,
  orderedStepIndices?: readonly number[]
): PriorStepAnchor | null {
  if (!session) return null;
  let prevIndex = activeIndex - 1;
  if (orderedStepIndices && orderedStepIndices.length === session.steps.length) {
    const pos = orderedStepIndices.indexOf(activeIndex);
    if (pos <= 0) return null;
    prevIndex = orderedStepIndices[pos - 1];
  } else if (activeIndex <= 0) {
    return null;
  }
  const prev = session.steps[prevIndex];
  const curr = session.steps[activeIndex];
  if (!prev) return null;
  const title =
    prev.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() ||
    prev.toolSummary;
  const whatFound =
    prev.narrator.whatFound.trim() ||
    clipOneLine(prev.toolOutputPreview, 160) ||
    prev.toolSummary;
  const isCrossTurn = isCrossTurnPair(prev, curr);
  const isParallelWithPrior = !isCrossTurn && areParallelSteps(prev, curr);
  const currentTurnPrompt =
    curr?.turnPrompt ||
    session.turns?.find((t) => t.turnIndex === curr?.turnIndex)?.prompt;
  return {
    stepIndex: prevIndex,
    title,
    whatFound,
    ...(isParallelWithPrior ? { isParallelWithPrior: true } : {}),
    ...(isCrossTurn
      ? {
          isCrossTurn: true,
          priorTurnIndex: prev.turnIndex,
          currentTurnIndex: curr?.turnIndex,
          ...(currentTurnPrompt ? { currentTurnPrompt } : {})
        }
      : {})
  };
}

/** Return the immediate next step's compact label and whether it ran in parallel with the active step. */
export function getNextStepLink(
  session: TourSession | null,
  activeIndex: number,
  orderedStepIndices?: readonly number[]
): NextStepLinkInfo | null {
  if (!session || activeIndex < 0) return null;
  let nextIndex = activeIndex + 1;
  if (orderedStepIndices && orderedStepIndices.length === session.steps.length) {
    const pos = orderedStepIndices.indexOf(activeIndex);
    if (pos < 0 || pos >= orderedStepIndices.length - 1) return null;
    nextIndex = orderedStepIndices[pos + 1];
  }
  const curr = session.steps[activeIndex];
  const next = session.steps[nextIndex];
  if (!curr || !next) return null;
  const nextAction = formatStepAction(next);
  let targetLabel: string | undefined;
  if (nextAction.targetFile) {
    targetLabel = basename(nextAction.targetFile);
  } else if (nextAction.targetLabel) {
    targetLabel = clipOneLine(nextAction.targetLabel, 36);
  }
  const isNewTurnStart = isCrossTurnPair(curr, next);
  const isSameFileContinuation =
    !isNewTurnStart &&
    curr.actionKind === "read" &&
    next.actionKind === "read" &&
    Boolean(curr.primaryFile && curr.primaryFile === next.primaryFile);
  const nextTurnPrompt =
    next.turnPrompt ||
    session.turns?.find((t) => t.turnIndex === next.turnIndex)?.prompt;
  return {
    stepIndex: next.index ?? nextIndex,
    toolLabel: nextAction.toolLabel,
    targetLabel,
    isParallelWithCurrent: !isNewTurnStart && areParallelSteps(curr, next),
    ...(isSameFileContinuation ? { isSameFileContinuation: true } : {}),
    ...(isNewTurnStart
      ? {
          isNewTurnStart: true,
          nextTurnIndex: next.turnIndex,
          ...(nextTurnPrompt ? { nextTurnPrompt } : {})
        }
      : {})
  };
}

export type ToolPaneLayout = "expanded" | "split" | "collapsed";

export interface NextStepDirection {
  stepIndex: number;
  title: string;
  actionKind: StepActionKind;
  toolLabel: string;
  targetLabel?: string;
  targetFile?: string;
  targetLine?: number;
  rangeLabel?: string;
  transitionLabel?: string;
  reason: string;
  targetFiles: string[];
}

export interface UpcomingFileTag {
  stepIndex: number;
  isImmediateNext: boolean;
  label: string;
}

export interface GlobFileEntry {
  path: string;
  name: string;
  isEntry: boolean;
  lineCount?: number;
}

export interface GlobFileGroup {
  group: string;
  files: GlobFileEntry[];
}

export interface SearchHitFileGroup {
  file: string;
  hits: Array<{ line?: number; preview: string }>;
}

export interface DependencyResultGroups {
  upstream: string[];
  directImporters: string[];
  affectedImporters: string[];
}

export interface DiffDisplayLine {
  kind: "file" | "hunk" | "add" | "del" | "context";
  text: string;
  file?: string;
}

/** Decide the initial tool-result pane layout from the active step type and code availability. */
export function resolveAutoToolPaneLayout(
  step: TourStep | null,
  hasManualInspection: boolean,
  hasCodeFile = true
): ToolPaneLayout {
  if (!step) return "collapsed";
  if (step.actionKind === "glob" || step.actionKind === "grep" || step.actionKind === "deps") {
    return hasCodeFile ? "split" : "expanded";
  }
  if (
    step.actionKind === "bash" ||
    step.actionKind === "summary" ||
    step.actionKind === "thought"
  ) {
    if (
      !step.toolOutputPreview?.trim() &&
      !step.assistantText?.trim() &&
      !step.targetFiles.length
    ) {
      return "collapsed";
    }
    return hasCodeFile || step.primaryFile || hasManualInspection ? "split" : "expanded";
  }
  return "collapsed";
}

export type FileImportanceTier = "next" | "key" | "upcoming" | "entry";

export interface ImportantFileInfo {
  file: string;
  tier: FileImportanceTier;
  score: number;
  badge: string;
  stepIndex?: number;
  mentioned?: boolean;
  isEntry?: boolean;
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_.-]/.test(ch);
}

function isExactPathLeftBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_.\/-]/.test(ch);
}

function hasBoundedLiteralMatch(
  haystack: string,
  needle: string,
  requireNoSlashLeft: boolean
): boolean {
  if (!haystack || !needle) return false;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) return false;
    const leftChar = idx > 0 ? haystack[idx - 1] : undefined;
    const rightChar =
      idx + needle.length < haystack.length ? haystack[idx + needle.length] : undefined;
    const leftOk = requireNoSlashLeft
      ? isExactPathLeftBoundaryChar(leftChar)
      : isTokenBoundaryChar(leftChar);
    if (leftOk && isTokenBoundaryChar(rightChar)) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

/** Find candidate workspace files explicitly referenced by relative path or distinctive filename in prose. */
export function extractMentionedFiles(texts: string[], candidateFiles: string[]): Set<string> {
  const haystack = texts.map((t) => t.trim()).filter(Boolean).join("\n");
  const matched = new Set<string>();
  if (!haystack || candidateFiles.length === 0) return matched;

  const uniqueCandidates = dedupeStrings(candidateFiles);
  const baseCount = new Map<string, number>();
  for (const file of uniqueCandidates) {
    const base = basename(file);
    baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
  }

  for (const file of uniqueCandidates) {
    if (hasBoundedLiteralMatch(haystack, file, file.includes("/"))) {
      matched.add(file);
      continue;
    }
    const base = basename(file);
    if (!base.includes(".") || base.length < 4) continue;
    const isUnique = baseCount.get(base) === 1;
    const hint = parentFolderHint(file);
    const modGroup = inferModuleGroup(file);
    const contextMatched =
      base !== "index.ts" &&
      ((modGroup !== "根目录" && haystack.includes(modGroup)) ||
        (hint !== undefined && haystack.includes(hint)));
    if ((isUnique || contextMatched) && hasBoundedLiteralMatch(haystack, base, false)) {
      matched.add(file);
    }
  }
  return matched;
}

/** Rank and classify files touched or highlighted across the active step, upcoming steps, and entry points. */
export function computeImportantFileMap(
  session: TourSession | null,
  activeStep: TourStep | null,
  graph: CodeGraph | null,
  candidateFiles: string[]
): Map<string, ImportantFileInfo> {
  const map = new Map<string, ImportantFileInfo>();
  if (!activeStep && !session && !graph) return map;

  const activeIndex = activeStep?.index ?? session?.activeStepIndex ?? -1;
  const upcomingMap = getUpcomingFileMap(session, activeIndex);
  const futurePrimarySet = new Set<string>();
  if (session && activeIndex >= 0) {
    for (let idx = activeIndex + 1; idx < session.steps.length; idx++) {
      const pf = session.steps[idx]?.primaryFile;
      if (pf) futurePrimarySet.add(pf);
    }
  }

  const entrySet = new Set<string>(graph?.entryPoints ?? []);
  for (const node of graph?.nodes ?? []) {
    if (node.isEntryPoint) entrySet.add(node.id);
  }

  const pool = dedupeStrings([
    ...candidateFiles,
    ...(activeStep?.primaryFile ? [activeStep.primaryFile] : []),
    ...upcomingMap.keys(),
    ...futurePrimarySet,
    ...entrySet
  ]);

  const mentionedSet = activeStep
    ? extractMentionedFiles(
        [activeStep.narrator.whatFound, activeStep.narrator.title, activeStep.narrator.why],
        pool
      )
    : new Set<string>();
  const excludedSet = extractExcludedStepFiles(activeStep, pool);

  for (const file of pool) {
    const upcoming = upcomingMap.get(file);
    const isMentioned = mentionedSet.has(file);
    const isPrimary = activeStep?.primaryFile === file;
    const isEntry = entrySet.has(file);
    const isExcluded = excludedSet.has(file);

    if (upcoming?.isImmediateNext) {
      map.set(file, {
        file,
        tier: "next",
        score: 100,
        badge: upcoming.label,
        stepIndex: upcoming.stepIndex,
        mentioned: isMentioned || undefined,
        isEntry: isEntry || undefined
      });
      continue;
    }

    if ((isPrimary || isMentioned) && (!isExcluded || futurePrimarySet.has(file))) {
      map.set(file, {
        file,
        tier: "key",
        score: 80 + (upcoming ? 10 : 0),
        badge: upcoming ? upcoming.label : "本步重点",
        stepIndex: upcoming?.stepIndex,
        mentioned: isMentioned || undefined,
        isEntry: isEntry || undefined
      });
      continue;
    }

    if (upcoming) {
      map.set(file, {
        file,
        tier: "upcoming",
        score: futurePrimarySet.has(file) ? 70 : 50,
        badge: upcoming.label,
        stepIndex: upcoming.stepIndex,
        isEntry: isEntry || undefined
      });
      continue;
    }

    if (isEntry && !isExcluded) {
      map.set(file, {
        file,
        tier: "entry",
        score: 30,
        badge: "入口",
        isEntry: true
      });
    }
  }

  return map;
}

/** Return sorted important files for spotlight strips and prioritized chip lists. */
export function getHighlightedStepFiles(
  session: TourSession | null,
  activeStep: TourStep | null,
  graph: CodeGraph | null,
  candidateFiles: string[],
  limit = 8
): ImportantFileInfo[] {
  const map = computeImportantFileMap(session, activeStep, graph, candidateFiles);
  return [...map.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.stepIndex ?? 999) - (b.stepIndex ?? 999) ||
        a.file.localeCompare(b.file)
    )
    .slice(0, limit);
}

/** Choose the best initial file to display in CodeViewer when a step lacks a primaryFile (e.g. list_files). */
export function pickPreferredStepFile(
  session: TourSession | null,
  activeStep: TourStep | null,
  graph: CodeGraph | null,
  candidateFiles: string[]
): string | null {
  if (!activeStep) return graph?.entryPoints[0] ?? null;
  if (activeStep.primaryFile) return activeStep.primaryFile;

  const important = getHighlightedStepFiles(session, activeStep, graph, candidateFiles, 64);
  const keyFile = important.find((item) => item.tier === "key");
  if (keyFile) return keyFile.file;

  const nextFile = important.find((item) => item.tier === "next");
  if (nextFile) return nextFile.file;

  const activeIndex = activeStep.index ?? session?.activeStepIndex ?? -1;
  if (session && activeIndex >= 0) {
    for (let idx = activeIndex + 1; idx < session.steps.length; idx++) {
      const pf = session.steps[idx]?.primaryFile;
      if (pf) return pf;
    }
  }

  return graph?.entryPoints[0] ?? null;
}

/** Split result prose into plain text and clickable file-mention segments without dynamic RegExp. */
export function tokenizeResultMentions(
  text: string,
  candidateFiles: string[]
): Array<{ text: string; file?: string }> {
  if (!text || candidateFiles.length === 0) {
    return text ? [{ text }] : [];
  }

  const uniqueCandidates = dedupeStrings(candidateFiles);
  const baseCount = new Map<string, number>();
  for (const file of uniqueCandidates) {
    const base = basename(file);
    baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
  }

  const tokenToFile = new Map<string, string>();
  // Register unique distinctive basenames first, then exact paths so exact paths always win collisions.
  for (const file of uniqueCandidates) {
    const base = basename(file);
    if (base.includes(".") && base.length >= 4 && baseCount.get(base) === 1) {
      tokenToFile.set(base, file);
    }
  }
  for (const file of uniqueCandidates) {
    tokenToFile.set(file, file);
  }

  const tokens = [...tokenToFile.entries()]
    .map(([token, file]) => ({ token, file, isExact: token.includes("/") }))
    .sort((a, b) => b.token.length - a.token.length || Number(b.isExact) - Number(a.isExact));

  const segments: Array<{ text: string; file?: string }> = [];
  let plainStart = 0;
  let pos = 0;

  while (pos < text.length) {
    let matched: { token: string; file: string } | null = null;
    for (const candidate of tokens) {
      if (pos + candidate.token.length > text.length) continue;
      if (!text.startsWith(candidate.token, pos)) continue;
      const leftChar = pos > 0 ? text[pos - 1] : undefined;
      const rightChar =
        pos + candidate.token.length < text.length
          ? text[pos + candidate.token.length]
          : undefined;
      const leftOk = candidate.isExact
        ? isExactPathLeftBoundaryChar(leftChar)
        : isTokenBoundaryChar(leftChar);
      if (leftOk && isTokenBoundaryChar(rightChar)) {
        matched = { token: candidate.token, file: candidate.file };
        break;
      }
    }

    if (matched) {
      if (pos > plainStart) {
        segments.push({ text: text.slice(plainStart, pos) });
      }
      segments.push({ text: matched.token, file: matched.file });
      pos += matched.token.length;
      plainStart = pos;
    } else {
      pos += 1;
    }
  }

  if (plainStart < text.length) {
    segments.push({ text: text.slice(plainStart) });
  }

  return segments.length ? segments : [{ text }];
}

function collectStepFiles(step: TourStep): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (file?: string) => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    ordered.push(file);
  };
  push(step.primaryFile);
  for (const f of step.targetFiles) push(f);
  for (const sig of step.discoveredFiles ?? []) push(sig.file);
  for (const hit of step.searchHits ?? []) push(hit.file);
  return ordered;
}

/** Return structured direction info for the step immediately following activeIndex. */
export function getNextStepDirection(
  session: TourSession | null,
  activeIndex: number
): NextStepDirection | null {
  if (!session || activeIndex < 0 || activeIndex >= session.steps.length - 1) {
    return null;
  }
  const next = session.steps[activeIndex + 1];
  if (!next) return null;
  const action = formatStepAction(next);
  const title =
    next.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "").trim() ||
    next.toolSummary;
  const reason =
    next.narrator.why.trim() ||
    next.transitionLabel ||
    title;
  return {
    stepIndex: activeIndex + 1,
    title,
    actionKind: next.actionKind,
    toolLabel: action.toolLabel,
    targetLabel: action.targetLabel,
    targetFile: action.targetFile,
    targetLine: action.targetLine,
    rangeLabel: action.rangeLabel,
    transitionLabel: next.transitionLabel ?? next.narrator.transitionLabel,
    reason,
    targetFiles: collectStepFiles(next)
  };
}

/** Map each file touched in future steps to its earliest upcoming step badge. */
export function getUpcomingFileMap(
  session: TourSession | null,
  activeIndex: number
): Map<string, UpcomingFileTag> {
  const map = new Map<string, UpcomingFileTag>();
  if (!session || activeIndex < 0) return map;
  for (let idx = activeIndex + 1; idx < session.steps.length; idx++) {
    const step = session.steps[idx];
    if (!step) continue;
    const isImmediateNext = idx === activeIndex + 1;
    const label = isImmediateNext ? `下一步 #${idx + 1}` : `后续 #${idx + 1}`;
    for (const file of collectStepFiles(step)) {
      if (!map.has(file)) {
        map.set(file, { stepIndex: idx, isImmediateNext, label });
      }
    }
  }
  return map;
}

/** Group directory scan results by top module with graph entry-point and line metadata. */
export function parseGlobFileGroups(
  step: TourStep,
  graph: CodeGraph | null
): GlobFileGroup[] {
  const parsed = parseGlobFiles(step.toolOutputPreview, step.toolName);
  const files = parsed.length > 0 ? parsed : [...new Set(step.targetFiles.filter(Boolean))];
  if (!files.length) return [];

  const entrySet = new Set(graph?.entryPoints ?? []);
  const nodeById = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
  const groups = new Map<string, GlobFileEntry[]>();

  for (const path of files) {
    const group = inferModuleGroup(path);
    const node = nodeById.get(path);
    const entry: GlobFileEntry = {
      path,
      name: path.startsWith(group + "/") ? path.slice(group.length + 1) : basename(path),
      isEntry: entrySet.has(path) || Boolean(node?.isEntryPoint),
      lineCount: node?.lineCount
    };
    const bucket = groups.get(group);
    if (bucket) bucket.push(entry);
    else groups.set(group, [entry]);
  }

  return [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([group, entries]) => ({
      group,
      files: entries.sort(
        (a, b) => Number(b.isEntry) - Number(a.isEntry) || a.path.localeCompare(b.path)
      )
    }));
}

/** Group search/symbol hits by file, falling back to colon-delimited lines in toolOutputPreview. */
export function parseSearchResultGroups(
  step: TourStep
): { query?: string; totalHits: number; groups: SearchHitFileGroup[] } {
  const query =
    stringArg(step.toolArgs, "query") ??
    stringArg(step.toolArgs, "name") ??
    stringArg(step.toolArgs, "pattern");

  const rawHits: Array<{ file: string; line?: number; preview: string }> = [];
  if (step.searchHits?.length) {
    for (const hit of step.searchHits) {
      if (!hit.file) continue;
      rawHits.push({
        file: hit.file,
        line: hit.line,
        preview: (hit.preview ?? "").trim()
      });
    }
  } else if (step.toolOutputPreview?.trim()) {
    for (const rawLine of step.toolOutputPreview.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line === "No matches") continue;
      const match = /^([^:\s]+):(\d+)(?:-\d+)?(?::|\s)(.*)$/.exec(line);
      if (match) {
        rawHits.push({
          file: match[1],
          line: Number(match[2]),
          preview: match[3].trim()
        });
      }
    }
  }

  const byFile = new Map<
    string,
    { order: number; hits: Array<{ line?: number; preview: string }> }
  >();
  let order = 0;
  for (const hit of rawHits) {
    const existing = byFile.get(hit.file);
    if (existing) {
      existing.hits.push({ line: hit.line, preview: hit.preview });
    } else {
      byFile.set(hit.file, {
        order: order++,
        hits: [{ line: hit.line, preview: hit.preview }]
      });
    }
  }

  const groups = [...byFile.entries()]
    .sort((a, b) => b[1].hits.length - a[1].hits.length || a[1].order - b[1].order)
    .map(([file, entry]) => ({ file, hits: entry.hits }));

  return {
    query,
    totalHits: rawHits.length,
    groups
  };
}

export interface FileSearchContext {
  query?: string;
  allowWhitespaceFallback: boolean;
  hitLines: number[];
  hitLineSet: Set<number>;
  totalStepHits: number;
  totalStepFiles: number;
}

export interface HighlightInterval {
  start: number;
  end: number;
}

export interface SelectionOccurrenceQuery {
  term: string;
  wholeWord: boolean;
  sourceLine: number;
  sourceStart: number;
  sourceEnd: number;
}

export interface FileFindMatch {
  /** 1-based line number */
  line: number;
  /** 0-based start column */
  start: number;
  /** 0-based end column */
  end: number;
}

export interface FileFindOptions {
  matchCase?: boolean;
  wholeWord?: boolean;
  maxMatches?: number;
}

export interface FileFindResult {
  matches: FileFindMatch[];
  truncated: boolean;
}

const DEFAULT_MAX_FIND_MATCHES = 2000;

/**
 * Find literal occurrences across all lines of a code file for in-viewer Ctrl+F search.
 * Works across virtualized files without dynamic RegExp compilation.
 */
export function findAllMatchesInLines(
  lines: readonly string[],
  query: string,
  options: FileFindOptions = {}
): FileFindResult {
  if (!query || !lines.length) {
    return { matches: [], truncated: false };
  }
  const matchCase = Boolean(options.matchCase);
  const wholeWord = Boolean(options.wholeWord);
  const maxMatches = options.maxMatches ?? DEFAULT_MAX_FIND_MATCHES;
  const needle = matchCase ? query : query.toLowerCase();
  const needleLen = needle.length;
  const matches: FileFindMatch[] = [];
  let truncated = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || rawLine.length < needleLen) continue;
    const haystack = matchCase ? rawLine : rawLine.toLowerCase();
    let cursor = 0;
    while (cursor <= haystack.length - needleLen) {
      const idx = haystack.indexOf(needle, cursor);
      if (idx < 0) break;
      const end = idx + needleLen;
      let valid = true;
      if (wholeWord) {
        const left = idx > 0 ? rawLine[idx - 1] : undefined;
        const right = end < rawLine.length ? rawLine[end] : undefined;
        if (isIdentChar(left) || isIdentChar(right)) {
          valid = false;
        }
      }
      if (valid) {
        if (matches.length >= maxMatches) {
          truncated = true;
          return { matches, truncated };
        }
        matches.push({ line: i + 1, start: idx, end });
        cursor = end;
      } else {
        cursor = idx + 1;
      }
    }
  }

  return { matches, truncated };
}

const IDENT_ONLY_RE = /^[A-Za-z0-9_$]+$/;
const WORD_LIKE_RE = /^[\u4e00-\u9fffA-Za-z0-9_$]+$/;

/**
 * Derive a VS Code-style selection occurrence query from a single-line code selection.
 * Returns null for empty, multi-line, whitespace-only, overly long, or trivial punctuation selections.
 */
export function buildSelectionOccurrenceQuery(
  rawSelectedText: string,
  lineText: string,
  sourceLine: number,
  rawStartCol: number,
  rawEndCol: number
): SelectionOccurrenceQuery | null {
  if (!rawSelectedText) return null;
  const leadLen = (/^[ \t\r\n]+/.exec(rawSelectedText)?.[0].length) ?? 0;
  const trailLen = (/[ \t\r\n]+$/.exec(rawSelectedText)?.[0].length) ?? 0;
  const term = rawSelectedText.slice(
    leadLen,
    Math.max(leadLen, rawSelectedText.length - trailLen)
  );
  if (!term || /[\r\n]/.test(term) || term.length > 120) return null;

  const startCol = Math.min(rawStartCol, rawEndCol);
  const endCol = Math.max(rawStartCol, rawEndCol);
  const sourceStart = Math.max(0, startCol + leadLen);
  const sourceEnd =
    lineText.slice(sourceStart, sourceStart + term.length) === term
      ? sourceStart + term.length
      : Math.max(sourceStart, endCol - trailLen);
  const isIdentTerm = IDENT_ONLY_RE.test(term);
  const isWordLike = isIdentTerm || WORD_LIKE_RE.test(term);

  const leftChar = sourceStart > 0 ? lineText[sourceStart - 1] : undefined;
  const rightChar = sourceEnd < lineText.length ? lineText[sourceEnd] : undefined;
  const isWholeWordBoundary = !isIdentChar(leftChar) && !isIdentChar(rightChar);

  if (term.length === 1) {
    if (!isWordLike || !isWholeWordBoundary) return null;
    return { term, wholeWord: isIdentTerm, sourceLine, sourceStart, sourceEnd };
  }

  return {
    term,
    wholeWord: isIdentTerm && isWholeWordBoundary,
    sourceLine,
    sourceStart,
    sourceEnd
  };
}

/**
 * Find all case-sensitive occurrences of the active selection query across the entire file.
 */
export function findAllSelectionOccurrencesInLines(
  lines: readonly string[],
  query: SelectionOccurrenceQuery | null,
  maxMatches = DEFAULT_MAX_FIND_MATCHES
): FileFindResult {
  if (!query || !query.term || !lines.length) {
    return { matches: [], truncated: false };
  }
  return findAllMatchesInLines(lines, query.term, {
    matchCase: true,
    wholeWord: query.wholeWord,
    maxMatches
  });
}

/**
 * Find case-sensitive selection occurrence spans on a line, optionally excluding the active
 * selection span itself and any higher-priority intervals (pinned/hovered keyword or search marks).
 */
export function findSelectionOccurrenceIntervals(
  lineText: string,
  lineNumber: number,
  query: SelectionOccurrenceQuery | null,
  blockedIntervals: readonly HighlightInterval[] = [],
  excludeSource = true
): HighlightInterval[] {
  if (!query || !lineText || !query.term) return [];
  const term = query.term;
  const out: HighlightInterval[] = [];
  let cursor = 0;

  while (cursor <= lineText.length - term.length) {
    const idx = lineText.indexOf(term, cursor);
    if (idx < 0) break;
    const end = idx + term.length;

    let valid = true;
    if (query.wholeWord) {
      const left = idx > 0 ? lineText[idx - 1] : undefined;
      const right = end < lineText.length ? lineText[end] : undefined;
      if (isIdentChar(left) || isIdentChar(right)) {
        valid = false;
      }
    }

    if (
      valid &&
      excludeSource &&
      lineNumber === query.sourceLine &&
      idx < query.sourceEnd &&
      end > query.sourceStart
    ) {
      valid = false;
    }

    if (
      valid &&
      blockedIntervals.some((blocked) => blocked.start < end && blocked.end > idx)
    ) {
      valid = false;
    }

    if (valid) {
      out.push({ start: idx, end });
      cursor = end;
    } else {
      cursor = idx + 1;
    }
  }

  return out;
}

const REGEX_META_NO_PIPE = /[\\^$.*+?()[\]{}]/;

function findBoundedOccurrence(
  lower: string,
  term: string,
  fromIndex: number,
  wholeWord: boolean
): number {
  let idx = lower.indexOf(term, fromIndex);
  while (idx >= 0) {
    if (!wholeWord) return idx;
    const left = idx > 0 ? lower[idx - 1] : undefined;
    const right = idx + term.length < lower.length ? lower[idx + term.length] : undefined;
    if (!isIdentChar(left) && !isIdentChar(right)) {
      return idx;
    }
    idx = lower.indexOf(term, idx + 1);
  }
  return -1;
}

function collectLiteralIntervals(
  text: string,
  terms: string[],
  wholeWord = false
): HighlightInterval[] {
  const lower = text.toLowerCase();
  const intervals: HighlightInterval[] = [];
  const cleanTerms = dedupeStrings(
    terms
      .map((term) => term.trim().toLowerCase())
      .filter((term) => term.length > 0)
  ).sort((a, b) => b.length - a.length);

  if (!cleanTerms.length) return intervals;

  let cursor = 0;
  while (cursor < lower.length) {
    let bestStart = -1;
    let bestLen = 0;
    for (const term of cleanTerms) {
      const idx = findBoundedOccurrence(lower, term, cursor, wholeWord);
      if (idx < 0) continue;
      if (
        bestStart < 0 ||
        idx < bestStart ||
        (idx === bestStart && term.length > bestLen)
      ) {
        bestStart = idx;
        bestLen = term.length;
      }
    }
    if (bestStart < 0 || bestLen <= 0) break;
    intervals.push({ start: bestStart, end: bestStart + bestLen });
    cursor = bestStart + bestLen;
  }

  return intervals;
}

/** Find non-overlapping case-insensitive literal match spans without dynamic RegExp. */
export function findHighlightIntervals(
  text: string,
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): HighlightInterval[] {
  const trimmed = query?.trim();
  if (!trimmed || !text) return [];

  const exact = collectLiteralIntervals(text, [trimmed], wholeWord);
  if (exact.length > 0) return exact;

  if (trimmed.includes("|") && !REGEX_META_NO_PIPE.test(trimmed)) {
    const branches = trimmed
      .split("|")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (branches.length > 1) {
      const alt = collectLiteralIntervals(text, branches, wholeWord);
      if (alt.length > 0) return alt;
    }
  }

  if (allowWhitespaceFallback && /\s/.test(trimmed)) {
    const words = trimmed
      .split(/\s+/)
      .map((word) => word.trim())
      .filter((word) => word.length >= 2);
    if (words.length > 1) {
      return collectLiteralIntervals(text, words, wholeWord);
    }
  }

  return [];
}

/** Split text into matched and unmatched literal substrings case-insensitively without dynamic RegExp. */
export function highlightQuerySegments(
  text: string,
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): Array<{ text: string; match: boolean }> {
  if (!text) return [{ text: "", match: false }];
  const intervals = findHighlightIntervals(text, query, allowWhitespaceFallback, wholeWord);
  if (!intervals.length) {
    return [{ text, match: false }];
  }
  const segments: Array<{ text: string; match: boolean }> = [];
  let cursor = 0;
  for (const span of intervals) {
    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start), match: false });
    }
    segments.push({ text: text.slice(span.start, span.end), match: true });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments.length ? segments : [{ text, match: false }];
}

/** Overlay search-query match spans onto syntax-highlighted tokens across token boundaries. */
export function highlightSyntaxTokens<T extends { kind: string; text: string }>(
  tokens: T[],
  query?: string,
  allowWhitespaceFallback = false,
  wholeWord = false
): Array<{ kind: T["kind"]; text: string; match: boolean }> {
  if (!tokens.length) return [];
  if (!query?.trim()) {
    return tokens.map((tok) => ({ kind: tok.kind, text: tok.text, match: false }));
  }

  let fullLine = "";
  for (const tok of tokens) fullLine += tok.text;
  const intervals = findHighlightIntervals(
    fullLine,
    query,
    allowWhitespaceFallback,
    wholeWord
  );
  if (!intervals.length) {
    return tokens.map((tok) => ({ kind: tok.kind, text: tok.text, match: false }));
  }

  const out: Array<{ kind: T["kind"]; text: string; match: boolean }> = [];
  let intervalIdx = 0;
  let lineOffset = 0;

  for (const tok of tokens) {
    const tokStart = lineOffset;
    const tokEnd = lineOffset + tok.text.length;
    lineOffset = tokEnd;

    while (intervalIdx < intervals.length && intervals[intervalIdx].end <= tokStart) {
      intervalIdx++;
    }

    if (intervalIdx >= intervals.length || intervals[intervalIdx].start >= tokEnd) {
      out.push({ kind: tok.kind, text: tok.text, match: false });
      continue;
    }

    let localPos = tokStart;
    let scanIdx = intervalIdx;
    while (scanIdx < intervals.length && intervals[scanIdx].start < tokEnd) {
      const span = intervals[scanIdx];
      const matchStart = Math.max(localPos, span.start);
      const matchEnd = Math.min(tokEnd, span.end);
      if (matchStart > localPos) {
        out.push({
          kind: tok.kind,
          text: tok.text.slice(localPos - tokStart, matchStart - tokStart),
          match: false
        });
      }
      if (matchEnd > matchStart) {
        out.push({
          kind: tok.kind,
          text: tok.text.slice(matchStart - tokStart, matchEnd - tokStart),
          match: true
        });
      }
      localPos = matchEnd;
      if (span.end <= tokEnd) {
        scanIdx++;
      } else {
        break;
      }
    }
    intervalIdx = scanIdx;

    if (localPos < tokEnd) {
      out.push({
        kind: tok.kind,
        text: tok.text.slice(localPos - tokStart),
        match: false
      });
    }
  }

  return out;
}

/** Extract search query and sorted matched line numbers for the file currently shown in CodeViewer. */
export function getStepFileSearchContext(
  step: TourStep | null,
  displayedFile: string | null
): FileSearchContext {
  const empty: FileSearchContext = {
    query: undefined,
    allowWhitespaceFallback: false,
    hitLines: [],
    hitLineSet: new Set<number>(),
    totalStepHits: 0,
    totalStepFiles: 0
  };
  if (!step || (step.actionKind !== "grep" && !(step.searchHits?.length))) {
    return empty;
  }

  const parsed = parseSearchResultGroups(step);
  const hasExplicitQuery = Boolean(
    stringArg(step.toolArgs, "query") ?? stringArg(step.toolArgs, "name")
  );
  const allowWhitespaceFallback = !hasExplicitQuery && Boolean(stringArg(step.toolArgs, "pattern"));

  const hitLineSet = new Set<number>();
  if (displayedFile) {
    const fileGroup = parsed.groups.find((group) => group.file === displayedFile);
    if (fileGroup) {
      for (const hit of fileGroup.hits) {
        if (hit.line !== undefined && hit.line >= 1) {
          hitLineSet.add(hit.line);
        }
      }
    }
  }
  const hitLines = [...hitLineSet].sort((a, b) => a - b);

  return {
    query: parsed.query,
    allowWhitespaceFallback,
    hitLines,
    hitLineSet,
    totalStepHits: parsed.totalHits,
    totalStepFiles: parsed.groups.length
  };
}

function parseDepCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.toLowerCase() !== "none in graph");
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Parse inspect_dependencies output together with graph discovery signals and blast radius. */
export function parseDependencyResult(step: TourStep): DependencyResultGroups {
  const upstream: string[] = [];
  const directImporters: string[] = [];
  const affectedImporters: string[] = [];

  for (const rawLine of (step.toolOutputPreview ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Dependencies:/i.test(line)) {
      upstream.push(...parseDepCsv(line.slice("Dependencies:".length)));
    } else if (/^Direct importers:/i.test(line)) {
      directImporters.push(...parseDepCsv(line.slice("Direct importers:".length)));
    } else if (/^Affected importers:/i.test(line)) {
      affectedImporters.push(...parseDepCsv(line.slice("Affected importers:".length)));
    }
  }

  for (const sig of step.discoveredFiles ?? []) {
    if (!sig.file || sig.role !== "dependency") continue;
    if (sig.reason?.includes("依赖")) upstream.push(sig.file);
    else if (sig.reason?.includes("引用")) directImporters.push(sig.file);
  }
  for (const file of step.blastRadiusFiles) {
    if (file) affectedImporters.push(file);
  }

  return {
    upstream: dedupeStrings(upstream),
    directImporters: dedupeStrings(directImporters),
    affectedImporters: dedupeStrings(affectedImporters)
  };
}

/** Classify git diff output lines for color-coded rendering and file-header click targets. */
export function parseDiffLines(rawOutput: string): DiffDisplayLine[] {
  if (!rawOutput.trim()) return [];
  return rawOutput.split(/\r?\n/).map((line) => {
    if (line.startsWith("diff --git ")) {
      const quoted = / b\/"([^"]+)"$/.exec(line);
      const plain = / b\/([^\s]+)$/.exec(line);
      const file = quoted?.[1] ?? plain?.[1];
      return { kind: "file", text: line, file };
    }
    if (line.startsWith("@@")) {
      return { kind: "hunk", text: line };
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      return { kind: "add", text: line };
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
      return { kind: "del", text: line };
    }
    return { kind: "context", text: line };
  });
}

export interface StepSymbolUsage {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface StepContractBridge {
  nextStepIndex: number;
  nextStepFile?: string;
  nextStepToolLabel: string;
  usedInNext: StepSymbolUsage[];
  neededOutsideRange: StepSymbolUsage[];
  rangeSymbolCount: number;
}

export interface CodeBridgeBookmark {
  line: number;
  nextStepIndex: number;
  nextLabel: string;
  snippet: string;
}

const GENERIC_BRIDGE_FILE_STEMS = new Set([
  "index", "main", "app", "mod", "lib", "utils", "helpers", "types", "config"
]);

/** Locate concrete source lines that lead directly into the next exploration step. */
export function extractCodeBridgeBookmarks(
  session: TourSession | null,
  activeStep: TourStep | null,
  displayedFile: string | null
): CodeBridgeBookmark[] {
  if (!session || !activeStep || !displayedFile) return [];
  if (activeStep.actionKind !== "read" || activeStep.primaryFile !== displayedFile) return [];
  const activeIndex = activeStep.index ?? session.activeStepIndex;
  const next = session.steps[activeIndex + 1];
  if (!next || next.actionKind === "glob" || isCrossTurnPair(activeStep, next)) return [];

  const terms: string[] = [];
  const addTerm = (value?: unknown) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (term.length >= 3 && !terms.includes(term)) terms.push(term);
  };
  addTerm(next.toolArgs?.name);
  addTerm(next.toolArgs?.symbol);
  addTerm(next.toolArgs?.query);
  addTerm(next.focusRange?.symbolName);
  if (next.primaryFile && next.primaryFile !== activeStep.primaryFile) {
    const base = basename(next.primaryFile);
    const stem = base.replace(/\.[^.]+$/, "");
    addTerm(next.primaryFile.replace(/\.[^.]+$/, "").replace(/\//g, "."));
    addTerm(base);
    if (!GENERIC_BRIDGE_FILE_STEMS.has(stem.toLowerCase())) addTerm(stem);
  }
  if (!terms.length) return [];

  const matchesTarget = (code: string) =>
    terms.some((term) =>
      term.includes(".") || term.includes("/")
        ? code.includes(term)
        : hasIdentifierMatch(code, term, 3)
    );
  const usage = activeStep.narrator.nextStepUsage ?? "";
  const citedLines = new Set(
    [...usage.matchAll(/\bL(\d+)\b/gi)].map((match) => Number(match[1]))
  );
  const scored: Array<{
    bookmark: CodeBridgeBookmark;
    score: number;
    order: number;
  }> = [];
  const seenLines = new Set<number>();
  const action = formatStepAction(next);
  const nextLabel = [action.toolLabel, action.targetLabel].filter(Boolean).join(" ");
  const nextStepIndex = next.index ?? activeIndex + 1;

  const addCandidate = (line: number, source: string, order: number) => {
    const code = source.trim();
    if (!Number.isSafeInteger(line) || line < 1 || seenLines.has(line)) return;
    if (!code || !matchesTarget(code)) return;
    const isComment = /^(?:#|\/\/|\*|"""|<!--)/.test(code);
    const isImportOrDispatch =
      /\b(?:import|from|require|return|new|await)\b|\([A-Za-z0-9_*,=\s]*\)/.test(code);
    const clipped = code.length > 140 ? `${code.slice(0, 137)}...` : code;
    scored.push({
      bookmark: { line, nextStepIndex, nextLabel, snippet: clipped },
      score: (isComment ? 1 : 4) + (isImportOrDispatch ? 3 : 0) + (citedLines.has(line) ? 5 : 0),
      order
    });
    seenLines.add(line);
  };

  const previewLines = (activeStep.toolOutputPreview ?? "").split(/\r?\n/);
  previewLines.forEach((rawLine, index) => {
    const raw = rawLine.trim();
    if (!raw || /^\/\/\s*Symbol:/i.test(raw)) return;
    const match = /^(?:L)?(\d+)\s*:\s?(.*)$/i.exec(raw);
    if (match) addCandidate(Number(match[1]), match[2], index);
  });

  for (const match of usage.matchAll(/\bL(\d+)\s*:\s*([^\n]+)/gi)) {
    const line = Number(match[1]);
    const snippet = match[2].split(/[；。]/, 1)[0].trim();
    addCandidate(line, snippet, previewLines.length + line);
  }

  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, 3)
    .map((item) => item.bookmark);
}

function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "$"
  );
}

function hasIdentifierMatch(haystack: string, name: string, minLength = 2): boolean {
  if (!haystack || name.length < minLength) return false;
  let from = 0;
  while (from <= haystack.length - name.length) {
    const idx = haystack.indexOf(name, from);
    if (idx < 0) return false;
    const left = idx > 0 ? haystack[idx - 1] : undefined;
    const right = idx + name.length < haystack.length ? haystack[idx + name.length] : undefined;
    if (!isIdentChar(left) && !isIdentChar(right)) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}

function formatSymbolUsageList(items: StepSymbolUsage[], limit = 5): string {
  const shown = items.slice(0, limit).map((s) => `${s.name}(L${s.startLine})`);
  if (items.length > limit) {
    return `${shown.join("、")} 等 ${items.length} 项`;
  }
  return shown.join("、");
}

const GENERIC_BRIDGE_OUTSIDE_SYMBOLS = new Set([
  "__init__", "__str__", "__repr__", "__enter__", "__exit__",
  "run", "get", "set", "put", "pop", "add", "read", "write", "open", "close",
  "sleep", "init", "main", "start", "stop", "load", "save", "parse", "format",
  "render", "update", "clear", "reset", "check", "test", "probe", "query"
]);

/** Detect which symbols/contracts from the active step are used in the immediate next step vs outside its read range. */
export function analyzeStepContractBridge(
  session: TourSession | null,
  activeStep: TourStep | null,
  graph: CodeGraph | null
): StepContractBridge | null {
  if (!session || !activeStep || !graph || !activeStep.primaryFile) return null;
  if (activeStep.actionKind !== "read") return null;
  const activeIndex = activeStep.index ?? session.activeStepIndex;
  if (activeIndex < 0) return null;
  const next = session.steps[activeIndex + 1];
  if (!next || next.actionKind === "glob" || isCrossTurnPair(activeStep, next)) return null;

  const node = graph.nodes.find((n) => n.id === activeStep.primaryFile);
  if (!node || node.symbols.length === 0) return null;

  const isParallel = areParallelSteps(activeStep, next);
  const haystack = [
    next.toolOutputPreview,
    next.toolSummary,
    next.toolArgs ? JSON.stringify(next.toolArgs) : "",
    ...(next.searchHits ?? []).map((h) => h.preview ?? ""),
    isParallel ? "" : next.rawReasoning
  ]
    .filter(Boolean)
    .join("\n");

  const range = activeStep.focusRange;
  const inRange: StepSymbolUsage[] = [];
  const outsideRange: StepSymbolUsage[] = [];
  for (const sym of node.symbols) {
    const item: StepSymbolUsage = {
      name: sym.name,
      kind: sym.kind,
      startLine: sym.startLine,
      endLine: sym.endLine,
      exported: sym.exported
    };
    const overlaps = !range || (sym.endLine >= range.startLine && sym.startLine <= range.endLine);
    if (overlaps) inRange.push(item);
    else outsideRange.push(item);
  }

  const astMatches = new Set<string>();
  if (next.primaryFile && activeStep.primaryFile && graph.symbolEdges?.length) {
    for (const se of graph.symbolEdges) {
      if (se.sourceFile === next.primaryFile && se.targetFile === activeStep.primaryFile) {
        astMatches.add(se.targetSymbol);
      } else if (se.sourceFile === activeStep.primaryFile && se.targetFile === next.primaryFile && se.sourceSymbol) {
        astMatches.add(se.sourceSymbol);
      }
    }
  }

  const sortByLine = (a: StepSymbolUsage, b: StepSymbolUsage) => a.startLine - b.startLine;
  const usedInNext = inRange
    .filter((sym) => astMatches.has(sym.name) || hasIdentifierMatch(haystack, sym.name))
    .sort(sortByLine);
  const neededOutsideRange = outsideRange
    .filter(
      (sym) =>
        !GENERIC_BRIDGE_OUTSIDE_SYMBOLS.has(sym.name) &&
        (astMatches.has(sym.name) || hasIdentifierMatch(haystack, sym.name))
    )
    .sort(sortByLine);

  if (usedInNext.length === 0 && neededOutsideRange.length === 0) {
    return null;
  }

  return {
    nextStepIndex: next.index ?? activeIndex + 1,
    nextStepFile: next.primaryFile,
    nextStepToolLabel: formatStepAction(next).toolLabel,
    usedInNext,
    neededOutsideRange,
    rangeSymbolCount: inRange.length
  };
}

/** Generate a grounded fallback description of which contracts the next step consumes when LLM fields are absent. */
export function buildFallbackNextStepUsage(
  bridge: StepContractBridge | null,
  activeStep: TourStep
): string | undefined {
  if (!bridge) return undefined;
  const nextNo = bridge.nextStepIndex + 1;
  const nextTarget = bridge.nextStepFile ? basename(bridge.nextStepFile) : bridge.nextStepToolLabel;
  const rangeText = activeStep.focusRange
    ? `当前所读 L${activeStep.focusRange.startLine}–${activeStep.focusRange.endLine} 片段`
    : "本段";

  if (bridge.usedInNext.length > 0 && bridge.neededOutsideRange.length > 0) {
    return `下一步 #${nextNo}（${nextTarget}）直接用到了${rangeText}中的 ${formatSymbolUsageList(
      bridge.usedInNext
    )}；同时还引入了同文件当前片段之外尚未读到的 ${formatSymbolUsageList(
      bridge.neededOutsideRange
    )}。`;
  }
  if (bridge.usedInNext.length > 0) {
    return `下一步 #${nextNo}（${nextTarget}）直接消费了本段确认的 ${formatSymbolUsageList(
      bridge.usedInNext
    )}。`;
  }
  return `下一步 #${nextNo}（${nextTarget}）暂未直接使用${rangeText}内的符号，但已引入同文件其余位置的 ${formatSymbolUsageList(
    bridge.neededOutsideRange
  )}。`;
}

/** Extract LLM-supplied pitfalls or derive grounded structural warnings from step scope and mutation blast radius. */
export function extractStepPitfalls(
  activeStep: TourStep,
  _graph: CodeGraph | null,
  bridge: StepContractBridge | null
): string[] {
  const fromNarrator = dedupeStrings(
    (activeStep.narrator.pitfalls ?? [])
      .map((item) => item.trim())
      .filter((item) => Boolean(item) && !item.includes("静态工作区依赖图已截断"))
  );
  if (fromNarrator.length > 0) {
    return fromNarrator.slice(0, 4);
  }

  const out: string[] = [];
  if (bridge && bridge.neededOutsideRange.length > 0 && activeStep.focusRange) {
    out.push(
      `当前仅读取了 L${activeStep.focusRange.startLine}–${activeStep.focusRange.endLine}，而下一步 #${
        bridge.nextStepIndex + 1
      } 已依赖同文件后续位置的 ${formatSymbolUsageList(
        bridge.neededOutsideRange,
        4
      )}，仅看当前片段容易遗漏关键契约定义。`
    );
  }
  const isMutationStep =
    activeStep.actionKind === "edit" ||
    activeStep.actionKind === "write" ||
    activeStep.toolName?.toLowerCase() === "propose_edit";
  if (isMutationStep && activeStep.blastRadiusFiles.length >= 10) {
    const subject = activeStep.primaryFile ? basename(activeStep.primaryFile) : "当前模块";
    out.push(
      `${subject} 属于高扇出契约/枢纽节点（下游影响 ${activeStep.blastRadiusFiles.length} 个文件），调整字段命名、可选性或导出签名时必须同步对齐上下游消费方。`
    );
  }
  return out.slice(0, 3);
}

export interface CodeHoverTarget {
  file: string;
  line: number;
  endLine?: number;
  term: string;
  kind: "symbol" | "field" | "file" | "term" | "line";
  preferDiff?: boolean;
}

export interface RichTextSegment {
  text: string;
  file?: string;
  hoverTarget?: CodeHoverTarget;
  kind?: "symbol" | "field" | "file" | "term" | "line";
  /** Concise non-scrolling hover explanation (symbol role, definition location, or usage excerpt). */
  gloss?: string;
}

export interface ScannableTextBlocks {
  lead?: string;
  points: string[];
}

export interface RichHighlightOptions {
  candidateFiles: string[];
  targetFile?: string | null;
  graph?: CodeGraph | null;
  fileContent?: string | null;
  focusRange?: { startLine: number; endLine: number };
}

function stripLeadingBullet(raw: string): string {
  return raw.replace(/^(?:[-•*]\s+|\d+[.)、]\s*)/, "").trim();
}

function splitAtTopLevelDelimiters(text: string, delimiters: Set<string>): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "（") {
      depth++;
    } else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0 && delimiters.has(ch)) {
      const slice = stripLeadingBullet(text.slice(start, i));
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = stripLeadingBullet(text.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

function findTopLevelLeadColon(clause: string): number {
  let depth = 0;
  for (let i = 0; i < clause.length && i <= 34; i++) {
    const ch = clause[i];
    if (ch === "(" || ch === "（") depth++;
    else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      if (ch === "：") return i;
      if (ch === ":") {
        const prev = clause[i - 1] ?? "";
        const next = clause[i + 1] ?? "";
        if (!/\d/.test(prev) && !/\d/.test(next) && next !== "/") {
          return i;
        }
      }
    }
  }
  return -1;
}

function splitLongClauseAtPascalCase(clause: string, maxPoints = 5): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (ch === "(" || ch === "（") depth++;
    else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0 && (ch === "，" || ch === ",")) {
      let j = i + 1;
      while (j < clause.length && clause[j] === " ") j++;
      if (/^[A-Z][A-Za-z0-9_]*[a-z]/.test(clause.slice(j))) {
        const seg = stripLeadingBullet(clause.slice(start, i));
        if (seg) parts.push(seg);
        start = j;
        if (parts.length >= maxPoints - 1) break;
      }
    }
  }
  const tail = stripLeadingBullet(clause.slice(start));
  if (tail) parts.push(tail);
  return parts.length > 1 ? parts.slice(0, maxPoints) : [clause];
}

/** Break dense step narration prose into an optional short lead line plus scannable bullet points. */
export function formatScannablePoints(text: string): ScannableTextBlocks {
  const normalized = text.trim();
  if (!normalized) return { points: [] };

  const clauses = splitAtTopLevelDelimiters(normalized, new Set(["\n", "；", ";", "。"]));
  if (!clauses.length) return { points: [] };

  let lead: string | undefined;
  const first = clauses[0];
  const colonIdx = findTopLevelLeadColon(first);
  if (colonIdx > 0) {
    const prefix = first.slice(0, colonIdx).trim();
    const rest = stripLeadingBullet(first.slice(colonIdx + 1));
    if (prefix.length <= 34 && rest && (clauses.length >= 2 || rest.length > 36)) {
      lead = prefix;
      clauses[0] = rest;
    }
  }

  let points = clauses.filter(Boolean);
  if (points.length === 1 && points[0].length > 110) {
    points = splitLongClauseAtPascalCase(points[0], 5);
  }

  return { lead, points };
}

const TERM_STOPWORDS = new Set([
  "http",
  "https",
  "json",
  "html",
  "css",
  "ws",
  "api",
  "llm",
  "cli",
  "url",
  "id",
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "void",
  "any",
  "unknown",
  "never",
  "object",
  "type",
  "interface",
  "class",
  "enum",
  "const",
  "let",
  "var",
  "function",
  "return",
  "import",
  "export",
  "from",
  "async",
  "await",
  "new",
  "this",
  "if",
  "else",
  "for",
  "of",
  "in",
  "as",
  "is"
]);

function isRichIdentStart(ch: string | undefined): boolean {
  if (!ch) return false;
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function findLineInRange(
  fileLines: string[],
  term: string,
  startLine: number,
  endLine: number,
  preferDecl = false
): number | undefined {
  if (!fileLines.length || !term) return undefined;
  const minLine = Math.max(1, startLine);
  const maxLine = Math.min(fileLines.length, endLine);
  let fallbackLine: number | undefined;
  for (let ln = minLine; ln <= maxLine; ln++) {
    const lineText = fileLines[ln - 1];
    if (!hasIdentifierMatch(lineText, term, 1)) continue;
    if (!preferDecl) return ln;
    const decl = /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??:/.exec(lineText);
    if (decl?.[1] === term) return ln;
    fallbackLine ??= ln;
  }
  return fallbackLine;
}

/** Tokenize prose into clickable files and hover-interactive symbols/fields mapped to exact code lines. */
export function tokenizeRichHighlights(
  text: string,
  options: RichHighlightOptions
): RichTextSegment[] {
  if (!text) return [];

  const uniqueFiles = dedupeStrings(options.candidateFiles);
  const baseCount = new Map<string, number>();
  for (const file of uniqueFiles) {
    const base = basename(file);
    baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
  }
  const fileMap = new Map<string, string>();
  for (const file of uniqueFiles) {
    const base = basename(file);
    if (base.includes(".") && base.length >= 4 && baseCount.get(base) === 1) {
      fileMap.set(base, file);
    }
  }
  for (const file of uniqueFiles) {
    fileMap.set(file, file);
  }
  const fileTokens = [...fileMap.entries()]
    .map(([token, file]) => ({ token, file, isExact: token.includes("/") }))
    .sort((a, b) => b.token.length - a.token.length || Number(b.isExact) - Number(a.isExact));

  const targetFile = options.targetFile || undefined;
  const targetNode =
    targetFile && options.graph
      ? options.graph.nodes.find((node) => node.id === targetFile)
      : undefined;
  type LocalSymbolEntry = NonNullable<typeof targetNode>["symbols"][number];
  const symbolsByName = new Map<string, LocalSymbolEntry[]>();
  for (const sym of targetNode?.symbols ?? []) {
    const bucket = symbolsByName.get(sym.name);
    if (bucket) bucket.push(sym);
    else symbolsByName.set(sym.name, [sym]);
  }
  for (const bucket of symbolsByName.values()) {
    if (bucket.length > 1) {
      bucket.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
    }
  }

  const parseNearbyLineHint = (
    tokenStart: number,
    tokenEnd: number
  ): { startLine: number; endLine: number } | undefined => {
    const after = text.slice(tokenEnd, Math.min(text.length, tokenEnd + 22));
    const afterMatch = /^[\s()（）]*:?L(\d+)(?:\s*[-–~—]\s*(\d+))?/.exec(after);
    if (afterMatch) {
      const startLine = Number(afterMatch[1]);
      const endLine = afterMatch[2] ? Number(afterMatch[2]) : startLine;
      if (Number.isFinite(startLine) && startLine >= 1) {
        return { startLine, endLine: Math.max(startLine, endLine) };
      }
    }
    const before = text.slice(Math.max(0, tokenStart - 26), tokenStart);
    const beforeMatch = /L(\d+)(?:\s*[-–~—]\s*(\d+))?[\s（(\-–:：]*$/.exec(before);
    if (beforeMatch) {
      const startLine = Number(beforeMatch[1]);
      const endLine = beforeMatch[2] ? Number(beforeMatch[2]) : startLine;
      if (Number.isFinite(startLine) && startLine >= 1) {
        return { startLine, endLine: Math.max(startLine, endLine) };
      }
    }
    return undefined;
  };

  const rangeDistance = (
    sym: { startLine: number; endLine: number },
    range: { startLine: number; endLine: number }
  ): number => {
    if (sym.endLine >= range.startLine && sym.startLine <= range.endLine) return 0;
    return sym.endLine < range.startLine
      ? range.startLine - sym.endLine
      : sym.startLine - range.endLine;
  };

  let enclosingContainerCtx: LocalSymbolEntry | undefined =
    targetNode && options.focusRange
      ? targetNode.symbols.find(
          (sym) =>
            (sym.kind === "class" || sym.kind === "interface") &&
            sym.endLine >= options.focusRange!.startLine &&
            sym.startLine <= options.focusRange!.endLine
        )
      : undefined;
  let enclosingExplicit = false;

  const resolveLocalSymbol = (
    name: string,
    tokenStart: number,
    tokenEnd: number
  ): LocalSymbolEntry | undefined => {
    const candidates = symbolsByName.get(name);
    if (!candidates?.length) return undefined;
    if (candidates.length === 1) return candidates[0];

    const lineHint = parseNearbyLineHint(tokenStart, tokenEnd);
    const focus = options.focusRange;
    const container = enclosingContainerCtx;

    let best = candidates[0];
    let bestScore = -Infinity;
    for (const sym of candidates) {
      let score = 0;
      if (lineHint) {
        const dist = rangeDistance(sym, lineHint);
        if (dist === 0) {
          score += 1000 - Math.abs(sym.startLine - lineHint.startLine) * 0.01;
        } else {
          score -= Math.min(500, dist);
        }
      }
      if (
        container &&
        container !== sym &&
        sym.startLine >= container.startLine &&
        sym.endLine <= container.endLine
      ) {
        score += enclosingExplicit ? 600 : 250;
      }
      if (focus) {
        const dist = rangeDistance(sym, focus);
        if (dist === 0) {
          score += 200;
          if (sym.startLine >= focus.startLine && sym.startLine <= focus.endLine) {
            score += 40;
          }
        } else {
          score -= Math.min(180, dist * 0.15);
        }
      }
      // Small deterministic tie-breaker favoring earlier declaration
      score -= sym.startLine * 1e-6;
      if (score > bestScore) {
        bestScore = score;
        best = sym;
      }
    }
    return best;
  };

  // Cross-file symbol definition map for concise hover glosses on domain types/classes (e.g. EventBus, AdbRunner).
  const upstreamFiles = new Set<string>();
  if (targetFile && options.graph) {
    for (const edge of options.graph.edges) {
      if (edge.source === targetFile) upstreamFiles.add(edge.target);
    }
  }
  const crossFileSymbolMap = new Map<
    string,
    { file: string; startLine: number; endLine: number; kind: SymbolKind; signature?: string; score: number }
  >();
  if (options.graph) {
    for (const gNode of options.graph.nodes) {
      if (gNode.id === targetFile || isNoisePath(gNode.id)) continue;
      const isUpstream = upstreamFiles.has(gNode.id);
      for (const sym of gNode.symbols) {
        if (sym.name.length < 3) continue;
        const score = (isUpstream ? 10 : 0) + (sym.kind === "class" || sym.kind === "interface" ? 4 : sym.exported ? 2 : 0);
        const existing = crossFileSymbolMap.get(sym.name);
        if (!existing || score > existing.score) {
          crossFileSymbolMap.set(sym.name, {
            file: gNode.id,
            startLine: sym.startLine,
            endLine: sym.endLine,
            kind: sym.kind,
            signature: sym.signature,
            score
          });
        }
      }
    }
  }

  const SPECIAL_METHOD_GLOSS: Record<string, string> = {
    __init__: "类构造方法（初始化实例状态）",
    __enter__: "上下文管理器入口钩子",
    __exit__: "上下文管理器退出清理钩子",
    __call__: "对象可调用入口",
    constructor: "类构造方法（初始化实例状态）"
  };

  const formatSymbolKindCn = (kind: SymbolKind): string => {
    switch (kind) {
      case "class": return "类";
      case "interface": return "接口";
      case "type": return "类型";
      case "function": return "函数";
      case "method": return "方法";
      case "const": return "常量";
      default: return "符号";
    }
  };

  const fileLines = options.fileContent ? options.fileContent.split(/\r?\n/) : [];
  const lineSnippetAt = (lineNo?: number): string | undefined => {
    if (!lineNo || lineNo < 1 || lineNo > fileLines.length) return undefined;
    const raw = fileLines[lineNo - 1]?.trim();
    if (!raw) return undefined;
    return raw.length > 72 ? `${raw.slice(0, 69)}…` : raw;
  };
  const buildLocalSymbolGloss = (sym: { name: string; kind: SymbolKind; startLine: number; endLine: number; signature?: string }): string => {
    const special = SPECIAL_METHOD_GLOSS[sym.name];
    const role = special ?? `${formatSymbolKindCn(sym.kind)} ${sym.name}`;
    const sig = sym.signature ? ` · ${sym.signature.slice(0, 72)}` : "";
    const loc = targetFile ? `${basename(targetFile)}:L${sym.startLine}${sym.endLine > sym.startLine ? `–${sym.endLine}` : ""}` : `L${sym.startLine}`;
    return `${role}（${loc}${sig}）· 点击在代码区跳转并高亮`;
  };
  const buildFieldGloss = (term: string, refLine: number): string => {
    const cross = crossFileSymbolMap.get(term);
    if (cross) {
      const sig = cross.signature ? ` · ${cross.signature.slice(0, 68)}` : "";
      return `${formatSymbolKindCn(cross.kind)} ${term} · 定义于 ${cross.file}:L${cross.startLine}${sig} · 当前文件 L${refLine} 引用 · 点击跳转并高亮`;
    }
    const special = SPECIAL_METHOD_GLOSS[term];
    const excerpt = lineSnippetAt(refLine);
    const detail = special ?? (excerpt ? `L${refLine}: ${excerpt}` : `${targetFile ? basename(targetFile) : ""}:L${refLine}`);
    return `${term} · ${detail} · 点击在代码区跳转并高亮`;
  };
  const declaredFieldNames = new Set<string>();
  for (const line of fileLines) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??:/.exec(line);
    if (m?.[1]) declaredFieldNames.add(m[1]);
  }

  const findIdentifierLine = (
    term: string,
    preferRange?: { startLine: number; endLine: number }
  ): number | undefined => {
    if (!fileLines.length) return undefined;
    const preferDecl = declaredFieldNames.has(term);
    if (preferRange) {
      const hit = findLineInRange(
        fileLines,
        term,
        preferRange.startLine,
        preferRange.endLine,
        preferDecl
      );
      if (hit !== undefined) return hit;
    }
    if (options.focusRange) {
      const hit = findLineInRange(
        fileLines,
        term,
        options.focusRange.startLine,
        options.focusRange.endLine,
        preferDecl
      );
      if (hit !== undefined) return hit;
    }
    return findLineInRange(fileLines, term, 1, fileLines.length, preferDecl);
  };

  const segments: RichTextSegment[] = [];
  let plainStart = 0;
  let pos = 0;
  let lastFileMention: { file: string; endPos: number } | undefined;
  let activeSymbolCtx =
    targetNode && options.focusRange
      ? targetNode.symbols.find(
          (sym) =>
            sym.endLine >= options.focusRange!.startLine &&
            sym.startLine <= options.focusRange!.endLine
        )
      : undefined;

  const pushPlainUpTo = (end: number) => {
    if (end > plainStart) {
      segments.push({ text: text.slice(plainStart, end) });
    }
  };

  while (pos < text.length) {
    // 1. File paths / distinctive unique basenames (with optional :line or :Lstart–end suffix)
    let matchedFile: { token: string; file: string } | null = null;
    for (const candidate of fileTokens) {
      if (pos + candidate.token.length > text.length) continue;
      if (!text.startsWith(candidate.token, pos)) continue;
      const leftChar = pos > 0 ? text[pos - 1] : undefined;
      const rightChar =
        pos + candidate.token.length < text.length
          ? text[pos + candidate.token.length]
          : undefined;
      const leftOk = candidate.isExact
        ? isExactPathLeftBoundaryChar(leftChar)
        : isTokenBoundaryChar(leftChar);
      if (leftOk && isTokenBoundaryChar(rightChar)) {
        matchedFile = { token: candidate.token, file: candidate.file };
        break;
      }
    }
    if (matchedFile) {
      const afterFilePos = pos + matchedFile.token.length;
      const colonLineMatch = /^:L?(\d{1,6})(?:\s*[-–~—]\s*L?(\d{1,6}))?(?![A-Za-z0-9_$])/.exec(
        text.slice(afterFilePos)
      );
      pushPlainUpTo(pos);
      if (colonLineMatch) {
        const startLine = Number(colonLineMatch[1]);
        const endLine = colonLineMatch[2]
          ? Math.max(startLine, Number(colonLineMatch[2]))
          : startLine;
        const fullText = matchedFile.token + colonLineMatch[0];
        const rangeStr = endLine > startLine ? `L${startLine}–${endLine}` : `L${startLine}`;
        segments.push({
          text: fullText,
          file: matchedFile.file,
          kind: "file",
          gloss: `点击跳转到 ${matchedFile.file}:${rangeStr}`,
          hoverTarget:
            startLine >= 1 && startLine <= 200_000
              ? {
                  file: matchedFile.file,
                  line: startLine,
                  endLine,
                  term: "",
                  kind: "line"
                }
              : undefined
        });
        pos = afterFilePos + colonLineMatch[0].length;
      } else {
        segments.push({
          text: matchedFile.token,
          file: matchedFile.file,
          kind: "file"
        });
        pos = afterFilePos;
      }
      lastFileMention = { file: matchedFile.file, endPos: pos };
      plainStart = pos;
      continue;
    }

    // 1.5 Standalone line / line-range references (`L151–179`, `L298`, `第 151–179 行`)
    const ch = text[pos];
    const prev = pos > 0 ? text[pos - 1] : undefined;
    if ((ch === "L" && !isIdentChar(prev)) || ch === "第") {
      const slice = text.slice(pos);
      const lineMatch =
        ch === "L"
          ? /^L(\d{1,6})(?:\s*[-–~—]\s*L?(\d{1,6}))?(?![A-Za-z0-9_$])/.exec(slice)
          : /^第\s*(\d{1,6})(?:\s*[-–~—至到]\s*(\d{1,6}))?\s*行/.exec(slice);
      if (lineMatch) {
        const startLine = Number(lineMatch[1]);
        const endLine = lineMatch[2]
          ? Math.max(startLine, Number(lineMatch[2]))
          : startLine;
        const between =
          lastFileMention && pos >= lastFileMention.endPos && pos - lastFileMention.endPos <= 6
            ? text.slice(lastFileMention.endPos, pos)
            : undefined;
        const resolvedFile =
          between !== undefined && /^[\s(（:：,，]*$/.test(between)
            ? lastFileMention!.file
            : targetFile;
        if (resolvedFile && startLine >= 1 && startLine <= 200_000) {
          const rangeStr = endLine > startLine ? `L${startLine}–${endLine}` : `L${startLine}`;
          const excerpt = resolvedFile === targetFile ? lineSnippetAt(startLine) : undefined;
          pushPlainUpTo(pos);
          segments.push({
            text: lineMatch[0],
            kind: "line",
            gloss: excerpt
              ? `点击跳转到 ${basename(resolvedFile)}:${rangeStr} · ${excerpt}`
              : `点击跳转到 ${resolvedFile}:${rangeStr}`,
            hoverTarget: {
              file: resolvedFile,
              line: startLine,
              endLine,
              term: "",
              kind: "line"
            }
          });
          pos += lineMatch[0].length;
          plainStart = pos;
          continue;
        }
      }
    }

    // 2/3/4. Identifiers & dotted Symbol.member
    if (isRichIdentStart(ch) && !isIdentChar(prev)) {
      let end = pos + 1;
      while (end < text.length && isIdentChar(text[end])) end++;
      const word = text.slice(pos, end);

      // 2. Dotted Symbol.member
      if (
        text[end] === "." &&
        isRichIdentStart(text[end + 1]) &&
        symbolsByName.has(word)
      ) {
        let memberEnd = end + 2;
        while (memberEnd < text.length && isIdentChar(text[memberEnd])) memberEnd++;
        const member = text.slice(end + 1, memberEnd);
        const sym = resolveLocalSymbol(word, pos, end)!;
        activeSymbolCtx = sym;
        if (sym.kind === "class" || sym.kind === "interface") {
          enclosingContainerCtx = sym;
          enclosingExplicit = true;
        }
        const memberSymbol = symbolsByName
          .get(member)
          ?.find(
            (candidate) =>
              candidate.startLine >= sym.startLine && candidate.endLine <= sym.endLine
          );
        const memberLine = memberSymbol
          ? memberSymbol.startLine
          : targetFile
            ? (findLineInRange(fileLines, member, sym.startLine, sym.endLine, true) ??
                sym.startLine)
            : undefined;
        pushPlainUpTo(pos);
        segments.push({
          text: `${word}.${member}`,
          kind: "field",
          gloss: memberSymbol
            ? buildLocalSymbolGloss(memberSymbol)
            : memberLine !== undefined
              ? buildFieldGloss(member, memberLine)
              : undefined,
          hoverTarget:
            targetFile && memberLine !== undefined
              ? {
                  file: targetFile,
                  line: memberLine,
                  endLine: memberSymbol?.endLine ?? memberLine,
                  term: member,
                  kind: memberSymbol ? "symbol" : "field"
                }
              : undefined
        });
        pos = memberEnd;
        plainStart = pos;
        continue;
      }

      // 3. Known symbol from graph
      if (word.length >= 2 && symbolsByName.has(word)) {
        const sym = resolveLocalSymbol(word, pos, end)!;
        activeSymbolCtx = sym;
        if (sym.kind === "class" || sym.kind === "interface") {
          enclosingContainerCtx = sym;
          enclosingExplicit = true;
        }
        pushPlainUpTo(pos);
        segments.push({
          text: word,
          kind: "symbol",
          gloss: buildLocalSymbolGloss(sym),
          hoverTarget: targetFile
            ? {
                file: targetFile,
                line: sym.startLine,
                endLine: sym.endLine,
                term: sym.name,
                kind: "symbol"
              }
            : undefined
        });
        pos = end;
        plainStart = pos;
        continue;
      }

      // 4. Standalone field/property/identifier in target file (or cross-file CodeGraph symbol)
      if (
        targetFile &&
        fileLines.length > 0 &&
        (word.length >= 2 || declaredFieldNames.has(word)) &&
        !/^L\d+$/.test(word) &&
        !TERM_STOPWORDS.has(word.toLowerCase())
      ) {
        let foundLine = activeSymbolCtx
          ? findLineInRange(
              fileLines,
              word,
              activeSymbolCtx.startLine,
              activeSymbolCtx.endLine,
              true
            )
          : undefined;

        if (
          foundLine === undefined &&
          word.length >= 4 &&
          (/[a-z][A-Z]/.test(word) ||
            /^[A-Z][A-Za-z0-9]+$/.test(word) ||
            word.includes("_") ||
            declaredFieldNames.has(word))
        ) {
          foundLine = findIdentifierLine(
            word,
            activeSymbolCtx
              ? { startLine: activeSymbolCtx.startLine, endLine: activeSymbolCtx.endLine }
              : undefined
          );
        }

        if (foundLine !== undefined) {
          pushPlainUpTo(pos);
          segments.push({
            text: word,
            kind: "field",
            gloss: buildFieldGloss(word, foundLine),
            hoverTarget: {
              file: targetFile,
              line: foundLine,
              endLine: foundLine,
              term: word,
              kind: "field"
            }
          });
          pos = end;
          plainStart = pos;
          continue;
        }
      }

      // 5. Cross-file CodeGraph symbol mentioned in narration even when current file excerpt isn't loaded yet
      if (word.length >= 3 && crossFileSymbolMap.has(word)) {
        const cross = crossFileSymbolMap.get(word)!;
        const sig = cross.signature ? ` · ${cross.signature.slice(0, 68)}` : "";
        pushPlainUpTo(pos);
        segments.push({
          text: word,
          kind: "symbol",
          gloss: `${formatSymbolKindCn(cross.kind)} ${word} · 定义于 ${cross.file}:L${cross.startLine}${sig} · 点击打开定义位置并高亮`,
          hoverTarget: {
            file: cross.file,
            line: cross.startLine,
            endLine: cross.endLine,
            term: word,
            kind: "symbol"
          }
        });
        pos = end;
        plainStart = pos;
        continue;
      }

      pos = end;
      continue;
    }

    pos += 1;
  }

  pushPlainUpTo(text.length);
  return segments.length ? segments : [{ text }];
}

export type CodeFindKeyAction =
  | { type: "step-find"; delta: 1 | -1 }
  | { type: "toggle-case" }
  | { type: "toggle-whole-word" }
  | { type: "close-find" }
  | { type: "step-selection"; delta: 1 | -1 };

export interface CodeFindKeyInput {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  findOpen: boolean;
  canFind: boolean;
  inFindBar: boolean;
  inFindInput: boolean;
  inCodePane: boolean;
  inViewer: boolean;
  inEditableOther: boolean;
  hasSelectionOccurrences: boolean;
  pickerOrSymbolOpen: boolean;
}

/** Resolve keyboard shortcuts for CodeViewer's in-file find bar and selection occurrence navigator. */
export function resolveCodeFindKeyAction(input: CodeFindKeyInput): CodeFindKeyAction | null {
  if (input.isComposing || input.keyCode === 229) return null;

  const lowerKey = input.key.toLowerCase();
  const noMods = !input.ctrlKey && !input.metaKey && !input.altKey && !input.shiftKey;
  const noCtrlMetaAlt = !input.ctrlKey && !input.metaKey && !input.altKey;
  const altOnly = input.altKey && !input.ctrlKey && !input.metaKey && !input.shiftKey;
  const ctrlOrMeta = (input.ctrlKey || input.metaKey) && !input.altKey;

  if (input.findOpen && input.canFind) {
    if (input.key === "Escape") {
      if (input.inFindBar) return { type: "close-find" };
      if (!input.pickerOrSymbolOpen && input.inViewer) return { type: "close-find" };
      return null;
    }

    if (input.inFindBar) {
      if (noMods && input.key === "ArrowDown") return { type: "step-find", delta: 1 };
      if (noMods && input.key === "ArrowUp") return { type: "step-find", delta: -1 };
      if (input.inFindInput && noCtrlMetaAlt && input.key === "Enter") {
        return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
      }
      if (altOnly && (input.code === "KeyC" || lowerKey === "c")) return { type: "toggle-case" };
      if (altOnly && (input.code === "KeyW" || lowerKey === "w")) return { type: "toggle-whole-word" };
    }

    if (noCtrlMetaAlt && input.key === "F3") {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (ctrlOrMeta && (input.code === "KeyG" || lowerKey === "g")) {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (
      altOnly &&
      (input.key === "ArrowDown" || input.key === "ArrowUp") &&
      (input.inFindBar || input.inViewer || !input.inEditableOther)
    ) {
      return { type: "step-find", delta: input.key === "ArrowDown" ? 1 : -1 };
    }
    if (input.inCodePane && noCtrlMetaAlt && input.key === "Enter") {
      return { type: "step-find", delta: input.shiftKey ? -1 : 1 };
    }
    if (input.inViewer && !input.inEditableOther && altOnly) {
      if (input.code === "KeyC" || lowerKey === "c") return { type: "toggle-case" };
      if (input.code === "KeyW" || lowerKey === "w") return { type: "toggle-whole-word" };
    }
    return null;
  }

  if (!input.findOpen && input.hasSelectionOccurrences && !input.inEditableOther && !input.pickerOrSymbolOpen) {
    if (noCtrlMetaAlt && input.key === "F3") {
      return { type: "step-selection", delta: input.shiftKey ? -1 : 1 };
    }
    if (altOnly && (input.key === "ArrowDown" || input.key === "ArrowUp")) {
      return { type: "step-selection", delta: input.key === "ArrowDown" ? 1 : -1 };
    }
  }

  return null;
}
