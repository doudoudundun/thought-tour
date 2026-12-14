import { basename, dirname } from "node:path";
import {
  hasSecretPathSegment,
  parseUnifiedDiff,
  type CodeGraph,
  type CodeModule,
  type CodeNode,
  type LanguageKind,
  type ReviewAnnotationKind,
  type StepFileEditDiff,
  type WorkspaceGitDiffResponse
} from "@thought-tour/shared";
import { buildGitWalkthroughPlan, type GitWalkthroughPlan } from "./git-walkthrough.js";

export interface ExternalPatchAnnotationInput {
  file: string;
  startLine: number;
  endLine: number;
  comment: string;
  kind?: ReviewAnnotationKind;
  author?: string;
}

export interface ExternalPatchRequest {
  title?: string;
  unifiedDiff: string;
  repoRoot?: string;
  repoName?: string;
  refLabel?: string;
  branch?: string;
  context?: string;
  maxSteps?: number;
  annotations?: ExternalPatchAnnotationInput[];
}

function normalizeRelativePatchPath(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^[ab]\//, "")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned === "/dev/null" || cleaned === "dev/null") return undefined;
  const parts = cleaned.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) return undefined;
  const normalized = parts.join("/");
  if (hasSecretPathSegment(normalized)) return undefined;
  return normalized;
}

function guessLanguageFromPath(relPath: string): LanguageKind {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "ts":
    case "tsx":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return "javascript";
    case "kt":
    case "kts":
      return "kotlin";
    case "java":
      return "java";
    case "py":
      return "python";
    case "rs":
      return "rust";
    case "go":
      return "go";
    case "c":
    case "h":
      return "c";
    case "cc":
    case "cpp":
    case "cxx":
    case "hpp":
      return "cpp";
    case "cs":
      return "csharp";
    case "swift":
      return "swift";
    case "dart":
      return "dart";
    case "php":
      return "php";
    case "rb":
      return "ruby";
    case "html":
    case "htm":
    case "xml":
      return "html";
    case "yaml":
    case "yml":
      return "yaml";
    case "json":
      return "json";
    case "css":
    case "scss":
      return "css";
    case "md":
      return "markdown";
    default:
      return "other";
  }
}

