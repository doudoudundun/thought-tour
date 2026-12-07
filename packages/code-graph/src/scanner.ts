import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import type { LanguageKind } from "@thought-tour/shared";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".dsh",
  ".ssh",
  ".aws",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  ".thought-tour",
  ".svelte-kit",
  ".cache",
  "target"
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
  ".mp4", ".webm", ".mov", ".avi", ".m4a"
]);
const SCANNER_SKIPPED_EXTENSIONS = new Set([".svg", ".map", ".lock"]);
const MANIFEST = /(?:^|\/)(?:package\.json|go\.mod|[tj]sconfig[^/]*\.json)$/;

const MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 500;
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
  return IGNORED_DIRS.has(name.toLowerCase());
}

export function hasBinaryFileExtension(path: string): boolean {
  return BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function isSourceLanguage(language: LanguageKind): boolean {
  return (
    language === "typescript" ||
    language === "javascript" ||
    language === "python" ||
    language === "go"
  );
}

function scorePriority(relPath: string, language: LanguageKind, depth: number): number {
  let score = 0;
  if (isSourceLanguage(language)) score += 100;
  else if (language === "json") score += 20;
  else if (language === "markdown") score += 10;

  const lower = relPath.toLowerCase();
  if (
    /(^|\/)(index|main|cli|server|app|extension|router|routes)\.[a-z]+$/.test(lower)
  ) {
    score += 40;
  }
  if (/(\.test\.|\.spec\.|__tests__)/.test(lower)) {
    score -= 25;
  }
  score -= depth * 4;
  return score;
}

interface CandidateFile {
  relPath: string;
  absPath: string;
  language: LanguageKind;
  depth: number;
  priority: number;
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
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 0) throw error;
      return;
    }

    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name === "pnpm-lock.yaml" || entry.name === "package-lock.json") {
        continue;
      }
      if (entry.isDirectory()) {
        if (isIgnoredDirectory(entry.name) || entry.name.startsWith(".git")) {
          continue;
        }
        await walk(join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }

      const absPath = join(dir, entry.name);
      if (hasBinaryFileExtension(entry.name) || SCANNER_SKIPPED_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        continue;
      }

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
        priority: scorePriority(relPath, language, depth)
      });
    }
  }

  await walk(repoRoot, 0);

  const totalFiles = candidates.length;
  const limit = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : DEFAULT_MAX_FILES;
  const truncated = candidates.length > limit;
  const selected = candidates.sort((a, b) => b.priority - a.priority || a.relPath.localeCompare(b.relPath));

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
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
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
      const content = await readFile(candidate.absPath, "utf8");
      if (content.includes("\u0000")) {
        continue;
      }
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
      if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
      const content = await readFile(item.absPath, "utf8");
      if (content.includes("\u0000")) continue;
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
