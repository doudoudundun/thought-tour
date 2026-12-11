import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, extname, join, posix, relative, sep } from "node:path";
import { hasSecretPathSegment, type LanguageKind } from "@thought-tour/shared";

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "gradle",
  "captures",
  ".gradle",
  ".idea",
  ".kotlin",
  ".tmp",
  ".agents",
  ".ai",
  ".zcode",
  ".cursor",
  ".codebuddy",
  ".opencode",
  ".workbuddy",
  ".vscode",
  ".github",
  ".cxx",
  ".next",
  ".nuxt",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  ".svelte-kit",
  ".cache",
  "target",
  "obj",
  "cmakefiles",
  ".vs"
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".zstd",
  ".zst",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".vsix",
  ".pyc",
  ".wasm", ".o", ".a", ".class", ".jar", ".7z", ".rar", ".bz2", ".xz",
  ".avif", ".bmp", ".heic", ".tif", ".tiff", ".mp3", ".wav", ".ogg", ".flac",
  ".mp4", ".webm", ".mov", ".avi", ".m4a",
  ".lib", ".pdb", ".obj", ".pch", ".ilk", ".idb", ".suo", ".user"
]);
const SCANNER_SKIPPED_EXTENSIONS = new Set([".svg", ".map", ".lock"]);
const MANIFEST =
  /(?:^|\/)(?:package\.json|go\.mod|Cargo\.toml|Package\.swift|pubspec\.yaml|composer\.json|Gemfile|[tj]sconfig[^/]*\.json|settings\.gradle(?:\.kts)?|build\.gradle(?:\.kts)?|CMakeLists\.txt|Android\.mk|Application\.mk|[^/]+\.csproj|[^/]+\.sln)$/i;
const GRAPH_CONFIG = /^(?:settings\.gradle.*|build\.gradle.*|Cargo\.toml|pyproject\.toml|Package\.swift|pubspec\.yaml|composer\.json|Gemfile)$/i;
const GRADLE_MANIFEST_RE = /(?:^|\/)(?:settings|build)\.gradle(?:\.kts)?$/i;
const AUXILIARY_PATH_RE =
  /(?:^|\/)(?:docs?|scripts?|tools?|figma|samples|examples|demos|benchmarks|fixtures|testdata|__fixtures__|migrations?)(?:\/|$)/i;
const TEST_PATH_RE =
  /(?:^|\/)(?:src\/(?:test|androidTest|unitTest)|tests|__tests__)(?:\/|$)|(?:\.test\.|\.spec\.|Test\.(?:kt|java)$|Tests?\.cs$)/i;
const SRC_MAIN_RE = /(?:^|\/)src\/main\//i;

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 800;
const MAX_README_CHARS = 4096;

export interface ScannedFile {
  relPath: string;
  absPath: string;
  language: LanguageKind;
  content: string;
  lineCount: number;
  depth: number;
  priority: number;
  mtimeMs?: number;
  size?: number;
  ino?: number;
  statReused?: boolean;
}

export interface ScanOptions {
  maxFiles?: number;
  canReuseFile?: (
    relPath: string,
    language: LanguageKind,
    stat: { mtimeMs: number; size: number; ino: number }
  ) => { lineCount: number } | null;
}

export interface ScanResult {
  repoRoot: string;
  totalFiles: number;
  truncated: boolean;
  files: ScannedFile[];
  manifests: ScannedFile[];
  readme?: string;
}

export function detectLanguage(relPath: string): LanguageKind {
  const ext = extname(relPath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".py":
    case ".pyi":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".kt":
    case ".kts":
      return "kotlin";
    case ".java":
      return "java";
    case ".c":
    case ".h":
      return "c";
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".hpp":
    case ".hh":
    case ".hxx":
    case ".inl":
    case ".ipp":
      return "cpp";
    case ".cs":
      return "csharp";
    case ".swift":
      return "swift";
    case ".dart":
      return "dart";
    case ".php":
    case ".phtml":
      return "php";
    case ".rb":
    case ".rake":
    case ".gemspec":
      return "ruby";
    case ".json":
    case ".jsonc":
      return "json";
    case ".md":
    case ".mdx":
      return "markdown";
    case ".css":
      return "css";
    case ".html":
    case ".htm":
      return "html";
    case ".yml":
    case ".yaml":
      return "yaml";
    default:
      return "other";
  }
}

