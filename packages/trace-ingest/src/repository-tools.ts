import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { CodeGraph, FocusRange, SearchHit, StepActionKind, StepPhase, TourStep } from "@thought-tour/shared";
import { computeBlastRadius, scanCodeGraph } from "@thought-tour/code-graph";

const MAX_FILE_BYTES = 512 * 1024;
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
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_FILE_BYTES || bytes.subarray(0, offset).includes(0)) throw new Error("File is not a supported text file");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
    return { absPath: verifiedPath, relPath, content };
  } finally {
    await file.close();
  }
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
      const prefix = path && path !== "." ? relativeRepositoryPath(root, resolveRelative(root, path)) : "";
      const matching = paths.filter((file) => !prefix || file === prefix || file.startsWith(prefix + "/"));
      return {
        phase: "search", actionKind: "glob", summary: "List workspace files",
        output: matchedFiles(matching), files: matching.slice(0, 40)
      };
    }
    case "search_code": {
      const query = field(args, "query").slice(0, 200);
      if (!query) throw new Error("A search query is required");
      const prefix = path && path !== "." ? relativeRepositoryPath(root, resolveRelative(root, path)) : "";
      const candidates = prefix ? paths.filter((file) => file === prefix || file.startsWith(prefix + "/")) : paths;
      const searchHits = await searchRepository(root, candidates, [query], integer(args.limit, 30, 1, 50), signal);
      const first = searchHits[0];
      return {
        phase: "search", actionKind: "grep", summary: "Search for " + query,
        output: searchHits.map((hit) => hit.file + ":" + hit.line + ": " + hit.preview).join("\n") || "No matches",
        files: [...new Set(searchHits.map((hit) => hit.file))], searchHits,
        focusRange: first?.line ? { startLine: first.line, endLine: first.line } : undefined
      };
    }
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
        ].join("\n"), files: [path, ...blast.directDownstream.slice(0, 16)]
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

function matchedFiles(files: string[]): string {
  return files.slice(0, 80).join("\n") || "No files in the scanned graph";
}

export function makeStep(
  graph: CodeGraph, index: number, observation: ToolObservation,
  context: { name?: string; args?: Record<string, unknown>; reasoning?: string; assistant?: string } = {}
): TourStep {
  const { phase, actionKind, summary, output, files, focusRange, searchHits } = observation;
  const primaryFile = files[0];
  return {
    id: "step:" + index, index, timestamp: new Date().toISOString(), phase, actionKind,
    toolName: context.name, toolArgs: context.args, toolSummary: summary,
    toolOutputPreview: output.slice(0, 4000), rawReasoning: context.reasoning?.slice(0, 16_000) ?? "",
    assistantText: context.assistant?.slice(0, 16_000), targetFiles: files, primaryFile,
    focusRange, searchHits, blastRadiusFiles: primaryFile ? computeBlastRadius(graph, primaryFile).downstream : [],
    narrator: { source: "heuristic", status: "pending", title: summary, why: "", whatFound: "" }
  };
}
