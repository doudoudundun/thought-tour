import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  isNoisePath,
  parseUnifiedDiff,
  renderStepEditDiffUnified,
  type ChatAttachment,
  type CodeGraph,
  type DiscoveredFileSignal,
  type FocusRange,
  type SearchHit,
  type StepActionKind,
  type StepCommandVerification,
  type StepEditDiff,
  type StepPhase,
  type TourStep,
  type WorkspaceFilesResponse
} from "@thought-tour/shared";
import {
  computeBlastRadius,
  detectLanguage,
  findSymbolReferences,
  hasBinaryFileExtension,
  isIgnoredDirectory,
  packGraphContext,
  scanCodeGraph
} from "@thought-tour/code-graph";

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

export function normalizeCandidateRepoPath(rawPath: string, root: string): string | undefined {
  const path = rawPath.trim().replace(/^["']|["']$/g, "").replace(/^file:\/\//i, "").replace(/\\/g, "/");
  if (!path || path.includes("\0") || (/^[a-z]:/i.test(path) && !isAbsolute(path))) return undefined;
  try {
    return relativeRepositoryPath(root, resolve(root, path));
  } catch {
    return undefined;
  }
}

export function createDiffFileContentResolver(root: string, redact = (text: string) => text) {
  return (path: string): string | undefined => {
    try {
      const realRoot = realpathSync(root);
      if (realRoot.split(sep).some((component) => SECRET_COMPONENT.test(component))) return undefined;
      const requested = resolveRelative(realRoot, path);
      if (relativeRepositoryPath(realRoot, requested) !== path) return undefined;
      const absolutePath = realpathSync(requested);
      relativeRepositoryPath(realRoot, absolutePath);
      const fd = openSync(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
        const verifiedPath = realpathSync(absolutePath);
        relativeRepositoryPath(realRoot, verifiedPath);
        const verified = statSync(verifiedPath);
        if (verified.ino !== info.ino || verified.dev !== info.dev) return undefined;
        const bytes = readFileSync(fd);
        if (bytes.length > MAX_FILE_BYTES || bytes.includes(0)) return undefined;
        return redact(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  };
}

function isRepositoryRelativePath(root: string, file: string): boolean {
  try {
    return relativeRepositoryPath(root, resolveRelative(root, file)) === file;
  } catch {
    return false;
  }
}

export function filterRepositoryEditDiff(root: string, diff: StepEditDiff | null): StepEditDiff | null {
  if (!diff) return null;
  const files = diff.files.filter(({ filePath, oldFilePath }) =>
    isRepositoryRelativePath(root, filePath) && (!oldFilePath || isRepositoryRelativePath(root, oldFilePath))
  );
  if (files.length === diff.files.length) return diff;
  if (files.length === 0) return null;
  return {
    ...diff,
    files,
    totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
    totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
    unifiedDiff: renderStepEditDiffUnified({ files })
  };
}

export function diffFocusRange(diff: StepEditDiff | null): FocusRange | undefined {
  const hunk = diff?.files[0]?.hunks[0];
  if (!hunk) return undefined;
  const added = hunk.lines.filter((line) => line.kind === "add");
  const startLine = added[0]?.newLine ?? Math.max(1, hunk.newStart);
  return { startLine, endLine: added.at(-1)?.newLine ?? startLine };
}

export function filterCommandFailureLocations(root: string, verification: StepCommandVerification | null): StepCommandVerification | null {
  if (!verification?.failureLocations) return verification;
  const { failureLocations, ...rest } = verification;
  const allowed = failureLocations.filter(({ file }) => isRepositoryRelativePath(root, file));
  return allowed.length ? { ...rest, failureLocations: allowed } : rest;
}

export function commandFailureSignals(verification: StepCommandVerification | null | undefined): DiscoveredFileSignal[] {
  const signals = new Map<string, DiscoveredFileSignal>();
  for (const { file, line } of verification?.failureLocations ?? []) {
    const previous = signals.get(file);
    if (!previous || (previous.line === undefined && line !== undefined)) {
      signals.set(file, { file, line, role: "candidate" });
    }
  }
  return [...signals.values()];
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
  forkPrefixSteps?: readonly TourStep[];
  forkGuidance?: string;
  repoMemoryContext?: string;
  attachments?: readonly ChatAttachment[];
}

export interface ToolObservation {
  phase: StepPhase;
  actionKind: StepActionKind;
  summary: string;
  output: string;
  files: string[];
  focusRange?: FocusRange;
  searchHits?: SearchHit[];
  editDiff?: StepEditDiff;
  commandVerification?: StepCommandVerification;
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
    const combinedDiff = filtered.join("\n");
    const parsedDiff = combinedDiff
      ? filterRepositoryEditDiff(root, parseUnifiedDiff(combinedDiff, {
          normalizePath: (candidate) => normalizeCandidateRepoPath(candidate, root)
        }))
      : null;
    result.files = parsedDiff?.files.length
      ? parsedDiff.files.map((file) => file.filePath).slice(0, MAX_DISCOVERED_CANDIDATES)
      : [...new Set(safePaths.values())].slice(0, MAX_DISCOVERED_CANDIDATES);
    if (parsedDiff) {
      result.editDiff = parsedDiff;
      result.focusRange = diffFocusRange(parsedDiff);
    }
    result.output = combinedDiff.slice(0, 8_000) || "No git diff available";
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
    case "get_repo_overview": {
      const requestedMod = field(args, "module").replace(/\/+$/, "");
      if (requestedMod) {
        if (
          requestedMod.includes("\0") ||
          requestedMod.includes("\\") ||
          isAbsolute(requestedMod) ||
          /^[a-z]:/i.test(requestedMod) ||
          requestedMod.split("/").some((part) => !part || part === "." || part === ".." || SECRET_COMPONENT.test(part))
        ) {
          throw new RepositoryPathError("Invalid module path");
        }
        const modMeta = graph.blueprint?.modules.find((m) => m.id === requestedMod || m.name === requestedMod)
          ?? graph.modules.find((m) => m.id === requestedMod || m.name === requestedMod);
        if (!modMeta) {
          throw new Error("Module is not present in the code graph");
        }
        const modId = modMeta.id;
        const allowedSet = new Set(paths);
        const modNodes = graph.nodes
          .filter((n) => n.moduleId === modId && allowedSet.has(n.id))
          .sort((a, b) => Number(b.isEntryPoint) - Number(a.isEntryPoint) || b.pageRank - a.pageRank || a.id.localeCompare(b.id));
        const modSummary = graph.blueprint?.modules.find((m) => m.id === modId);
        const lines: string[] = [
          `Module: ${modId}${modSummary ? ` [${modSummary.layer}] — ${modSummary.role}` : ""}`
        ];
        if (modSummary?.dependsOn.length) lines.push(`Depends on: ${modSummary.dependsOn.join(", ")}`);
        if (modSummary?.dependedBy.length) lines.push(`Used by: ${modSummary.dependedBy.join(", ")}`);
        lines.push("", "Files & exported symbols:");
        for (const node of modNodes.slice(0, 40)) {
          const exported = node.symbols.filter((s) => s.exported);
          const pool = (exported.length ? exported : node.symbols).slice(0, 6);
          const symDesc = pool
            .map((s) => `${s.name}${s.signature ? s.signature : ""}`)
            .join(", ");
          lines.push(
            `- ${node.id} (${node.lineCount}L${node.isEntryPoint ? ", entry" : ""}, ←${node.inDegree} →${node.outDegree})${symDesc ? `: ${symDesc}` : ""}`
          );
        }
        return {
          phase: "search",
          actionKind: "glob",
          summary: `Inspect module ${modId}`,
          output: lines.join("\n").slice(0, 8_000),
          files: modNodes.map((n) => n.id).slice(0, MAX_DISCOVERED_CANDIDATES)
        };
      }

      const bp = graph.blueprint;
      const lines: string[] = [];
      if (bp) {
        lines.push(`Repository: ${graph.repoName} (${graph.nodes.length} indexed files, ${bp.modules.length} modules)`);
        lines.push(`Overview: ${bp.overview}`, "", "Architecture Layers & Modules:");
        const modById = new Map(bp.modules.map((m) => [m.id, m]));
        for (const layer of bp.layers) {
          lines.push(`[${layer.label}]`);
          for (const modId of layer.moduleIds) {
            const m = modById.get(modId);
            if (!m) continue;
            lines.push(
              `  - ${m.id} (${m.fileCount} files): ${m.role}${m.entryFiles.length ? ` | entries: ${m.entryFiles.slice(0, 2).join(", ")}` : ""}${m.keyExports.length ? ` | exports: ${m.keyExports.slice(0, 4).join(", ")}` : ""}`
            );
          }
        }
        if (bp.coreHubs.length) {
          lines.push("", "Core Hubs:");
          for (const hub of bp.coreHubs.slice(0, 6)) {
            lines.push(`  - ${hub.file} (←${hub.inDegree} →${hub.outDegree})${hub.topSymbols.length ? `: ${hub.topSymbols.join(", ")}` : ""}`);
          }
        }
        if (bp.moduleFlows.length) {
          lines.push("", "Cross-Module Flows:");
          for (const flow of bp.moduleFlows.slice(0, 10)) {
            lines.push(
              `  - ${flow.fromModule} -> ${flow.toModule} (${flow.edgeCount} imports${flow.sampleSymbols.length ? `: ${flow.sampleSymbols.join(", ")}` : ""})`
            );
          }
        }
      } else {
        lines.push(`Repository: ${graph.repoName} (${graph.nodes.length} indexed files)`);
        lines.push("Modules: " + (graph.modules.map((m) => `${m.name} (${m.fileCount})`).join(", ") || "none"));
        lines.push("Entry points: " + (graph.entryPoints.join(", ") || "none"));
      }
      return {
        phase: "search",
        actionKind: "glob",
        summary: "Inspect repository architecture overview",
        output: lines.join("\n").slice(0, 8_000),
        files: []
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
    case "find_references": {
      const query = field(args, "name").slice(0, 200);
      if (!query) throw new Error("A symbol name is required");
      const limit = integer(args.limit, 30, 1, 50);
      const prefix = repositoryPrefix(root, path);
      const allowedSet = new Set(paths);
      const matchesPrefix = (candidate: string) =>
        !prefix || candidate === prefix || candidate.startsWith(prefix + "/");
      const refs = findSymbolReferences(graph, query);
      const defs = refs.definitions.filter((d) => allowedSet.has(d.file) && matchesPrefix(d.file));
      const incoming = refs.incoming.filter(
        (e) => allowedSet.has(e.sourceFile) && (matchesPrefix(e.sourceFile) || matchesPrefix(e.targetFile))
      );
      const searchHits: SearchHit[] = [];
      const seenHit = new Set<string>();
      for (const d of defs) {
        const key = `${d.file}:${d.symbol.startLine}`;
        seenHit.add(key);
        searchHits.push({
          file: d.file,
          line: d.symbol.startLine,
          preview: `[def ${d.symbol.kind}] ${d.symbol.name}${d.symbol.signature ? " " + d.symbol.signature : ""}`
        });
      }
      for (const edge of incoming) {
        const key = `${edge.sourceFile}:${edge.line}`;
        if (seenHit.has(key)) continue;
        seenHit.add(key);
        const modName = graph.nodes.find((n) => n.id === edge.sourceFile)?.moduleId ?? edge.sourceFile;
        searchHits.push({
          file: edge.sourceFile,
          line: edge.line,
          preview: `[${edge.kind}] in ${edge.sourceSymbol || modName} -> ${edge.targetSymbol}`
        });
      }
      if (incoming.length === 0) {
        const candidates = prefix ? paths.filter(matchesPrefix) : paths;
        const textHits = await searchRepository(root, candidates, [query], limit, signal, true);
        for (const hit of textHits) {
          const key = `${hit.file}:${hit.line ?? 0}`;
          if (seenHit.has(key)) continue;
          seenHit.add(key);
          searchHits.push(hit);
        }
      }
      const bounded = searchHits.slice(0, limit);
      return {
        phase: "search",
        actionKind: "grep",
        summary: "Find references to " + query,
        output: bounded.map((hit) => `${hit.file}:${hit.line ?? 1}: ${hit.preview ?? ""}`).join("\n") || "No references found",
        files: [],
        searchHits: bounded
      };
    }
    case "read_symbol": {
      const query = field(args, "name").slice(0, 200);
      if (!query) throw new Error("A symbol name is required");
      const needle = query.toLowerCase();
      const prefix = repositoryPrefix(root, path);
      const allowedSet = new Set(paths);
      const candidates = graph.nodes.flatMap((node) => {
        if (!allowedSet.has(node.id) || (prefix && node.id !== prefix && !node.id.startsWith(prefix + "/"))) return [];
        return node.symbols.flatMap((symbol) => {
          const symLower = symbol.name.toLowerCase();
          let rank = -1;
          if (symbol.name === query || symbol.name.endsWith("." + query)) rank = 0;
          else if (symLower === needle || symLower.endsWith("." + needle)) rank = 1;
          else if (symLower.startsWith(needle)) rank = 2;
          else if (symLower.includes(needle)) rank = 3;
          if (rank < 0) return [];
          return [{
            rank,
            exportedRank: symbol.exported ? 0 : 1,
            pageRank: node.pageRank,
            file: node.id,
            symbol
          }];
        });
      });
      candidates.sort(
        (a, b) =>
          a.rank - b.rank ||
          a.exportedRank - b.exportedRank ||
          b.pageRank - a.pageRank ||
          a.file.localeCompare(b.file) ||
          a.symbol.startLine - b.symbol.startLine
      );
      const best = candidates[0];
      if (!best) throw new Error("Symbol not found in code graph");
      const file = await readRepositoryText(root, best.file);
      const lines = file.content ? file.content.split(/\r?\n/) : [];
      const startLine = Math.max(1, best.symbol.startLine);
      const endLine = Math.min(lines.length, Math.max(startLine, Math.min(best.symbol.endLine, startLine + 179)));
      const selected = lines.slice(startLine - 1, endLine);
      const refs = findSymbolReferences(graph, best.symbol.name, best.file);
      const header: string[] = [
        `// Symbol: ${best.symbol.name} [${best.symbol.kind}]${best.symbol.signature ? " " + best.symbol.signature : ""} (${best.file}:${startLine}-${endLine})`
      ];
      if (refs.incoming.length) {
        header.push(
          "// Used by: " +
            refs.incoming
              .slice(0, 6)
              .map((e) => `${e.sourceFile}:${e.line}${e.sourceSymbol ? ` (${e.sourceSymbol})` : ""}`)
              .join(", ")
        );
      }
      if (refs.outgoing.length) {
        header.push(
          "// Calls/Uses: " +
            refs.outgoing
              .slice(0, 6)
              .map((e) => `${e.targetFile}:${e.targetSymbol} [${e.kind}]`)
              .join(", ")
        );
      }
      const body = selected.map((line, i) => `${startLine + i}: ${line.slice(0, 500)}`).join("\n");
      return {
        phase: "read",
        actionKind: "read",
        summary: `Read symbol ${best.symbol.name} in ${best.file}`,
        output: [...header, body].filter(Boolean).join("\n"),
        files: [best.file],
        focusRange: selected.length
          ? { startLine, endLine, symbolName: best.symbol.name }
          : undefined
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
      const searchHits = matches
        .sort((a, b) => {
          if (a.rank !== b.rank) return a.rank - b.rank;
          const noiseA = isNoisePath(a.hit.file) ? 1 : 0;
          const noiseB = isNoisePath(b.hit.file) ? 1 : 0;
          if (noiseA !== noiseB) return noiseA - noiseB;
          return a.hit.file.localeCompare(b.hit.file) || a.hit.line - b.hit.line;
        })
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
    case "pack_context": {
      const query = field(args, "query").slice(0, 400);
      if (!query) throw new Error("A context query is required");
      const allowedSet = new Set(paths);
      const focusFiles = Array.isArray(args.focusFiles)
        ? args.focusFiles
            .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
            .slice(0, 12)
            .map((entry) => {
              const normalized = relativeRepositoryPath(root, resolveRelative(root, entry.trim()));
              return normalized;
            })
            .filter((entry) => allowedSet.has(entry))
        : [];
      const budgetTokens = integer(args.budgetTokens, 2200, 200, 12000);
      const maxFiles = integer(args.maxFiles, 10, 1, 30);
      const packed = packGraphContext(graph, {
        query,
        focusFiles,
        budgetTokens,
        maxFiles
      });
      const searchHits: SearchHit[] = packed.files.map((entry) => ({
        file: entry.file,
        line: entry.symbols[0]?.startLine ?? 1,
        preview: `[ppr=${entry.score}] (${entry.reason}) ${entry.symbols.slice(0, 3).map((s) => s.name).join(", ") || entry.moduleId}`
      }));
      return {
        phase: "search",
        actionKind: "grep",
        summary: `Pack graph context for "${query.slice(0, 48)}"`,
        output: packed.rendered,
        files: [],
        searchHits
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

function searchCandidates(hits: SearchHit[], toolName?: string): DiscoveredFileSignal[] {
  const matches = new Map<string, { count: number; line?: number; firstIndex: number }>();
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    const match = matches.get(hit.file);
    if (match) {
      match.count++;
      match.line ??= hit.line;
    } else {
      matches.set(hit.file, { count: 1, line: hit.line, firstIndex: i });
    }
  }
  const preserveHitOrder = toolName === "find_symbol" || toolName === "pack_context";
  return [...matches]
    .sort((a, b) => {
      const noiseA = isNoisePath(a[0]) ? 1 : 0;
      const noiseB = isNoisePath(b[0]) ? 1 : 0;
      if (noiseA !== noiseB) return noiseA - noiseB;
      if (preserveHitOrder) {
        return a[1].firstIndex - b[1].firstIndex || b[1].count - a[1].count;
      }
      return b[1].count - a[1].count || a[1].firstIndex - b[1].firstIndex;
    })
    .slice(0, MAX_DISCOVERED_CANDIDATES)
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
        transitionLabel: toolName === "get_repo_overview" ? "全景概览" : "定位入口"
      };
    case "grep":
      return {
        discoveredFiles: searchCandidates(searchHits ?? [], toolName),
        transitionLabel:
          toolName === "pack_context"
            ? "图谱召回"
            : toolName === "find_references"
              ? "追踪引用"
              : toolName === "find_symbol"
                ? "定位符号"
                : "搜索线索"
      };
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
  const { phase, actionKind, summary, output, files, focusRange, searchHits, editDiff, commandVerification } = observation;
  const exploration = describeExploration(graph, actionKind, files, {
    toolName: context.name, focusRange, searchHits, readLine: integer(context.args?.startLine, 1, 1, Number.MAX_SAFE_INTEGER)
  });
  const targetFiles = exploration.discoveredFiles.map((signal) => signal.file);
  const primaryFile = targetFiles[0];
  if (files.length === 0 && actionKind === "bash") {
    exploration.discoveredFiles = commandFailureSignals(commandVerification);
  }
  const searchLine = actionKind === "grep" ? exploration.discoveredFiles[0]?.line : undefined;
  return {
    id: "step:" + index, index, timestamp: new Date().toISOString(), phase, actionKind,
    toolName: context.name, toolArgs: context.args, toolSummary: summary,
    toolOutputPreview: actionKind === "glob" ? output : output.slice(0, 4000),
    rawReasoning: context.reasoning?.slice(0, 16_000) ?? "",
    assistantText: context.assistant?.slice(0, 16_000), targetFiles, primaryFile, ...exploration,
    focusRange: searchLine ? { startLine: searchLine, endLine: searchLine } : focusRange,
    ...(editDiff ? { editDiff } : {}),
    ...(commandVerification ? { commandVerification } : {}),
    searchHits, blastRadiusFiles: primaryFile ? computeBlastRadius(graph, primaryFile).downstream : [],
    narrator: { source: "heuristic", status: "pending", title: summary, why: "", whatFound: "" }
  };
}