export function isIgnoredDirectory(name: string): boolean {
  return hasSecretPathSegment(name) || IGNORED_DIRS.has(name.toLowerCase());
}

export function hasBinaryFileExtension(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

export { hasSecretPathSegment as isSecretPath };

function skipDirectory(name: string, parent: string): boolean {
  const lower = name.toLowerCase();
  return isIgnoredDirectory(name) || name.startsWith(".") || lower.startsWith("cmake-build")
    || (parent.toLowerCase() === "bin" && (lower === "debug" || lower === "release"));
}

function skipEntry(name: string): boolean {
  return hasSecretPathSegment(name) || name === ".DS_Store" || name === "pnpm-lock.yaml"
    || name === "package-lock.json" || name.startsWith(".tmp");
}

function skipFile(name: string): boolean {
  return hasBinaryFileExtension(name) || SCANNER_SKIPPED_EXTENSIONS.has(extname(name).toLowerCase());
}

export function isGraphConfigPath(path: string): boolean {
  return MANIFEST.test(path) || GRAPH_CONFIG.test(posix.basename(path));
}

export function normalizeGraphRefreshPath(path: string): string | undefined {
  const input = path.replace(/\\/g, "/");
  if (!input || posix.isAbsolute(input) || /[\x00-\x1f:]/.test(input) || hasSecretPathSegment(input)) return undefined;
  const normalized = posix.normalize(input);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.endsWith("/")) return undefined;
  const parts = normalized.split("/");
  const name = parts.pop()!;
  if (parts.some((part, index) => skipEntry(part) || skipDirectory(part, parts[index - 1] ?? ""))
    || skipEntry(name) || skipFile(name)) return undefined;
  return normalized;
}

async function readScanContent(path: string, expected: Stats): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES || info.ino !== expected.ino || info.dev !== expected.dev
      || await realpath(path) !== path) return undefined;
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== expected.size || bytes.subarray(0, offset).includes(0)) return undefined;
    return bytes.toString("utf8", 0, offset);
  } finally {
    await file.close();
  }
}

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function isSourceLanguage(language: LanguageKind): boolean {
  return (
    language === "typescript" ||
    language === "javascript" ||
    language === "python" ||
    language === "go" ||
    language === "rust" ||
    language === "kotlin" ||
    language === "java" ||
    language === "c" ||
    language === "cpp" ||
    language === "csharp" ||
    language === "swift" ||
    language === "dart" ||
    language === "php" ||
    language === "ruby"
  );
}

function isAuxiliaryOrTestPath(relPath: string): { isAux: boolean; isTest: boolean } {
  const isSrcMain = SRC_MAIN_RE.test(relPath);
  return {
    isAux: !isSrcMain && AUXILIARY_PATH_RE.test(relPath),
    isTest: TEST_PATH_RE.test(relPath)
  };
}

function normalizeGradleProjectPath(raw: string): string {
  return raw.replace(/^:+/, "").replace(/:+/g, "/").replace(/^\/+|\/+$/g, "");
}

function findMatchingGradleModule(relPath: string, gradleModules: ReadonlySet<string>): string | undefined {
  if (!gradleModules.size) return undefined;
  let current = posix.dirname(relPath);
  while (current && current !== ".") {
    if (gradleModules.has(current)) return current;
    const next = posix.dirname(current);
    if (next === current) break;
    current = next;
  }
  return undefined;
}

