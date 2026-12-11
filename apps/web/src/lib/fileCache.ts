import type { FileContentResponse } from "@thought-tour/shared";

export interface FileCacheKeyParts {
  repoRoot: string;
  scannedAt: string;
  relPath: string;
  refreshToken?: string | null;
}

export function buildFileCacheKey(parts: FileCacheKeyParts): string {
  return JSON.stringify([
    parts.repoRoot,
    parts.scannedAt,
    parts.relPath,
    parts.refreshToken ?? null
  ]);
}

interface CacheEntry {
  relPath: string;
  repoRoot: string;
  scannedAt: string;
  value: FileContentResponse;
}

/**
 * Bounded LRU cache for workspace file reads with in-flight request deduplication.
 * Enables 0ms cross-file step switches and background adjacent-step prefetching.
 */
export class FileContentCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<FileContentResponse>>();
  private generation = 0;

  constructor(maxEntries = 36) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): FileContentResponse | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, parts: FileCacheKeyParts, value: FileContentResponse): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, {
      relPath: parts.relPath,
      repoRoot: parts.repoRoot,
      scannedAt: parts.scannedAt,
      value
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  fetchOrGet(
    key: string,
    parts: FileCacheKeyParts,
    loader: () => Promise<FileContentResponse>
  ): Promise<FileContentResponse> {
    const cached = this.get(key);
    if (cached) return Promise.resolve(cached);

    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const generation = this.generation;
    const promise = loader()
      .then((res) => {
        if (generation === this.generation) this.set(key, parts, res);
        return res;
      })
      .finally(() => {
        if (generation === this.generation) this.pending.delete(key);
      });
    this.pending.set(key, promise);
    return promise;
  }

  invalidatePath(relPath: string, repoRoot?: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.relPath === relPath && (!repoRoot || entry.repoRoot === repoRoot)) {
        this.entries.delete(key);
      }
    }
  }

  pruneStaleRepo(activeRepoRoot: string, activeScannedAt: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.repoRoot !== activeRepoRoot || entry.scannedAt !== activeScannedAt) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.pending.clear();
  }
}
