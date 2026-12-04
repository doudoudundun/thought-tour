import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  CodeGraph, DiscoveredFileSignal, FocusRange, SearchHit, StepActionKind, StepPhase, TourStep, WorkspaceFilesResponse
} from "@thought-tour/shared";
import { computeBlastRadius, detectLanguage, hasBinaryFileExtension, isIgnoredDirectory, scanCodeGraph } from "@thought-tour/code-graph";

const MAX_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACE_FILES = 2000;
const runGit = promisify(execFile);
export const MAX_DISCOVERED_CANDIDATES = 6;
const SECRET_COMPONENT = /^(?:\.git|\.dsh|\.thought-tour|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.credentials(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;

export class RepositoryPathError extends Error {}

export function relativeRepositoryPath(root: string, path: string): string {
  const rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)
    || rel.split(sep).some((component) => SECRET_COMPONENT.test(component))) {
    throw new RepositoryPathError("Path is outside the allowed repository files");
  }
  return rel.split(sep).join("/");
}

function resolveRelative(root: string, path: string): string {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || /^[a-z]:/i.test(path)) {
    throw new RepositoryPathError("A repository-relative file path is required");
  }
  return resolve(root, path);
}

export async function readRepositoryText(root: string, path: string): Promise<{ absPath: string; relPath: string; content: string }> {
  const realRoot = await realpath(root);
  return readTextInRepository(realRoot, path);
}

async function withRepositoryFile<T>(realRoot: string, path: string, read: (entry: {
  file: Awaited<ReturnType<typeof open>>; absPath: string; relPath: string; size: number
}) => Promise<T>): Promise<T> {
  const requested = resolveRelative(realRoot, path);
  const relPath = relativeRepositoryPath(realRoot, requested);
  const absPath = await realpath(requested);
  relativeRepositoryPath(realRoot, absPath);
  const file = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("File is not a supported text file");
    // Verify the opened inode still corresponds to an allowed path.
    const verifiedPath = await realpath(absPath);
    relativeRepositoryPath(realRoot, verifiedPath);
    const verified = await stat(verifiedPath);
    if (verified.ino !== info.ino || verified.dev !== info.dev) throw new RepositoryPathError("File path changed");
    return await read({ file, absPath: verifiedPath, relPath, size: info.size });
  } finally {
    await file.close();
  }
}

async function readTextInRepository(realRoot: string, path: string): Promise<{ absPath: string; relPath: string; content: string }> {
  return withRepositoryFile(realRoot, path, async ({ file, absPath, relPath }) => {
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_FILE_BYTES || bytes.subarray(0, offset).includes(0)) throw new Error("File is not a supported text file");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
    return { absPath, relPath, content };
  });
}