/** Reads `settings.gradle(.kts)` at repo root and returns declared Gradle module directory paths. */
export async function readGradleIncludedModules(repoRoot: string): Promise<Set<string>> {
  const modules = new Set<string>();
  for (const name of ["settings.gradle.kts", "settings.gradle"]) {
    let raw: string;
    try {
      const path = join(repoRoot, name);
      const info = await lstat(path);
      if (!info.isFile() || info.size > MAX_FILE_BYTES || await realpath(path) !== path) continue;
      const content = await readScanContent(path, info);
      if (content === undefined) continue;
      raw = content;
    } catch {
      continue;
    }
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/([^:])\/\/.*$/gm, "$1");

    const dirOverrides = new Map<string, string>();
    const overrideRe =
      /project\s*\(\s*['"](:?[^'"]+)['"]\s*\)\.projectDir\s*=\s*(?:new\s+File|file)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const m of stripped.matchAll(overrideRe)) {
      const normalizedDir = m[2].replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
      const overrideKey = normalizeGradleProjectPath(m[1]);
      if (overrideKey && normalizedDir) {
        dirOverrides.set(overrideKey, normalizedDir);
      }
    }

    const includeRe = /\binclude\s*(?:\(([\s\S]*?)\)|([^\r\n;]+))/g;
    for (const block of stripped.matchAll(includeRe)) {
      const body = block[1] ?? block[2] ?? "";
      for (const proj of body.matchAll(/['"](:?[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)['"]/g)) {
        const key = normalizeGradleProjectPath(proj[1]);
        const mapped = dirOverrides.get(key) ?? key;
        if (mapped) modules.add(mapped);
      }
    }
    if (modules.size > 0) break;
  }
  return modules;
}

function effectiveDepthForPriority(relPath: string, depth: number): number {
  const pkgMatch = /(?:^|\/)src\/main\/(?:java|kotlin)\/(?:com|org|net|io|android|androidx)(?:\/[^/]+){0,3}\/([^/]+)$/i.exec(
    relPath
  );
  if (pkgMatch) {
    const prefixSegments = relPath.split("/").length - 1;
    return Math.max(1, prefixSegments - 4);
  }
  return depth;
}

function scorePriority(
  relPath: string,
  language: LanguageKind,
  depth: number,
  gradleModules: ReadonlySet<string>
): number {
  if (GRADLE_MANIFEST_RE.test(relPath)) {
    return 20 - Math.min(depth, 5) * 2;
  }

  let score = 0;
  if (isSourceLanguage(language)) score += 100;
  else if (language === "json") score += 20;
  else if (language === "markdown") score += 10;

  const lower = relPath.toLowerCase();
  if (/(^|\/)(index|main|lib|cli|server|app|extension|router|routes)\.[a-z]+$/.test(lower)) {
    score += 40;
  }
  if (
    /(?:^|\/)(?:MainActivity|Application|[A-Za-z0-9_]+(?:Activity|Application|Theme|Manager|Controller|Service|Repository|ViewModel|Provider))\.(?:kt|java)$/i.test(
      relPath
    )
  ) {
    score += 25;
  }
  if (/(?:^|\/)(?:Program|Startup)\.cs$/i.test(relPath) || /(?:^|\/)(?:main\.(?:c|cc|cpp|cxx)|jni_onload\.cpp)$/i.test(relPath)) {
    score += 35;
  }
  if (/(?:^|\/)src\/main\//i.test(relPath)) {
    score += 45;
  }

  if (gradleModules.size > 0) {
    if (findMatchingGradleModule(relPath, gradleModules)) {
      score += 60;
    } else {
      score -= 70;
    }
  }

  const { isAux, isTest } = isAuxiliaryOrTestPath(relPath);
  if (isAux) score -= 65;
  if (isTest) score -= 40;

  score -= Math.min(effectiveDepthForPriority(relPath, depth), 5) * 3;
  return score;
}

