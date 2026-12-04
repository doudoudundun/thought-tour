import { basename, isAbsolute, posix, relative, sep } from "node:path";
import ts from "typescript";
import type {
  BlastRadiusResult,
  CodeEdge,
  CodeGraph,
  CodeModule,
  CodeNode
} from "@thought-tour/shared";
import { extractFileMetadata } from "./extractors.js";
import { scanRepositoryFiles, type ScannedFile } from "./scanner.js";

const MODULE_PALETTE = [
  "#38bdf8", // sky
  "#a78bfa", // violet
  "#34d399", // emerald
  "#fbbf24", // amber
  "#f472b6", // pink
  "#fb7185", // rose
  "#60a5fa", // blue
  "#2dd4bf"  // teal
];

const RESOLVE_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
  "/index.mts",
  "/index.cts",
  "/index.mjs",
  "/index.cjs"
];

function deriveModuleId(relPath: string): string {
  const parts = relPath.split("/");
  if (parts.length <= 1) {
    return "root";
  }
  if (
    (parts[0] === "packages" || parts[0] === "apps" || parts[0] === "src" || parts[0] === "services") &&
    parts.length >= 3
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function buildWorkspacePackageMap(files: ScannedFile[]): Map<string, string> {
  const map = new Map<string, string>();
  const fileSet = new Set(files.map((f) => f.relPath));

  for (const file of files) {
    if (basename(file.relPath) !== "package.json") continue;
    try {
      const pkg = JSON.parse(file.content) as { name?: unknown };
      if (typeof pkg.name !== "string" || !pkg.name) continue;
      const pkgDir = posix.dirname(file.relPath);
      const candidates = [
        posix.join(pkgDir === "." ? "" : pkgDir, "src/index.ts"),
        posix.join(pkgDir === "." ? "" : pkgDir, "src/index.tsx"),
        posix.join(pkgDir === "." ? "" : pkgDir, "src/index.js"),
        posix.join(pkgDir === "." ? "" : pkgDir, "index.ts"),
        posix.join(pkgDir === "." ? "" : pkgDir, "index.js")
      ];
      for (const candidate of candidates) {
        if (fileSet.has(candidate)) {
          map.set(pkg.name, candidate);
          break;
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  return map;
}

interface ImportConfig {
  baseUrl?: string;
  paths: Array<[string, string[]]>;
}

function buildImportConfigs(repoRoot: string, files: ScannedFile[]): Map<string, ImportConfig> {
  const configs = new Map<string, ImportConfig>();
  const relativeToRepository = (dir: string, target: string) => isAbsolute(target)
    ? relative(repoRoot, target).split(sep).join("/") || "."
    : posix.join(dir, target);
  // In a shared directory the TS config takes precedence over the JS config.
  for (const file of files.filter(({ relPath }) => /^(?:ts|js)config\.json$/.test(basename(relPath)))
    .sort((a, b) => basename(a.relPath).localeCompare(basename(b.relPath)))) {
    const parsed = ts.parseConfigFileTextToJson(file.relPath, file.content);
    if (parsed.error || !parsed.config || typeof parsed.config !== "object" || Array.isArray(parsed.config)) continue;
    const dir = posix.dirname(file.relPath);
    const options = parsed.config.compilerOptions;
    const baseUrl = typeof options?.baseUrl === "string" ? relativeToRepository(dir, options.baseUrl) : undefined;
    const rawPaths = options?.paths;
    const paths: ImportConfig["paths"] = [];
    if (rawPaths && typeof rawPaths === "object" && !Array.isArray(rawPaths)) {
      for (const [pattern, targets] of Object.entries(rawPaths)) {
        if (pattern.split("*").length > 2 || !Array.isArray(targets)) continue;
        paths.push([pattern, targets.filter((target): target is string => typeof target === "string")
          .map((target) => relativeToRepository(baseUrl ?? dir, target))]);
      }
    }
    configs.set(dir, { baseUrl, paths });
  }
  return configs;
}

function configCandidates(config: ImportConfig, specifier: string): string[] {
  const exact = config.paths.find(([pattern]) => pattern === specifier && !pattern.includes("*"));
  let targets = exact?.[1] ?? [];
  if (!exact) {
    let longestPrefix = -1;
    for (const [pattern, replacements] of config.paths) {
      const [prefix, suffix] = pattern.split("*");
      if (suffix === undefined || prefix.length <= longestPrefix || specifier.length < prefix.length + suffix.length
        || !specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      longestPrefix = prefix.length;
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      targets = replacements.map((target) => target.replace("*", () => matched));
    }
  }
  const candidates = targets.map((target) => posix.normalize(target));
  if (config.baseUrl !== undefined) candidates.push(posix.join(config.baseUrl, specifier));
  return candidates;
}

function resolveImportTarget(
  fromRelPath: string,
  specifier: string,
  fileSet: Set<string>,
  workspacePkgMap: Map<string, string>,
  language: ScannedFile["language"],
  config?: ImportConfig
): string | null {
  if (!config && workspacePkgMap.has(specifier)) {
    return workspacePkgMap.get(specifier) ?? null;
  }

  if (language === "python") {
    const dotMatch = /^(\.+)(.*)$/.exec(specifier);
    if (dotMatch) {
      let baseDir = posix.dirname(fromRelPath);
      for (let i = 1; i < dotMatch[1].length; i++) {
        if (baseDir === ".") return null;
        baseDir = posix.dirname(baseDir);
      }
      const modPath = dotMatch[2].replace(/\./g, "/");
      const joined = modPath ? posix.join(baseDir === "." ? "" : baseDir, modPath) : baseDir;
      for (const candidate of [`${joined}.py`, `${joined}.pyi`, posix.join(joined, "__init__.py")]) {
        if (fileSet.has(candidate)) return candidate;
      }
      return null;
    }

    const dottedPath = specifier.replace(/\./g, "/");
    const sameDir = posix.dirname(fromRelPath);
    const sameDirPrefix = sameDir === "." ? "" : `${sameDir}/`;
    for (const prefix of [sameDirPrefix, "", "src/"]) {
      for (const ext of [".py", ".pyi", "/__init__.py"]) {
        const candidate = `${prefix}${dottedPath}${ext}`;
        if (fileSet.has(candidate)) return candidate;
      }
    }
    return null;
  }

  const baseCandidates: string[] = [];
  if (specifier.startsWith(".")) {
    const fromDir = posix.dirname(fromRelPath);
    const rawJoined = posix.normalize(
      fromDir === "." ? specifier : posix.join(fromDir, specifier)
    );
    baseCandidates.push(rawJoined);
  } else {
    if (config) baseCandidates.push(...configCandidates(config, specifier));
    if (specifier.startsWith("@/")) {
      const sub = specifier.slice(2);
      const project = /^(?:apps|packages|services)\/[^/]+\//.exec(fromRelPath)?.[0];
      if (project) baseCandidates.push(posix.normalize(project + "src/" + sub));
      baseCandidates.push(posix.join("src", sub), posix.normalize(sub));
    }
  }

  for (const base of baseCandidates) {
    const extension = posix.extname(base);
    const stem = base.slice(0, base.length - extension.length);
    const substitutions: Record<string, string[]> = {
      ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"]
    };
    const sourceCandidates = (substitutions[extension] ?? []).map((ext) => stem + ext);
    if (language === "javascript" && fileSet.has(base)) return base;
    for (const candidate of sourceCandidates) {
      if (fileSet.has(candidate)) return candidate;
    }
    for (const ext of RESOLVE_EXTENSIONS) {
      const candidate = `${base}${ext}`;
      if (fileSet.has(candidate)) {
        return candidate;
      }
    }
  }

  return workspacePkgMap.get(specifier) ?? null;
}

function computePageRank(
  nodeIds: string[],
  adjacency: Map<string, Set<string>>,
  iterations = 100,
  damping = 0.85
): Map<string, number> {
  const n = nodeIds.length;
  const ranks = new Map<string, number>();
  if (n === 0) return ranks;

  const initial = 1 / n;
  for (const id of nodeIds) {
    ranks.set(id, initial);
  }

  const incoming = new Map<string, string[]>();
  for (const id of nodeIds) incoming.set(id, []);
  for (const [src, targets] of adjacency.entries()) {
    for (const tgt of targets) {
      incoming.get(tgt)?.push(src);
    }
  }

  for (let iter = 0; iter < iterations; iter++) {
    const nextRanks = new Map<string, number>();
    let danglingSum = 0;
    for (const id of nodeIds) {
      const out = adjacency.get(id)?.size ?? 0;
      if (out === 0) {
        danglingSum += ranks.get(id) ?? 0;
      }
    }

    for (const id of nodeIds) {
      let sum = danglingSum / n;
      for (const src of incoming.get(id) ?? []) {
        const out = adjacency.get(src)?.size ?? 1;
        sum += (ranks.get(src) ?? 0) / out;
      }
      nextRanks.set(id, (1 - damping) / n + damping * sum);
    }

    let change = 0;
    for (const [id, value] of nextRanks.entries()) {
      change += Math.abs(value - (ranks.get(id) ?? 0));
      ranks.set(id, value);
    }
    if (change < 1e-9) break;
  }

  // Normalize ranks so the highest node is 1.0 (easier for sizing/reading)
  let maxRank = 0;
  for (const val of ranks.values()) {
    if (val > maxRank) maxRank = val;
  }
  if (maxRank > 0) {
    for (const [id, val] of ranks.entries()) {
      ranks.set(id, Number((val / maxRank).toFixed(4)));
    }
  }
  return ranks;
}

function layoutGraph(
  nodes: CodeNode[],
  edges: CodeEdge[]
): { modules: CodeModule[] } {
  const byModule = new Map<string, CodeNode[]>();
  for (const node of nodes) {
    const list = byModule.get(node.moduleId) ?? [];
    list.push(node);
    byModule.set(node.moduleId, list);
  }

  // Sort modules deterministically, preferring apps/entries then packages then root
  const moduleIds = Array.from(byModule.keys()).sort((a, b) => {
    const score = (m: string) =>
      m.startsWith("apps/") ? 0 : m.startsWith("src") ? 1 : m === "root" ? 3 : 2;
    return score(a) - score(b) || a.localeCompare(b);
  });

  // Sort nodes within each module by entry point + pageRank + name
  for (const list of byModule.values()) {
    list.sort(
      (a, b) =>
        Number(b.isEntryPoint) - Number(a.isEntryPoint) ||
        b.pageRank - a.pageRank ||
        a.id.localeCompare(b.id)
    );
  }

  const NODE_W = 196;
  const NODE_H = 56;
  const NODE_GAP_X = 24;
  const NODE_GAP_Y = 20;
  const MOD_PAD_X = 22;
  const MOD_PAD_TOP = 46;
  const MOD_PAD_BOTTOM = 22;
  const MOD_GAP_X = 48;
  const MOD_GAP_Y = 42;

  const totalModules = moduleIds.length;
  const gridCols = totalModules <= 2 ? totalModules : Math.min(3, Math.ceil(Math.sqrt(totalModules)));

  const moduleSpecs = moduleIds.map((modId, idx) => {
    const modNodes = byModule.get(modId) ?? [];
    const innerCols = modNodes.length <= 2 ? modNodes.length : Math.min(3, Math.ceil(Math.sqrt(modNodes.length)));
    const innerRows = Math.max(1, Math.ceil(modNodes.length / Math.max(1, innerCols)));
    const width =
      MOD_PAD_X * 2 +
      Math.max(1, innerCols) * NODE_W +
      Math.max(0, innerCols - 1) * NODE_GAP_X;
    const height =
      MOD_PAD_TOP +
      innerRows * NODE_H +
      Math.max(0, innerRows - 1) * NODE_GAP_Y +
      MOD_PAD_BOTTOM;

    return {
      modId,
      color: MODULE_PALETTE[idx % MODULE_PALETTE.length],
      modNodes,
      innerCols: Math.max(1, innerCols),
      width,
      height
    };
  });

  // Compute grid column widths and row heights so nothing overlaps
  const colWidths: number[] = [];
  const rowHeights: number[] = [];
  for (let i = 0; i < moduleSpecs.length; i++) {
    const col = i % Math.max(1, gridCols);
    const row = Math.floor(i / Math.max(1, gridCols));
    colWidths[col] = Math.max(colWidths[col] ?? 0, moduleSpecs[i].width);
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, moduleSpecs[i].height);
  }

  const colOffsets: number[] = [40];
  for (let c = 1; c < colWidths.length; c++) {
    colOffsets[c] = colOffsets[c - 1] + colWidths[c - 1] + MOD_GAP_X;
  }

  const rowOffsets: number[] = [40];
  for (let r = 1; r < rowHeights.length; r++) {
    rowOffsets[r] = rowOffsets[r - 1] + rowHeights[r - 1] + MOD_GAP_Y;
  }

  const modules: CodeModule[] = [];
  for (let i = 0; i < moduleSpecs.length; i++) {
    const spec = moduleSpecs[i];
    const col = i % Math.max(1, gridCols);
    const row = Math.floor(i / Math.max(1, gridCols));
    const modX = colOffsets[col];
    const modY = rowOffsets[row];

    modules.push({
      id: spec.modId,
      name: spec.modId,
      color: spec.color,
      fileCount: spec.modNodes.length,
      x: modX,
      y: modY,
      width: spec.width,
      height: spec.height
    });

    spec.modNodes.forEach((node, nIdx) => {
      const nc = nIdx % spec.innerCols;
      const nr = Math.floor(nIdx / spec.innerCols);
      node.x = modX + MOD_PAD_X + nc * (NODE_W + NODE_GAP_X) + NODE_W / 2;
      node.y = modY + MOD_PAD_TOP + nr * (NODE_H + NODE_GAP_Y) + NODE_H / 2;
    });
  }

  // Re-check edges only reference valid node IDs
  const validIds = new Set(nodes.map((n) => n.id));
  for (let i = edges.length - 1; i >= 0; i--) {
    if (!validIds.has(edges[i].source) || !validIds.has(edges[i].target)) {
      edges.splice(i, 1);
    }
  }

  return { modules };
}

export async function scanCodeGraph(repoRoot: string): Promise<CodeGraph> {
  const scan = await scanRepositoryFiles(repoRoot);
  repoRoot = scan.repoRoot;
  const codeFiles = scan.files.filter(
    (f) => f.language !== "json" && f.language !== "markdown" && f.language !== "other"
  );
  const targetFiles = codeFiles.length > 0 ? codeFiles : scan.files.filter((f) => f.language !== "other");
  const fileSet = new Set(targetFiles.map((f) => f.relPath));
  const workspacePkgMap = buildWorkspacePackageMap([...scan.manifests, ...targetFiles]);
  const importConfigs = buildImportConfigs(repoRoot, scan.manifests);
  const goModules = scan.manifests.filter((file) => basename(file.relPath) === "go.mod").flatMap((file) => {
    const module = /^\s*module\s+(?:"([^"]+)"|([^\s]+))/m.exec(file.content);
    return module ? [{ prefix: module[1] ?? module[2], directory: posix.dirname(file.relPath) }] : [];
  }).sort((a, b) => b.prefix.length - a.prefix.length);
  const goPackages = new Map<string, string[]>();
  for (const file of targetFiles) {
    if (file.language !== "go" || file.relPath.endsWith("_test.go")) continue;
    const directory = posix.dirname(file.relPath);
    const paths = goPackages.get(directory) ?? [];
    paths.push(file.relPath);
    goPackages.set(directory, paths);
  }

  const adjacency = new Map<string, Set<string>>();
  const edges: CodeEdge[] = [];
  const edgeKeys = new Set<string>();
  const metadataByFile = new Map<string, ReturnType<typeof extractFileMetadata>>();

  for (const file of targetFiles) {
    adjacency.set(file.relPath, new Set());
    const meta = extractFileMetadata(file.relPath, file.language, file.content);
    metadataByFile.set(file.relPath, meta);
  }

  for (const file of targetFiles) {
    const meta = metadataByFile.get(file.relPath);
    if (!meta) continue;
    let config: ImportConfig | undefined;
    if (file.language === "typescript" || file.language === "javascript") {
      let dir = posix.dirname(file.relPath);
      while (!(config = importConfigs.get(dir)) && dir !== ".") dir = posix.dirname(dir);
    }
    for (const imp of meta.imports) {
      let targets: string[];
      if (file.language === "go") {
        const module = goModules.find(({ prefix }) => imp.specifier === prefix || imp.specifier.startsWith(prefix + "/"));
        const directory = module
          ? posix.join(module.directory, imp.specifier.slice(module.prefix.length).replace(/^\//, ""))
          : imp.specifier.startsWith(".") ? posix.join(posix.dirname(file.relPath), imp.specifier) : "";
        targets = goPackages.get(directory) ?? [];
      } else {
        const resolve = (specifier: string) => resolveImportTarget(file.relPath, specifier, fileSet, workspacePkgMap, file.language, config);
        const resolved = resolve(imp.specifier) ?? (imp.fallback ? resolve(imp.fallback) : null);
        targets = resolved ? [resolved] : [];
      }
      for (const target of targets) {
        if (target === file.relPath) continue;
        adjacency.get(file.relPath)?.add(target);
        const key = `${file.relPath}->${target}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({ id: key, source: file.relPath, target, kind: imp.kind });
        }
      }
    }
  }

  const inDegrees = new Map<string, number>();
  const outDegrees = new Map<string, number>();
  for (const id of fileSet) {
    inDegrees.set(id, 0);
    outDegrees.set(id, adjacency.get(id)?.size ?? 0);
  }
  for (const edge of edges) {
    inDegrees.set(edge.target, (inDegrees.get(edge.target) ?? 0) + 1);
  }

  const pageRanks = computePageRank(Array.from(fileSet), adjacency);

  const nodes: CodeNode[] = targetFiles.map((file) => {
    const inDeg = inDegrees.get(file.relPath) ?? 0;
    const outDeg = outDegrees.get(file.relPath) ?? 0;
    const rank = pageRanks.get(file.relPath) ?? 0;
    const lowerName = basename(file.relPath).toLowerCase();
    const looksLikeEntry =
      /^(index|main|cli|server|app|extension)\./.test(lowerName) ||
      (inDeg === 0 && outDeg > 0);
    const meta = metadataByFile.get(file.relPath);

    return {
      id: file.relPath,
      label: basename(file.relPath),
      moduleId: deriveModuleId(file.relPath),
      language: file.language,
      lineCount: file.lineCount,
      inDegree: inDeg,
      outDegree: outDeg,
      pageRank: rank,
      isEntryPoint: looksLikeEntry,
      symbols: meta?.symbols ?? [],
      x: 0,
      y: 0
    };
  });

  const { modules } = layoutGraph(nodes, edges);

  const entryPoints = nodes
    .filter((n) => n.isEntryPoint)
    .sort((a, b) => b.pageRank - a.pageRank || b.outDegree - a.outDegree)
    .slice(0, 8)
    .map((n) => n.id);

  return {
    repoRoot,
    repoName: basename(repoRoot) || repoRoot,
    scannedAt: new Date().toISOString(),
    totalFiles: scan.totalFiles,
    truncated: scan.truncated,
    nodes,
    edges,
    modules,
    entryPoints
  };
}

export function computeBlastRadius(
  graph: CodeGraph,
  relPath: string,
  maxDepth = 3
): BlastRadiusResult {
  const depthLimit = Number.isFinite(maxDepth) ? Math.max(0, Math.floor(maxDepth)) : 3;
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();

  for (const edge of graph.edges) {
    if (edge.source === edge.target) continue;
    const fw = forward.get(edge.source) ?? [];
    fw.push(edge.target);
    forward.set(edge.source, fw);

    const rv = reverse.get(edge.target) ?? [];
    rv.push(edge.source);
    reverse.set(edge.target, rv);
  }

  function bfs(adj: Map<string, string[]>): string[] {
    const visited = new Set<string>([relPath]);
    const result: string[] = [];
    let frontier = [relPath];
    let depth = 0;

    while (frontier.length > 0 && depth < depthLimit) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const neighbor of adj.get(node) ?? []) {
          if (!visited.has(neighbor)) {
            visited.add(neighbor);
            result.push(neighbor);
            next.push(neighbor);
          }
        }
      }
      frontier = next;
      depth++;
    }
    return result;
  }

  const directDownstream = depthLimit > 0 ? Array.from(new Set(reverse.get(relPath) ?? [])) : [];
  const downstream = bfs(reverse);
  const upstream = bfs(forward);

  return {
    target: relPath,
    upstream,
    downstream,
    directDownstream
  };
}
