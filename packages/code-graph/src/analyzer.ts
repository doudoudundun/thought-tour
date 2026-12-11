import { realpath } from "node:fs/promises";
import { basename, isAbsolute, join, posix, relative, sep } from "node:path";
import ts from "typescript";
import {
  computeCallHierarchy,
  type BlastRadiusResult,
  type CodeEdge,
  type CodeGraph,
  type CodeGraphCacheStats,
  type CodeModule,
  type CodeNode,
  type SymbolCallHierarchy,
  type SymbolInfo,
  type SymbolReferenceEdge
} from "@thought-tour/shared";
export { computeCallHierarchy };
import { buildRepoBlueprint } from "./blueprint.js";
import { extractFileMetadata, type FileMetadata } from "./extractors.js";
import {
  type CachedFileMetadataEntry,
  hashContentSha256,
  loadGraphCache,
  writeGraphCache
} from "./graph-cache.js";
import { isGraphConfigPath, normalizeGraphRefreshPath, readGradleIncludedModules, scanRepositoryFiles, type ScannedFile } from "./scanner.js";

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

const GRADLE_MANIFEST_RE = /(?:^|\/)(?:settings|build)\.gradle(?:\.kts)?$/i;

function deriveModuleId(relPath: string, gradleModules?: ReadonlySet<string>): string {
  if (gradleModules?.size) {
    let current = posix.dirname(relPath);
    while (current && current !== ".") {
      if (gradleModules.has(current)) return current;
      const next = posix.dirname(current);
      if (next === current) break;
      current = next;
    }
  }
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

function resolveRustImport(
  fromRelPath: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  rustCrates: ReadonlyMap<string, string>
): string | null {
  const segments = specifier.replace(/^::/, "").split("::").filter(Boolean);
  if (!segments.length) return null;

  const findNearestSrcRoot = (relPath: string): string => {
    const parts = relPath.split("/");
    for (let i = parts.length - 2; i >= 0; i--) {
      if (parts[i] === "src") {
        return parts.slice(0, i + 1).join("/");
      }
    }
    return posix.dirname(relPath) === "." ? "" : posix.dirname(relPath);
  };

  let baseDir: string;
  let rest: string[];
  const head = segments[0];

  if (head === "crate") {
    baseDir = findNearestSrcRoot(fromRelPath);
    rest = segments.slice(1);
  } else if (head === "self") {
    const dir = posix.dirname(fromRelPath);
    const stem = basename(fromRelPath, ".rs");
    baseDir = stem === "mod" || stem === "lib" || stem === "main"
      ? (dir === "." ? "" : dir)
      : (dir === "." ? stem : posix.join(dir, stem));
    rest = segments.slice(1);
  } else if (head === "super") {
    let dir = posix.dirname(fromRelPath);
    let idx = 0;
    while (segments[idx] === "super") {
      if (dir && dir !== ".") dir = posix.dirname(dir);
      idx++;
    }
    baseDir = dir === "." ? "" : dir;
    rest = segments.slice(idx);
  } else if (rustCrates.has(head)) {
    baseDir = rustCrates.get(head)!;
    rest = segments.slice(1);
  } else {
    return null;
  }

  const tryResolve = (dir: string, mods: readonly string[]): string | null => {
    if (mods.length === 0) {
      for (const rootFile of ["lib.rs", "mod.rs", "main.rs"]) {
        const candidate = dir ? posix.join(dir, rootFile) : rootFile;
        if (candidate !== fromRelPath && fileSet.has(candidate)) return candidate;
      }
      return null;
    }
    const joined = dir ? posix.join(dir, ...mods) : mods.join("/");
    for (const candidate of [`${joined}.rs`, posix.join(joined, "mod.rs")]) {
      if (candidate !== fromRelPath && fileSet.has(candidate)) return candidate;
    }
    return null;
  };

  // Try full path first, then progressively peel off trailing symbol/item segments to reach the defining module file.
  for (let len = rest.length; len >= 0; len--) {
    const hit = tryResolve(baseDir, rest.slice(0, len));
    if (hit) return hit;
  }
  // For sibling `mod foo;` declared inside a non-mod file (e.g. `src/lib.rs` or `src/server.rs`), also check same dir.
  if (head === "self" && rest.length > 0) {
    const sameDir = posix.dirname(fromRelPath);
    const hit = tryResolve(sameDir === "." ? "" : sameDir, rest);
    if (hit) return hit;
  }
  return null;
}

function resolveCCppInclude(
  fromRelPath: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  cppFiles: readonly string[],
  declaredModules?: ReadonlySet<string>
): string | null {
  const normalizedSpec = specifier.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalizedSpec || normalizedSpec.startsWith("/")) return null;

  const fromDir = posix.dirname(fromRelPath);
  const fromMod = deriveModuleId(fromRelPath, declaredModules);
  const directCandidates = [
    posix.normalize(posix.join(fromDir === "." ? "" : fromDir, specifier)),
    normalizedSpec,
    `include/${normalizedSpec}`,
    `src/${normalizedSpec}`,
    ...(fromMod !== "root"
      ? [
          `${fromMod}/include/${normalizedSpec}`,
          `${fromMod}/src/${normalizedSpec}`,
          `${fromMod}/${normalizedSpec}`
        ]
      : [])
  ];

  for (const candidate of directCandidates) {
    if (candidate !== fromRelPath && fileSet.has(candidate)) {
      return candidate;
    }
  }

  const suffix = "/" + normalizedSpec;
  const suffixMatches = cppFiles.filter(
    (candidate) => candidate !== fromRelPath && (candidate === normalizedSpec || candidate.endsWith(suffix))
  );
  if (!suffixMatches.length) return null;
  if (suffixMatches.length === 1) return suffixMatches[0];
  const sameModule = suffixMatches.find((candidate) => deriveModuleId(candidate, declaredModules) === fromMod);
  return sameModule ?? suffixMatches[0];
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

export interface ScanCodeGraphOptions {
  maxFiles?: number;
  cache?: boolean;
  cachePath?: string;
}

export async function scanCodeGraph(
  repoRoot: string,
  options: ScanCodeGraphOptions = {}
): Promise<CodeGraph> {
  return scanCodeGraphWithCache(repoRoot, options);
}

/** Rebuild graph relationships while reusing metadata for unchanged files. */
export async function refreshRepositoryGraphFiles(
  previousGraph: CodeGraph,
  changedRelPaths: readonly string[],
  options?: { useCache?: boolean }
): Promise<CodeGraph> {
  const changedPaths = new Set<string>();
  for (const path of changedRelPaths) {
    const normalized = normalizeGraphRefreshPath(path);
    if (normalized) changedPaths.add(normalized);
  }
  if (!changedPaths.size) return previousGraph;
  if (await realpath(previousGraph.repoRoot) !== previousGraph.repoRoot) return previousGraph;

  const scanOptions = { cache: options?.useCache ?? true };
  if (changedRelPaths.length > 25 || [...changedPaths].some(isGraphConfigPath)) {
    return scanCodeGraph(previousGraph.repoRoot, scanOptions);
  }
  return scanCodeGraphWithCache(previousGraph.repoRoot, scanOptions, changedPaths);
}

async function scanCodeGraphWithCache(
  repoRoot: string,
  options: ScanCodeGraphOptions,
  changedPaths?: ReadonlySet<string>
): Promise<CodeGraph> {
  const startedAt = performance.now();
  const realRoot = await realpath(repoRoot);
  const useCache = options.cache !== false;
  const isDefaultCachePath = !options.cachePath;
  const cachePath = options.cachePath ?? join(realRoot, ".thought-tour", "graph-cache.json");
  const canLoadCache = useCache && (!isDefaultCachePath || await realpath(cachePath).catch(() => undefined) === cachePath);
  const loadedCache = canLoadCache
    ? await loadGraphCache(cachePath, realRoot)
    : { exists: false, entries: {} as Record<string, CachedFileMetadataEntry> };
  const cachedEntries = loadedCache.entries;

  const scan = await scanRepositoryFiles(realRoot, {
    maxFiles: options.maxFiles,
    canReuseFile: useCache
      ? (relPath, language, info) => {
          if (changedPaths?.has(relPath)) return null;
          const cached = cachedEntries[relPath];
          if (
            cached &&
            cached.language === language &&
            cached.mtimeMs === info.mtimeMs &&
            cached.size === info.size &&
            (cached.ino === undefined || cached.ino === info.ino)
          ) {
            return { lineCount: cached.lineCount };
          }
          return null;
        }
      : undefined
  });
  repoRoot = scan.repoRoot;
  const declaredModules = await readGradleIncludedModules(realRoot);
  for (const manifest of scan.manifests) {
    if (manifest.relPath.toLowerCase().endsWith(".csproj")) {
      const dir = posix.dirname(manifest.relPath);
      if (dir && dir !== ".") {
        declaredModules.add(dir);
      }
    }
  }
  const codeFiles = scan.files.filter(
    (f) =>
      f.language !== "json" &&
      f.language !== "markdown" &&
      f.language !== "other" &&
      !GRADLE_MANIFEST_RE.test(f.relPath)
  );
  const targetFiles =
    codeFiles.length > 0
      ? codeFiles
      : scan.files.filter((f) => f.language !== "other" && !GRADLE_MANIFEST_RE.test(f.relPath));
  const fileSet = new Set(targetFiles.map((f) => f.relPath));
  const workspacePkgMap = buildWorkspacePackageMap([...scan.manifests, ...targetFiles]);
  const importConfigs = buildImportConfigs(repoRoot, scan.manifests);
  const goModules = scan.manifests.filter((file) => basename(file.relPath) === "go.mod").flatMap((file) => {
    const module = /^\s*module\s+(?:"([^"]+)"|([^\s]+))/m.exec(file.content);
    return module ? [{ prefix: module[1] ?? module[2], directory: posix.dirname(file.relPath) }] : [];
  }).sort((a, b) => b.prefix.length - a.prefix.length);
  const rustCrates = new Map<string, string>();
  for (const manifest of scan.manifests) {
    if (basename(manifest.relPath) !== "Cargo.toml") continue;
    const pkgBlock = /\[package\][\s\S]*?(?=\n\[|$)/.exec(manifest.content)?.[0] ?? manifest.content;
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(pkgBlock);
    if (!nameMatch) continue;
    const crateIdent = nameMatch[1].trim().replace(/-/g, "_");
    const cargoDir = posix.dirname(manifest.relPath);
    const srcRoot = cargoDir === "." ? "src" : posix.join(cargoDir, "src");
    rustCrates.set(crateIdent, srcRoot);
    const libNameMatch = /\[lib\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(manifest.content);
    if (libNameMatch) {
      rustCrates.set(libNameMatch[1].trim().replace(/-/g, "_"), srcRoot);
    }
  }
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
  const edgeByKey = new Map<string, CodeEdge>();
  const edgeSymbolSets = new Map<string, Set<string>>();
  const metadataByFile = new Map<string, FileMetadata>();
  const resolvedBindingMap = new Map<
    string,
    Map<string, { targetFile: string; importedName: string }>
  >();
  const reexportLinksByFile = new Map<
    string,
    Array<{ targetFile: string; bindings?: NonNullable<FileMetadata["imports"][number]["bindings"]> }>
  >();

  const nextCacheEntries: Record<string, CachedFileMetadataEntry> = {};
  let reusedFiles = 0;
  let reparsedFiles = 0;
  let cacheNeedsWrite = false;

  for (const file of targetFiles) {
    adjacency.set(file.relPath, new Set());
    const cached = useCache ? cachedEntries[file.relPath] : undefined;
    let meta: FileMetadata;

    if (useCache && file.statReused && cached) {
      meta = cached.metadata;
      nextCacheEntries[file.relPath] = cached;
      reusedFiles += 1;
    } else if (useCache) {
      const sha256 = hashContentSha256(file.content);
      if (cached && cached.language === file.language && cached.sha256 === sha256) {
        meta = cached.metadata;
        nextCacheEntries[file.relPath] = {
          mtimeMs: file.mtimeMs ?? cached.mtimeMs,
          size: file.size ?? cached.size,
          ...(file.ino !== undefined ? { ino: file.ino } : cached.ino !== undefined ? { ino: cached.ino } : {}),
          sha256,
          lineCount: file.lineCount,
          language: file.language,
          metadata: meta
        };
        reusedFiles += 1;
        cacheNeedsWrite = true;
      } else {
        meta = extractFileMetadata(file.relPath, file.language, file.content);
        nextCacheEntries[file.relPath] = {
          mtimeMs: file.mtimeMs ?? 0,
          size: file.size ?? Buffer.byteLength(file.content, "utf8"),
          ...(file.ino !== undefined ? { ino: file.ino } : {}),
          sha256,
          lineCount: file.lineCount,
          language: file.language,
          metadata: meta
        };
        reparsedFiles += 1;
        cacheNeedsWrite = true;
      }
    } else {
      meta = extractFileMetadata(file.relPath, file.language, file.content);
      reparsedFiles += 1;
    }

    metadataByFile.set(file.relPath, meta);
  }

  const jvmFqcnMap = new Map<string, string[]>();
  const jvmPackageFiles = new Map<string, string[]>();
  const cppFiles: string[] = [];
  const swiftModuleFiles = new Map<string, string[]>();
  const dartPackageRoots = new Map<string, string>();
  const phpPsr4Prefixes: Array<{ prefix: string; dir: string }> = [];
  const addJvmFqcn = (fqcn: string, relPath: string) => {
    if (!fqcn) return;
    const list = jvmFqcnMap.get(fqcn) ?? [];
    if (!list.includes(relPath)) list.push(relPath);
    jvmFqcnMap.set(fqcn, list);
  };

  for (const manifest of scan.manifests) {
    const base = basename(manifest.relPath).toLowerCase();
    const mDir = posix.dirname(manifest.relPath);
    if (base === "pubspec.yaml") {
      const nameMatch = /^[ \t]*name[ \t]*:[ \t]*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/m.exec(manifest.content);
      if (nameMatch) {
        dartPackageRoots.set(nameMatch[1], mDir === "." ? "lib" : posix.join(mDir, "lib"));
      }
    } else if (base === "composer.json") {
      try {
        const parsed = JSON.parse(manifest.content) as { autoload?: { "psr-4"?: Record<string, string | string[]> } };
        const psr4 = parsed.autoload?.["psr-4"];
        if (psr4 && typeof psr4 === "object") {
          for (const [ns, rawDir] of Object.entries(psr4)) {
            const firstDir = Array.isArray(rawDir) ? rawDir[0] : rawDir;
            if (typeof firstDir !== "string") continue;
            const normPrefix = ns.replace(/\\+/g, ".").replace(/\.$/, "");
            const normDir = mDir === "." ? firstDir.replace(/\/+$/, "") : posix.join(mDir, firstDir.replace(/\/+$/, ""));
            if (normPrefix) phpPsr4Prefixes.push({ prefix: normPrefix, dir: normDir });
          }
        }
      } catch {
        // Ignore malformed composer.json
      }
    }
  }

  for (const file of targetFiles) {
    if (file.language === "c" || file.language === "cpp") {
      cppFiles.push(file.relPath);
      continue;
    }
    if (file.language === "swift") {
      const spmMatch = /(?:^|\/)Sources\/([^/]+)\//i.exec(file.relPath);
      if (spmMatch) {
        const list = swiftModuleFiles.get(spmMatch[1]) ?? [];
        list.push(file.relPath);
        swiftModuleFiles.set(spmMatch[1], list);
      }
      continue;
    }
    if (
      file.language !== "kotlin" &&
      file.language !== "java" &&
      file.language !== "csharp" &&
      file.language !== "php"
    ) {
      continue;
    }
    const meta = metadataByFile.get(file.relPath);
    if (!meta?.packageName) continue;

    const pkgList = jvmPackageFiles.get(meta.packageName) ?? [];
    pkgList.push(file.relPath);
    jvmPackageFiles.set(meta.packageName, pkgList);

    const fileName = basename(file.relPath);
    const stem = fileName.replace(/\.(?:kt|kts|java|cs|php|phtml)$/i, "");
    if (stem) {
      addJvmFqcn(`${meta.packageName}.${stem}`, file.relPath);
      if (file.language === "kotlin") {
        addJvmFqcn(`${meta.packageName}.${stem}Kt`, file.relPath);
      }
    }
    for (const sym of meta.symbols) {
      if (sym.kind !== "method") {
        addJvmFqcn(`${meta.packageName}.${sym.name}`, file.relPath);
      }
    }
  }

  let removedFiles = 0;
  if (useCache) {
    for (const prevPath of Object.keys(cachedEntries)) {
      if (!(prevPath in nextCacheEntries)) {
        removedFiles += 1;
      }
    }
    if (removedFiles > 0) {
      cacheNeedsWrite = true;
    }
    if (!loadedCache.exists || cacheNeedsWrite) {
      await writeGraphCache(cachePath, repoRoot, nextCacheEntries, isDefaultCachePath);
    }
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
      } else if (file.language === "rust") {
        const resolved =
          (imp.fallback ? resolveRustImport(file.relPath, imp.fallback, fileSet, rustCrates) : null) ??
          resolveRustImport(file.relPath, imp.specifier, fileSet, rustCrates);
        targets = resolved ? [resolved] : [];
      } else if (file.language === "c" || file.language === "cpp") {
        const resolved = resolveCCppInclude(file.relPath, imp.specifier, fileSet, cppFiles, declaredModules);
        targets = resolved ? [resolved] : [];
      } else if (file.language === "dart") {
        const spec = imp.specifier;
        let resolved: string | null = null;
        if (spec.startsWith("package:")) {
          const rest = spec.slice("package:".length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx > 0) {
            const pkgName = rest.slice(0, slashIdx);
            const relSub = rest.slice(slashIdx + 1);
            const pkgLibDir = dartPackageRoots.get(pkgName);
            const candidate = pkgLibDir ? posix.normalize(posix.join(pkgLibDir, relSub)) : posix.normalize(posix.join("lib", relSub));
            if (fileSet.has(candidate)) resolved = candidate;
          }
        } else {
          const candidate = posix.normalize(posix.join(posix.dirname(file.relPath), spec));
          if (fileSet.has(candidate)) resolved = candidate;
        }
        targets = resolved ? [resolved] : [];
      } else if (file.language === "ruby") {
        const spec = imp.specifier.replace(/\.rb$/i, "");
        const candidates = spec.startsWith(".")
          ? [posix.normalize(posix.join(posix.dirname(file.relPath), `${spec}.rb`))]
          : [
              posix.normalize(posix.join("lib", `${spec}.rb`)),
              posix.normalize(`${spec}.rb`),
              posix.normalize(posix.join(posix.dirname(file.relPath), `${spec}.rb`))
            ];
        const found = candidates.find((c) => fileSet.has(c));
        targets = found ? [found] : [];
      } else if (file.language === "swift") {
        const modName = imp.specifier.split(".")[0];
        const modFiles = (swiftModuleFiles.get(modName) ?? []).filter((c) => c !== file.relPath);
        targets = modFiles.slice(0, 6);
      } else if (file.language === "php") {
        if (imp.kind === "require") {
          const candidate = posix.normalize(posix.join(posix.dirname(file.relPath), imp.specifier));
          targets = fileSet.has(candidate) ? [candidate] : [];
        } else {
          let resolvedTargets = jvmFqcnMap.get(imp.specifier);
          if (!resolvedTargets?.length) {
            for (const { prefix, dir } of phpPsr4Prefixes) {
              if (imp.specifier.startsWith(`${prefix}.`)) {
                const sub = imp.specifier.slice(prefix.length + 1).replace(/\./g, "/");
                const candidate = posix.normalize(posix.join(dir, `${sub}.php`));
                if (fileSet.has(candidate)) {
                  resolvedTargets = [candidate];
                  break;
                }
              }
            }
          }
          targets = resolvedTargets ?? [];
        }
      } else if (file.language === "kotlin" || file.language === "java" || file.language === "csharp") {
        if (imp.specifier.endsWith(".*")) {
          const pkg = imp.specifier.slice(0, -2);
          const pkgFiles = (jvmPackageFiles.get(pkg) ?? []).filter((candidate) => candidate !== file.relPath);
          const fileMod = deriveModuleId(file.relPath, declaredModules);
          const sortedPkgFiles = [...pkgFiles].sort((a, b) => {
            const aCross = deriveModuleId(a, declaredModules) !== fileMod ? 0 : 1;
            const bCross = deriveModuleId(b, declaredModules) !== fileMod ? 0 : 1;
            return aCross - bCross || a.localeCompare(b);
          });
          targets = sortedPkgFiles.slice(0, 3);
        } else {
          let resolvedTargets = jvmFqcnMap.get(imp.specifier);
          if (!resolvedTargets?.length) {
            const lastDot = imp.specifier.lastIndexOf(".");
            if (lastDot > 0) {
              const parent = imp.specifier.slice(0, lastDot);
              if (parent.includes(".")) {
                resolvedTargets = jvmFqcnMap.get(parent);
              }
            }
          }
          targets = resolvedTargets ?? [];
        }
      } else {
        const resolve = (specifier: string) => resolveImportTarget(file.relPath, specifier, fileSet, workspacePkgMap, file.language, config);
        const resolved = resolve(imp.specifier) ?? (imp.fallback ? resolve(imp.fallback) : null);
        targets = resolved ? [resolved] : [];
      }
      for (const target of targets) {
        if (target === file.relPath) continue;
        adjacency.get(file.relPath)?.add(target);
        const key = `${file.relPath}->${target}`;
        if (!edgeByKey.has(key)) {
          const edge: CodeEdge = { id: key, source: file.relPath, target, kind: imp.kind };
          edgeByKey.set(key, edge);
          edges.push(edge);
        }
        if (imp.bindings?.length) {
          let symSet = edgeSymbolSets.get(key);
          if (!symSet) {
            symSet = new Set();
            edgeSymbolSets.set(key, symSet);
          }
          for (const binding of imp.bindings) {
            if (binding.importedName !== "*" && symSet.size < 8) {
              symSet.add(binding.importedName);
            }
          }
          if (imp.kind === "import" || imp.kind === "require") {
            let localMap = resolvedBindingMap.get(file.relPath);
            if (!localMap) {
              localMap = new Map();
              resolvedBindingMap.set(file.relPath, localMap);
            }
            for (const binding of imp.bindings) {
              if (!localMap.has(binding.localName)) {
                localMap.set(binding.localName, {
                  targetFile: target,
                  importedName: binding.importedName
                });
              }
            }
            if (file.language === "swift" || file.language === "dart" || file.language === "ruby") {
              const targetMeta = metadataByFile.get(target);
              for (const sym of targetMeta?.symbols ?? []) {
                if (!sym.exported || sym.kind === "method") continue;
                if (!localMap.has(sym.name)) {
                  localMap.set(sym.name, { targetFile: target, importedName: sym.name });
                }
              }
            }
          }
        }
        if (imp.kind === "export") {
          const links = reexportLinksByFile.get(file.relPath) ?? [];
          links.push({ targetFile: target, bindings: imp.bindings });
          reexportLinksByFile.set(file.relPath, links);
        }
      }
    }
  }

  for (const [key, symSet] of edgeSymbolSets.entries()) {
    const edge = edgeByKey.get(key);
    if (edge && symSet.size > 0) {
      edge.symbols = [...symSet].slice(0, 8);
    }
  }

  const MAX_SYMBOL_EDGES = 2000;
  const resolveDefiningTarget = (
    startFile: string,
    symbolName: string
  ): { targetFile: string; targetSymbol: string } => {
    const visited = new Set<string>();
    const queue: Array<{ file: string; sym: string; depth: number }> = [
      { file: startFile, sym: symbolName, depth: 0 }
    ];
    while (queue.length > 0) {
      const { file: curFile, sym, depth } = queue.shift()!;
      if (sym === "*") {
        return { targetFile: curFile, targetSymbol: symbolName };
      }
      if (visited.has(curFile)) continue;
      visited.add(curFile);
      const meta = metadataByFile.get(curFile);
      if (
        meta?.symbols.some(
          (s) => s.name === sym || s.name.startsWith(sym + ".")
        )
      ) {
        return { targetFile: curFile, targetSymbol: sym };
      }
      if (depth >= 4) continue;
      for (const link of reexportLinksByFile.get(curFile) ?? []) {
        if (!link.bindings?.length) {
          queue.push({ file: link.targetFile, sym, depth: depth + 1 });
        } else {
          const match = link.bindings.find((b) => b.localName === sym || b.importedName === sym);
          if (match) {
            queue.push({ file: link.targetFile, sym: match.importedName, depth: depth + 1 });
          }
        }
      }
    }
    return { targetFile: startFile, targetSymbol: symbolName };
  };

  const symbolEdges: SymbolReferenceEdge[] = [];
  const seenSymbolEdgeIds = new Set<string>();
  for (const file of targetFiles) {
    const meta = metadataByFile.get(file.relPath);
    const localMap = resolvedBindingMap.get(file.relPath);
    if (!meta?.symbolRefs?.length || !localMap) continue;

    for (const ref of meta.symbolRefs) {
      const binding = localMap.get(ref.localName);
      if (!binding) continue;
      let rawTargetSym =
        binding.importedName === "*" ? ref.memberName : binding.importedName;
      if (binding.importedName !== "*" && ref.memberName) {
        const qualified = `${binding.importedName}.${ref.memberName}`;
        const targetMeta = metadataByFile.get(binding.targetFile);
        if (targetMeta?.symbols.some((s) => s.name === qualified)) {
          rawTargetSym = qualified;
        }
      }
      if (!rawTargetSym) continue;
      const { targetFile, targetSymbol } = resolveDefiningTarget(
        binding.targetFile,
        rawTargetSym
      );
      if (!targetFile || targetFile === file.relPath || !fileSet.has(targetFile)) continue;
      const id = `${file.relPath}:${ref.enclosingSymbol ?? ""}->${targetFile}:${targetSymbol}:${ref.kind}:${ref.line}`;
      if (seenSymbolEdgeIds.has(id)) continue;
      seenSymbolEdgeIds.add(id);
      symbolEdges.push({
        id,
        sourceFile: file.relPath,
        ...(ref.enclosingSymbol ? { sourceSymbol: ref.enclosingSymbol } : {}),
        targetFile,
        targetSymbol,
        kind: ref.kind,
        line: ref.line
      });
      if (symbolEdges.length >= MAX_SYMBOL_EDGES) break;
    }
    if (symbolEdges.length >= MAX_SYMBOL_EDGES) break;
  }
  symbolEdges.sort(
    (a, b) =>
      a.sourceFile.localeCompare(b.sourceFile) ||
      a.line - b.line ||
      a.targetFile.localeCompare(b.targetFile) ||
      a.targetSymbol.localeCompare(b.targetSymbol)
  );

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
      /^(index|main|lib|cli|server|app|extension|program|startup)\./.test(lowerName) ||
      /(?:^|\/)(?:MainActivity|Application)\.(?:kt|java)$/i.test(file.relPath) ||
      /(?:^|\/)main\.(?:c|cc|cpp|cxx)$/i.test(file.relPath) ||
      (inDeg === 0 && outDeg > 0);
    const meta = metadataByFile.get(file.relPath);

    return {
      id: file.relPath,
      label: basename(file.relPath),
      moduleId: deriveModuleId(file.relPath, declaredModules),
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

  const repoName = basename(repoRoot) || repoRoot;
  const blueprint = buildRepoBlueprint({
    repoName,
    nodes,
    edges,
    modules,
    symbolEdges,
    manifests: scan.manifests,
    readme: scan.readme
  });

  const cacheMode: CodeGraphCacheStats["mode"] = !useCache
    ? "disabled"
    : !loadedCache.exists
      ? "cold"
      : reparsedFiles === 0 && removedFiles === 0
        ? "warm-hit"
        : "warm-partial";

  const cacheStats: CodeGraphCacheStats = {
    mode: cacheMode,
    totalParsedFiles: targetFiles.length,
    reusedFiles,
    reparsedFiles,
    removedFiles,
    scanDurationMs: Math.max(0, Math.round(performance.now() - startedAt))
  };

  return {
    repoRoot,
    repoName,
    scannedAt: new Date().toISOString(),
    totalFiles: scan.totalFiles,
    truncated: scan.truncated,
    nodes,
    edges,
    modules,
    entryPoints,
    ...(symbolEdges.length ? { symbolEdges } : {}),
    blueprint,
    cacheStats
  };
}

export interface SymbolReferencesResult {
  definitions: Array<{ file: string; symbol: SymbolInfo }>;
  incoming: SymbolReferenceEdge[];
  outgoing: SymbolReferenceEdge[];
}

export function findSymbolReferences(
  graph: CodeGraph,
  symbolName: string,
  filePath?: string
): SymbolReferencesResult {
  const query = symbolName.trim();
  if (!query) {
    return { definitions: [], incoming: [], outgoing: [] };
  }
  const needleLower = query.toLowerCase();
  const normalizedPrefix = filePath?.replace(/\/+$/, "");
  const matchesPath = (candidate: string) =>
    !normalizedPrefix ||
    candidate === normalizedPrefix ||
    candidate.startsWith(normalizedPrefix + "/");

  const exactDefs: Array<{ file: string; symbol: SymbolInfo }> = [];
  const ciDefs: Array<{ file: string; symbol: SymbolInfo }> = [];
  const fuzzyDefs: Array<{ file: string; symbol: SymbolInfo }> = [];

  for (const node of graph.nodes) {
    if (!matchesPath(node.id)) continue;
    for (const sym of node.symbols) {
      if (sym.name === query || sym.name.endsWith("." + query)) {
        exactDefs.push({ file: node.id, symbol: sym });
      } else if (
        sym.name.toLowerCase() === needleLower ||
        sym.name.toLowerCase().endsWith("." + needleLower)
      ) {
        ciDefs.push({ file: node.id, symbol: sym });
      } else if (sym.name.toLowerCase().includes(needleLower)) {
        fuzzyDefs.push({ file: node.id, symbol: sym });
      }
    }
  }

  const definitions = exactDefs.length ? exactDefs : ciDefs.length ? ciDefs : fuzzyDefs;
  const targetNames = new Set(definitions.map((d) => d.symbol.name));
  if (targetNames.size === 0) targetNames.add(query);
  const symbolMatchesName = (name?: string) => {
    if (!name) return false;
    if (targetNames.has(name) || name === query) return true;
    const lower = name.toLowerCase();
    return lower === needleLower || lower.endsWith("." + needleLower);
  };

  const allSymbolEdges = graph.symbolEdges ?? [];
  const incoming = allSymbolEdges.filter(
    (edge) =>
      symbolMatchesName(edge.targetSymbol) && matchesPath(edge.targetFile)
  );
  const outgoing = allSymbolEdges.filter(
    (edge) =>
      symbolMatchesName(edge.sourceSymbol) && matchesPath(edge.sourceFile)
  );

  return { definitions, incoming, outgoing };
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
