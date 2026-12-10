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
import {
  basename,
  dedupeStrings,
  hasIdentifierMatch,
  isExactPathLeftBoundaryChar,
  isIdentChar,
  isTokenBoundaryChar
} from "./textHelpers.js";

export * from "./codeHighlight.js";
export * from "./richHighlights.js";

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