function inferModuleId(relPath: string): string {
  const dir = dirname(relPath).replace(/\\/g, "/");
  if (!dir || dir === ".") return "root";
  const parts = dir.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * Parses and sanitizes an externally supplied unified diff (from any code-review
 * workbench, CI tool, or local script) into a standard WorkspaceGitDiffResponse.
 */
export function parseExternalPatchDiff(
  rawDiff: string,
  redact: (text: string) => string,
  options: { branch?: string; refLabel?: string; maxUnifiedChars?: number } = {}
): WorkspaceGitDiffResponse {
  const redactedRaw = redact(rawDiff);
  const parsed = parseUnifiedDiff(redactedRaw, {
    normalizePath: normalizeRelativePatchPath,
    maxUnifiedChars: options.maxUnifiedChars ?? 320_000
  });

  if (!parsed || !parsed.files.length) {
    return {
      repoRoot: "",
      available: false,
      scope: "ref",
      diff: null,
      ...(options.refLabel ? { ref: options.refLabel } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
      reason: "传入的 Unified Diff 中没有可解析的非敏感代码改动"
    };
  }

  const safeFiles: StepFileEditDiff[] = parsed.files
    .filter((f) => !hasSecretPathSegment(f.filePath))
    .map((f) => ({
      ...f,
      hunks: f.hunks.map((h) => ({
        ...h,
        ...(h.header ? { header: redact(h.header) } : {}),
        lines: h.lines.map((l) => ({ ...l, text: redact(l.text) }))
      }))
    }));

  if (!safeFiles.length) {
    return {
      repoRoot: "",
      available: false,
      scope: "ref",
      diff: null,
      ...(options.refLabel ? { ref: options.refLabel } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
      reason: "所有改动文件均命中敏感路径拦截规则，已跳过导入"
    };
  }

  const totalAdditions = safeFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = safeFiles.reduce((acc, f) => acc + f.deletions, 0);

  return {
    repoRoot: "",
    available: true,
    scope: "ref",
    ...(options.refLabel ? { ref: options.refLabel } : {}),
    ...(options.branch ? { branch: options.branch } : {}),
    diff: {
      files: safeFiles,
      totalAdditions,
      totalDeletions,
      unifiedDiff: parsed.unifiedDiff ? redact(parsed.unifiedDiff) : undefined
    }
  };
}

/**
 * Builds a lightweight synthetic CodeGraph directly from patch files when no
 * local repository checkout is available, so the Exploration Graph and Guide
 * remain fully functional without requiring a local clone.
 */
export function buildSyntheticPatchGraph(
  files: readonly StepFileEditDiff[],
  options: { repoRoot?: string; repoName?: string } = {}
): CodeGraph {
  const repoRoot = options.repoRoot?.trim() || "";
  const repoName =
    options.repoName?.trim() ||
    (repoRoot ? basename(repoRoot) : "") ||
    "外部变更导览";

  const modulePalette = ["#2dd4bf", "#38bdf8", "#a78bfa", "#f59e0b", "#fb7185", "#34d399"];
  const moduleCounts = new Map<string, number>();
  const nodes: CodeNode[] = files.map((file, idx) => {
    const moduleId = inferModuleId(file.filePath);
    moduleCounts.set(moduleId, (moduleCounts.get(moduleId) ?? 0) + 1);
    const maxLine = file.hunks.reduce(
      (max, h) => Math.max(max, h.newStart + Math.max(1, h.newLines)),
      1
    );
    return {
      id: file.filePath,
      label: basename(file.filePath),
      moduleId,
      language: guessLanguageFromPath(file.filePath),
      lineCount: Math.max(maxLine, file.additions + 1),
      inDegree: 0,
      outDegree: 0,
      pageRank: Number((1 / Math.max(1, files.length)).toFixed(4)),
      isEntryPoint: idx === 0,
      symbols: [],
      x: (idx % 4) * 240,
      y: Math.floor(idx / 4) * 140
    };
  });

  const modules: CodeModule[] = Array.from(moduleCounts.entries()).map(([id, fileCount], idx) => ({
    id,
    name: id,
    color: modulePalette[idx % modulePalette.length],
    fileCount,
    x: (idx % 3) * 320,
    y: Math.floor(idx / 3) * 220,
    width: 280,
    height: 180
  }));

  return {
    repoRoot,
    repoName,
    scannedAt: new Date().toISOString(),
    totalFiles: nodes.length,
    truncated: false,
    entryPoints: nodes.slice(0, 1).map((n) => n.id),
    nodes,
    edges: [],
    modules
  };
}

/**
 * Constructs a complete ThoughtTour walkthrough plan from an externally pushed
 * unified diff plus optional sanitized context (commit summary, issue notes, etc.).
 */
export function buildExternalPatchWalkthrough(
  graph: CodeGraph,
  diffResp: WorkspaceGitDiffResponse,
  options: { title?: string; context?: string; maxSteps?: number } = {},
  redact: (text: string) => string = (v) => v
): GitWalkthroughPlan {
  const safeTitle = options.title?.trim() ? redact(options.title.trim()) : undefined;
  const plan = buildGitWalkthroughPlan(graph, diffResp, {
    title: safeTitle,
    maxSteps: options.maxSteps
  });

  const cleanContext = options.context?.trim()
    ? redact(options.context.trim()).slice(0, 6_000)
    : "";

  if (!cleanContext) {
    return plan;
  }

  return {
    ...plan,
    task: `${plan.task}\n\n【外部变更背景】\n${cleanContext}`
  };
}