interface CandidateFile {
  relPath: string;
  absPath: string;
  language: LanguageKind;
  depth: number;
  priority: number;
}

function candidateBucketId(relPath: string, gradleModules: ReadonlySet<string>): string {
  const gradleMatch = findMatchingGradleModule(relPath, gradleModules);
  if (gradleMatch) return gradleMatch;
  const parts = relPath.split("/");
  if (parts.length <= 1) return "root";
  if (
    (parts[0] === "packages" || parts[0] === "apps" || parts[0] === "src" || parts[0] === "services") &&
    parts.length >= 3
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function selectBalancedCandidates(
  candidates: CandidateFile[],
  limit: number,
  gradleModules: ReadonlySet<string>
): CandidateFile[] {
  const byScore = (a: CandidateFile, b: CandidateFile) =>
    b.priority - a.priority || a.relPath.localeCompare(b.relPath);

  if (candidates.length <= limit) {
    return [...candidates].sort(byScore);
  }

  const primary: CandidateFile[] = [];
  const secondary: CandidateFile[] = [];

  for (const item of candidates) {
    const { isAux, isTest } = isAuxiliaryOrTestPath(item.relPath);
    const inGradle = gradleModules.size === 0 || Boolean(findMatchingGradleModule(item.relPath, gradleModules));
    if (isSourceLanguage(item.language) && !GRADLE_MANIFEST_RE.test(item.relPath) && !isAux && !isTest && inGradle) {
      primary.push(item);
    } else {
      secondary.push(item);
    }
  }

  const bucketsMap = new Map<string, CandidateFile[]>();
  for (const item of primary) {
    const bucket = candidateBucketId(item.relPath, gradleModules);
    const list = bucketsMap.get(bucket) ?? [];
    list.push(item);
    bucketsMap.set(bucket, list);
  }

  const buckets = [...bucketsMap.entries()]
    .map(([id, items]) => {
      items.sort(byScore);
      return { id, items, topPriority: items[0].priority };
    })
    .sort((a, b) => b.topPriority - a.topPriority || a.id.localeCompare(b.id));

  const picked: CandidateFile[] = [];
  const leftoverPrimary: CandidateFile[] = [];
  let round = 0;

  while (picked.length < limit) {
    let addedInRound = false;
    for (const bucket of buckets) {
      if (round < bucket.items.length) {
        if (picked.length < limit) {
          picked.push(bucket.items[round]);
          addedInRound = true;
        }
      }
    }
    if (!addedInRound) break;
    round++;
  }

  for (const bucket of buckets) {
    for (let i = round; i < bucket.items.length; i++) {
      leftoverPrimary.push(bucket.items[i]);
    }
  }

  secondary.sort(byScore);
  leftoverPrimary.sort(byScore);

  const chosenIds = new Set(picked.map((item) => item.relPath));
  const tail: CandidateFile[] = [];
  for (const item of [...leftoverPrimary, ...secondary]) {
    if (!chosenIds.has(item.relPath)) {
      tail.push(item);
    }
  }

  // Keep `picked` first for filling `limit`, then preserve remaining candidates so manifests after `limit` are still scanned.
  return [...picked, ...tail];
}

export async function scanRepositoryFiles(
  repoRoot: string,
  maxFilesOrOptions: number | ScanOptions = DEFAULT_MAX_FILES
): Promise<ScanResult> {
  const maxFiles =
    typeof maxFilesOrOptions === "number"
      ? maxFilesOrOptions
      : (maxFilesOrOptions.maxFiles ?? DEFAULT_MAX_FILES);
  const canReuseFile =
    typeof maxFilesOrOptions === "object" && maxFilesOrOptions !== null
      ? maxFilesOrOptions.canReuseFile
      : undefined;

  const candidates: CandidateFile[] = [];
  const rootReadmes: Array<{ absPath: string; relPath: string; rank: number }> = [];
  repoRoot = await realpath(repoRoot);
  const gradleModules = await readGradleIncludedModules(repoRoot);

  function readmeRank(name: string): number {
    const lower = name.toLowerCase();
    if (lower === "readme.md") return 0;
    if (lower === "readme.mdx") return 1;
    if (lower === "readme") return 2;
    if (lower === "readme.txt") return 3;
    return -1;
  }

  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      if (await realpath(dir) !== dir) return;
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 0) throw error;
      return;
    }

    for (const entry of entries) {
      if (skipEntry(entry.name)) continue;
      if (entry.isDirectory()) {
        if (skipDirectory(entry.name, basename(dir))) continue;
        await walk(join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile() || skipFile(entry.name)) continue;

      const absPath = join(dir, entry.name);

      const relPath = toPosixPath(relative(repoRoot, absPath));
      if (depth === 0) {
        const rank = readmeRank(entry.name);
        if (rank >= 0) {
          rootReadmes.push({ absPath, relPath, rank });
        }
      }
      const language = detectLanguage(relPath);
      if (!isSourceLanguage(language) && !MANIFEST.test(relPath) && language !== "markdown") {
        continue;
      }

      candidates.push({
        relPath,
        absPath,
        language,
        depth,
        priority: scorePriority(relPath, language, depth, gradleModules)
      });
    }
  }

  await walk(repoRoot, 0);

  const totalFiles = candidates.length;
  const limit = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : DEFAULT_MAX_FILES;
  const truncated = candidates.length > limit;
  const selected = selectBalancedCandidates(candidates, limit, gradleModules);

  const files: ScannedFile[] = [];
  const manifests: ScannedFile[] = [];
  const readByPath = new Map<string, string>();
  const rootReadmePaths = new Set(rootReadmes.map((item) => item.relPath));
  for (const candidate of selected) {
    const manifest = MANIFEST.test(candidate.relPath);
    const isRootReadme = rootReadmePaths.has(candidate.relPath);
    if (files.length >= limit && !manifest) continue;
    try {
      const info = await lstat(candidate.absPath);
      if (!info.isFile() || info.size > MAX_FILE_BYTES || await realpath(candidate.absPath) !== candidate.absPath) {
        continue;
      }
      if (!manifest && !isRootReadme && canReuseFile && files.length < limit) {
        const reused = canReuseFile(candidate.relPath, candidate.language, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          ino: info.ino
        });
        if (reused) {
          files.push({
            ...candidate,
            content: "",
            lineCount: reused.lineCount,
            mtimeMs: info.mtimeMs,
            size: info.size,
            ino: info.ino,
            statReused: true
          });
          continue;
        }
      }
      const content = await readScanContent(candidate.absPath, info);
      if (content === undefined) continue;
      readByPath.set(candidate.relPath, content);
      const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
      const file: ScannedFile = {
        ...candidate,
        content,
        lineCount,
        mtimeMs: info.mtimeMs,
        size: info.size,
        ino: info.ino
      };
      if (manifest) manifests.push(file);
      if (files.length < limit) files.push(file);
    } catch {
      // Skip unreadable files
    }
  }

  let readme: string | undefined;
  rootReadmes.sort((a, b) => a.rank - b.rank || a.relPath.localeCompare(b.relPath));
  for (const item of rootReadmes) {
    const cached = readByPath.get(item.relPath);
    if (cached !== undefined) {
      readme = cached.slice(0, MAX_README_CHARS);
      break;
    }
    try {
      const info = await lstat(item.absPath);
      if (!info.isFile() || info.size > MAX_FILE_BYTES || await realpath(item.absPath) !== item.absPath) continue;
      const content = await readScanContent(item.absPath, info);
      if (content === undefined) continue;
      readme = content.slice(0, MAX_README_CHARS);
      break;
    } catch {
      // Ignore unreadable README
    }
  }

  return {
    repoRoot,
    totalFiles,
    truncated,
    files,
    manifests,
    ...(readme !== undefined ? { readme } : {})
  };
}
