import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { LanguageKind } from "@thought-tour/shared";
import type { FileMetadata } from "./extractors.js";

export const GRAPH_CACHE_VERSION = 1;
export const EXTRACTOR_VERSION = 4;
const MAX_CACHE_FILE_BYTES = 20 * 1024 * 1024;

export interface CachedFileMetadataEntry {
  mtimeMs: number;
  size: number;
  ino?: number;
  sha256: string;
  lineCount: number;
  language: LanguageKind;
  metadata: FileMetadata;
}

export interface GraphCachePayload {
  version: typeof GRAPH_CACHE_VERSION;
  extractorVersion: number;
  repoRoot: string;
  updatedAt: string;
  entries: Record<string, CachedFileMetadataEntry>;
}

/** Computes a hex SHA-256 content digest for incremental cache validation. */
export function hashContentSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isValidEntry(value: unknown): value is CachedFileMetadataEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<CachedFileMetadataEntry>;
  return (
    typeof entry.mtimeMs === "number" &&
    Number.isFinite(entry.mtimeMs) &&
    typeof entry.size === "number" &&
    Number.isFinite(entry.size) &&
    entry.size >= 0 &&
    (entry.ino === undefined || (typeof entry.ino === "number" && Number.isFinite(entry.ino))) &&
    typeof entry.sha256 === "string" &&
    entry.sha256.length === 64 &&
    typeof entry.lineCount === "number" &&
    Number.isFinite(entry.lineCount) &&
    entry.lineCount >= 0 &&
    typeof entry.language === "string" &&
    Boolean(entry.metadata) &&
    typeof entry.metadata === "object" &&
    Array.isArray(entry.metadata.imports) &&
    Array.isArray(entry.metadata.symbols) &&
    (entry.metadata.packageName === undefined || typeof entry.metadata.packageName === "string")
  );
}

/**
 * Safely loads the persisted CodeGraph file metadata cache if present and schema-compatible.
 */
export async function loadGraphCache(
  cachePath: string,
  expectedRepoRoot: string
): Promise<{ exists: boolean; entries: Record<string, CachedFileMetadataEntry> }> {
  try {
    const linkInfo = await lstat(cachePath);
    if (!linkInfo.isFile() || linkInfo.size > MAX_CACHE_FILE_BYTES) {
      return { exists: false, entries: {} };
    }
    const file = await open(cachePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_CACHE_FILE_BYTES) {
        return { exists: false, entries: {} };
      }
      const raw = await file.readFile("utf8");
      const parsed = JSON.parse(raw) as Partial<GraphCachePayload> | null;
      if (
        !parsed ||
        parsed.version !== GRAPH_CACHE_VERSION ||
        parsed.extractorVersion !== EXTRACTOR_VERSION ||
        parsed.repoRoot !== expectedRepoRoot ||
        !parsed.entries ||
        typeof parsed.entries !== "object" ||
        Array.isArray(parsed.entries)
      ) {
        return { exists: false, entries: {} };
      }
      const entries: Record<string, CachedFileMetadataEntry> = {};
      for (const [relPath, entry] of Object.entries(parsed.entries)) {
        if (!relPath || relPath.includes("\0") || !isValidEntry(entry)) continue;
        entries[relPath] = entry;
      }
      return { exists: true, entries };
    } finally {
      await file.close();
    }
  } catch {
    return { exists: false, entries: {} };
  }
}

/**
 * Atomically persists the incremental file metadata cache while guarding symlink traversal.
 */
export async function writeGraphCache(
  cachePath: string,
  repoRoot: string,
  entries: Record<string, CachedFileMetadataEntry>,
  isDefaultRepoPath: boolean
): Promise<void> {
  const cacheDir = dirname(cachePath);
  const temp = join(cacheDir, `.graph-cache-${randomUUID()}.tmp`);
  try {
    if (isDefaultRepoPath) {
      if ((await realpath(repoRoot)) !== repoRoot) return;
      const hiddenDir = join(repoRoot, ".thought-tour");
      try {
        const hiddenStat = await lstat(hiddenDir);
        if (hiddenStat.isSymbolicLink() || !hiddenStat.isDirectory()) return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }

    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const realDir = await realpath(cacheDir);
    if (isDefaultRepoPath) {
      const rel = relative(repoRoot, realDir);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
    }

    const payload: GraphCachePayload = {
      version: GRAPH_CACHE_VERSION,
      extractorVersion: EXTRACTOR_VERSION,
      repoRoot,
      updatedAt: new Date().toISOString(),
      entries
    };
    await writeFile(temp, JSON.stringify(payload) + "\n", { mode: 0o600, flag: "wx" });
    if ((await realpath(cacheDir)) !== realDir) return;
    await rename(temp, cachePath);
  } catch {
    // Degrade silently on read-only or restricted workspaces.
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