async function probeTextFileInRepository(realRoot: string, path: string): Promise<{ absPath: string; size: number }> {
  return withRepositoryFile(realRoot, path, async ({ file, absPath, size }) => {
    const headBuffer = Buffer.allocUnsafe(Math.min(size, 4096));
    let offset = 0;
    while (offset < headBuffer.length) {
      const { bytesRead } = await file.read(headBuffer, offset, headBuffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (headBuffer.subarray(0, offset).includes(0)) throw new Error("File is not a supported text file");
    return { absPath, size };
  });
}

export async function listWorkspaceFiles(graph: CodeGraph): Promise<WorkspaceFilesResponse> {
  const repoRoot = graph.repoRoot;
  if (await realpath(repoRoot) !== repoRoot || repoRoot.split(sep).some((component) => SECRET_COMPONENT.test(component))) {
    throw new RepositoryPathError("Workspace path is no longer allowed");
  }
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const files: WorkspaceFilesResponse["files"] = [];

  async function walk(dir: string): Promise<boolean> {
    let entries;
    try {
      if (await realpath(dir) !== dir) throw new RepositoryPathError("Directory path changed");
      entries = await readdir(dir, { withFileTypes: true });
      if (await realpath(dir) !== dir) throw new RepositoryPathError("Directory path changed");
    } catch (error) {
      if (dir === repoRoot) throw error;
      return false;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const name = entry.name;
      if (SECRET_COMPONENT.test(name) || name === ".DS_Store") continue;
      const absPath = resolve(dir, name);
      if (entry.isDirectory()) {
        if (!name.startsWith(".") && !isIgnoredDirectory(name) && await walk(absPath)) return true;
        continue;
      }
      if (!entry.isFile() || hasBinaryFileExtension(name)) continue;

      const relPath = relativeRepositoryPath(repoRoot, absPath);
      const file = await probeTextFileInRepository(repoRoot, relPath).catch(() => null);
      if (!file || file.absPath !== absPath) continue;
      if (files.length === MAX_WORKSPACE_FILES) return true;
      const node = nodes.get(relPath);
      files.push({
        relPath, name, dir: relPath.slice(0, Math.max(0, relPath.lastIndexOf("/"))), size: file.size,
        language: detectLanguage(relPath), inGraph: node !== undefined,
        lineCount: node?.lineCount,
        isEntryPoint: node?.isEntryPoint ?? false
      });
    }
    return false;
  }

  const truncated = await walk(repoRoot);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { repoRoot, files, truncated };
}

async function validateProposedPath(root: string, path: string): Promise<string> {
  const requested = resolveRelative(root, path);
  const relPath = relativeRepositoryPath(root, requested);
  let ancestor = requested;
  while (ancestor !== root) {
    try {
      relativeRepositoryPath(root, await realpath(ancestor));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      ancestor = dirname(ancestor);
    }
  }
  return relPath;
}

export interface TaskBase {
  task: string;
  repoRoot: string;
  graph?: CodeGraph | null;
  onStep: (step: TourStep) => void | Promise<void>;
  signal?: AbortSignal;
  priorMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  priorExploredSummary?: string;
  stepOffset?: number;
}

export interface ToolObservation {
  phase: StepPhase;
  actionKind: StepActionKind;
  summary: string;
  output: string;
  files: string[];
  focusRange?: FocusRange;
  searchHits?: SearchHit[];
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.max(min, Math.min(value, max)) : fallback;
}

function field(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? args[key].trim() : "";
}

function repositoryPrefix(root: string, path: string): string {
  const requested = path ? resolveRelative(root, path) : root;
  return requested === root ? "" : relativeRepositoryPath(root, requested);
}

async function gitDiff(root: string, path: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolObservation> {
  const ref = args.ref;
  if (ref !== undefined && (typeof ref !== "string" || !/^[a-zA-Z0-9._/~^:-]{1,120}$/.test(ref)
    || ref.startsWith("-"))) throw new Error("Invalid git revision or revision range");
  if (ref?.includes(":")) {
    const [revision, objectPath, ...extra] = ref.split(":");
    try {
      if (!revision || !objectPath || extra.length || repositoryPrefix(root, objectPath) !== objectPath) throw new Error();
    } catch {
      throw new Error("Invalid git revision or revision range");
    }
  }
  const prefix = repositoryPrefix(root, path);
  const options = {
    shell: false, cwd: root, timeout: 5_000, maxBuffer: 256 * 1024, signal,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" }
  };
  const result: ToolObservation = { phase: "search", actionKind: "bash", summary: "Inspect Git changes", output: "No git diff available", files: [] };
  try {
    // A worktree diff may otherwise run clean/process filters selected by .gitattributes.
    const { stdout: filterKeys } = await runGit("git", ["config", "--null", "--name-only", "--get-regexp",
      "^filter\\..+\\.(clean|process|required)$"], options).catch((error) => {
      if (error.code === 1) return { stdout: "" };
      throw error;
    });
    const disableFilters = [...new Set(filterKeys.split("\0").filter(Boolean))].flatMap((key) =>
      ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
    const readDiff = (cached: boolean) => runGit("git", [
      "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false", ...disableFilters,
      "--literal-pathspecs", "diff", "--raw", "-z", "--patch", "--no-color", "--no-ext-diff", "--no-textconv",
      "--no-renames", "--relative", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3",
      ...(cached ? ["--cached"] : []), ...(ref ? [ref] : []), "--", ...(prefix ? [prefix] : [])
    ], options);
    let { stdout } = await readDiff(false);
    if (!stdout && !ref) ({ stdout } = await readDiff(true));
    const separator = stdout.indexOf("\0\0");
    if (separator < 0) return result;
    const records = stdout.slice(0, separator).split("\0");
    const safePaths = new Map<string, string>();
    for (let i = 1; i < records.length; i += 2) {
      const file = records[i];
      if (/[\x00-\x1f\x7f]/.test(file)) continue;
      try {
        if (relativeRepositoryPath(root, resolveRelative(root, file)) !== file) continue;
      } catch { continue; }
      // Git quotes both names if the pathname contains a quote or backslash.
      const prefixPath = (side: string) => /["\\]/.test(file) ? JSON.stringify(side + file) : side + file;
      safePaths.set(`diff --git ${prefixPath("a/")} ${prefixPath("b/")}`, file);
    }
    const patches = stdout.slice(separator + 2).split(/\n(?=diff --git )/);
    const filtered = patches.filter((patch) => safePaths.has(patch.split("\n", 1)[0]));
    result.files = [...new Set(safePaths.values())].slice(0, MAX_DISCOVERED_CANDIDATES);
    result.output = filtered.join("\n").slice(0, 8_000) || "No git diff available";
  } catch {
    signal?.throwIfAborted();
  }
  return result;
}

export async function taskGraph(input: TaskBase): Promise<CodeGraph> {
  input.signal?.throwIfAborted();
  const root = await realpath(input.repoRoot);
  return input.graph && await realpath(input.graph.repoRoot).catch(() => "") === root
    ? { ...input.graph, repoRoot: root } : scanCodeGraph(root);
}

export async function searchRepository(
  root: string, paths: string[], keywords: string[], limit: number, signal?: AbortSignal, wordAware = false
): Promise<SearchHit[]> {
  const needles = keywords.map((term) => term.toLowerCase()).filter(Boolean);
  const hits: SearchHit[] = [];
  if (!needles.length) return hits;
  for (const path of paths) {
    signal?.throwIfAborted();
    let content;
    try { ({ content } = await readRepositoryText(root, path)); } catch { continue; }
    const lines = content.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const lower = line.toLowerCase();
      if (needles.some((term) => wordAware && /^[a-z0-9_]+$/.test(term)
        ? lower.match(/[a-z0-9_]+/g)?.some((word) => word === term) || (term.length >= 4 && lower.includes(term))
        : lower.includes(term))) {
        hits.push({ file: path, line: index + 1, preview: line.trim().slice(0, 240) });
      }
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

export async function observeTool(
  name: string, args: Record<string, unknown>, graph: CodeGraph, signal?: AbortSignal
): Promise<ToolObservation> {
  signal?.throwIfAborted();
  const root = graph.repoRoot;
  const paths = graph.nodes.map((node) => node.id).filter((path) => {
    try { return relativeRepositoryPath(root, resolve(root, path)) === path; } catch { return false; }
  });
  const path = field(args, "path");
  switch (name) {
    case "list_files": {
      const prefix = repositoryPrefix(root, path);
      const matching = paths.filter((file) => !prefix || file === prefix || file.startsWith(prefix + "/"));
      return {
        phase: "search", actionKind: "glob", summary: "List workspace files",
        output: matching.join("\n") || "No files in the scanned graph",
        files: prefix ? matching.slice(0, MAX_DISCOVERED_CANDIDATES) : []
      };
    }
    case "search_code": {
      const query = field(args, "query").slice(0, 200);
      if (!query) throw new Error("A search query is required");
      const prefix = repositoryPrefix(root, path);
      const candidates = prefix ? paths.filter((file) => file === prefix || file.startsWith(prefix + "/")) : paths;
      const searchHits = await searchRepository(root, candidates, [query], integer(args.limit, 30, 1, 50), signal);
      return {
        phase: "search", actionKind: "grep", summary: "Search for " + query,
        output: searchHits.map((hit) => hit.file + ":" + hit.line + ": " + hit.preview).join("\n") || "No matches",
        files: [], searchHits
      };
    }
    case "find_symbol": {
      const query = field(args, "name").slice(0, 200);
      if (!query) throw new Error("A symbol name is required");
      const needle = query.toLowerCase();
      const prefix = repositoryPrefix(root, path);
      const allowed = new Set(paths);
      const matches = graph.nodes.flatMap((node) => {
        if (!allowed.has(node.id) || (prefix && node.id !== prefix && !node.id.startsWith(prefix + "/"))) return [];
        return node.symbols.flatMap((symbol) => {
          const name = symbol.name.toLowerCase();
          if (!name.includes(needle)) return [];
          const preview = `${symbol.startLine}-${symbol.endLine} [${symbol.kind}] ${symbol.name}`;
          return [{ rank: name === needle ? 0 : name.startsWith(needle) ? 1 : 2,
            hit: { file: node.id, line: symbol.startLine, preview } }];
        });
      });
      const searchHits = matches.sort((a, b) => a.rank - b.rank || a.hit.file.localeCompare(b.hit.file) || a.hit.line - b.hit.line)
        .slice(0, integer(args.limit, 30, 1, 50)).map(({ hit }) => hit);
      return { phase: "search", actionKind: "grep", summary: "Find symbol " + query,
        output: searchHits.map((hit) => `${hit.file}:${hit.preview}`).join("\n") || "No matches", files: [], searchHits };
    }
    case "git_diff":
      return gitDiff(root, path, args, signal);
    case "read_file": {
      const file = await readRepositoryText(root, path);
      const lines = file.content ? file.content.split(/\r?\n/) : [];
      const requested = integer(args.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
      const selected = lines.slice(requested - 1, requested - 1 + integer(args.limit, 50, 1, 120));
      const output = selected.map((line, i) => (requested + i) + ": " + line.slice(0, 500)).join("\n");
      const end = requested + selected.length - 1;
      const symbolName = graph.nodes.find((node) => node.id === file.relPath)?.symbols.find((symbol) =>
        symbol.startLine <= end && symbol.endLine >= requested)?.name;
      return {
        phase: "read", actionKind: "read", summary: "Read " + file.relPath, output: output || "No lines in this range",
        files: [file.relPath],
        focusRange: selected.length ? { startLine: requested, endLine: end, symbolName } : undefined
      };
    }
    case "inspect_dependencies": {
      if (!paths.includes(path)) throw new Error("File is not present in the code graph");
      const blast = computeBlastRadius(graph, path);
      return {
        phase: "read", actionKind: "deps", summary: "Inspect dependencies of " + path,
        output: [
          "Dependencies: " + (blast.upstream.join(", ") || "none in graph"),
          "Direct importers: " + (blast.directDownstream.join(", ") || "none in graph"),
          "Affected importers: " + (blast.downstream.join(", ") || "none in graph")
        ].join("\n"), files: [path]
      };
    }
    case "propose_edit": {
      const files = Array.isArray(args.files) ? await Promise.all(args.files.slice(0, 20).map((file) => {
        if (typeof file !== "string") throw new RepositoryPathError("A repository-relative file path is required");
        return validateProposedPath(root, file);
      })) : [];
      const plan = field(args, "plan");
      if (!plan) throw new Error("A plan is required");
      return { phase: "plan", actionKind: "summary", summary: "Propose an implementation plan", output: plan.slice(0, 4000), files };
    }
    default:
      throw new Error("Unknown read-only tool");
  }
}

function searchCandidates(hits: SearchHit[]): DiscoveredFileSignal[] {
  const matches = new Map<string, { count: number; line?: number }>();
  for (const hit of hits) {
    const match = matches.get(hit.file);
    if (match) {
      match.count++;
      match.line ??= hit.line;
    } else {
      matches.set(hit.file, { count: 1, line: hit.line });
    }
  }
  return [...matches].sort((a, b) => b[1].count - a[1].count).slice(0, MAX_DISCOVERED_CANDIDATES)
    .map(([file, match]) => ({ file, role: "candidate", line: match.line, reason: `命中 ${match.count} 处` }));
}

function dependencySignals(graph: CodeGraph | null | undefined, file: string): DiscoveredFileSignal[] {
  const signals: DiscoveredFileSignal[] = [{ file, role: "focus", reason: "依赖分析" }];
  if (!graph) return signals;

  const { upstream, directDownstream } = computeBlastRadius(graph, file, 1);
  const seen = new Set([file]);
  for (let i = 0; i < Math.max(upstream.length, directDownstream.length); i++) {
    // Interleave imports and importers so both directions can appear in the graph.
    for (const [dependency, reason] of [[upstream[i], "直接依赖"], [directDownstream[i], "直接引用"]]) {
      if (!dependency || seen.has(dependency)) continue;
      try {
        if (relativeRepositoryPath(graph.repoRoot, resolve(graph.repoRoot, dependency)) !== dependency) continue;
      } catch { continue; }
      signals.push({ file: dependency, role: "dependency", reason });
      seen.add(dependency);
      if (signals.length === MAX_DISCOVERED_CANDIDATES + 1) return signals;
    }
  }
  return signals;
}

export function describeExploration(
  graph: CodeGraph | null | undefined, actionKind: StepActionKind, files: string[],
  { toolName, focusRange, searchHits, readLine = 1 }: {
    toolName?: string; focusRange?: FocusRange; searchHits?: SearchHit[]; readLine?: number
  } = {}
): { discoveredFiles: DiscoveredFileSignal[]; transitionLabel?: string } {
  const [file] = files;
  if (toolName === "git_diff") {
    return {
      discoveredFiles: files.slice(0, MAX_DISCOVERED_CANDIDATES).map((path) => ({ file: path, role: "candidate", reason: "Git 改动" })),
      transitionLabel: "审查改动"
    };
  }
  if (toolName === "propose_edit" || actionKind === "edit" || actionKind === "write") {
    return {
      discoveredFiles: [...new Set(files)].map((path) => ({
        file: path, role: "edited", line: path === file ? focusRange?.startLine : undefined
      })),
      transitionLabel: toolName === "propose_edit" ? "拟定改动" : "修改代码"
    };
  }
  switch (actionKind) {
    case "glob":
      return {
        discoveredFiles: [...new Set(files)].slice(0, MAX_DISCOVERED_CANDIDATES).map((path) => ({ file: path, role: "candidate" })),
        transitionLabel: "定位入口"
      };
    case "grep":
      return { discoveredFiles: searchCandidates(searchHits ?? []), transitionLabel: toolName === "find_symbol" ? "定位符号" : "搜索线索" };
    case "read": {
      const symbolName = focusRange?.symbolName;
      return {
        discoveredFiles: file ? [{ file, role: "focus", line: focusRange?.startLine ?? readLine, reason: symbolName || "精读实现" }] : [],
        transitionLabel: symbolName ? "精读 " + symbolName : "精读实现"
      };
    }
    case "deps":
      return { discoveredFiles: file ? dependencySignals(graph, file) : [], transitionLabel: "追踪依赖" };
    default:
      return { discoveredFiles: [] };
  }
}

export function makeStep(
  graph: CodeGraph, index: number, observation: ToolObservation,
  context: { name?: string; args?: Record<string, unknown>; reasoning?: string; assistant?: string } = {}
): TourStep {
  const { phase, actionKind, summary, output, files, focusRange, searchHits } = observation;
  const exploration = describeExploration(graph, actionKind, files, {
    toolName: context.name, focusRange, searchHits, readLine: integer(context.args?.startLine, 1, 1, Number.MAX_SAFE_INTEGER)
  });
  const targetFiles = exploration.discoveredFiles.map((signal) => signal.file);
  const primaryFile = targetFiles[0];
  const searchLine = actionKind === "grep" ? exploration.discoveredFiles[0]?.line : undefined;
  return {
    id: "step:" + index, index, timestamp: new Date().toISOString(), phase, actionKind,
    toolName: context.name, toolArgs: context.args, toolSummary: summary,
    toolOutputPreview: actionKind === "glob" ? output : output.slice(0, 4000),
    rawReasoning: context.reasoning?.slice(0, 16_000) ?? "",
    assistantText: context.assistant?.slice(0, 16_000), targetFiles, primaryFile, ...exploration,
    focusRange: searchLine ? { startLine: searchLine, endLine: searchLine } : focusRange,
    searchHits, blastRadiusFiles: primaryFile ? computeBlastRadius(graph, primaryFile).downstream : [],
    narrator: { source: "heuristic", status: "pending", title: summary, why: "", whatFound: "" }
  };
}
