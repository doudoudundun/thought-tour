import { describe, expect, it, vi } from "vitest";
import type { FileContentResponse } from "@thought-tour/shared";
import { buildFileCacheKey, FileContentCache } from "./fileCache.js";

function makeFile(relPath: string, content = "export const x = 1;\n"): FileContentResponse {
  return {
    relPath,
    absPath: `/repo/${relPath}`,
    language: "typescript",
    content,
    totalLines: content.split("\n").length
  };
}

describe("FileContentCache", () => {
  it("evicts least recently used entries and refreshes recency on get", () => {
    const cache = new FileContentCache(2);
    const k1 = buildFileCacheKey({ repoRoot: "/repo", scannedAt: "t1", relPath: "a.ts" });
    const k2 = buildFileCacheKey({ repoRoot: "/repo", scannedAt: "t1", relPath: "b.ts" });
    const k3 = buildFileCacheKey({ repoRoot: "/repo", scannedAt: "t1", relPath: "c.ts" });

    cache.set(k1, { repoRoot: "/repo", scannedAt: "t1", relPath: "a.ts" }, makeFile("a.ts"));
    cache.set(k2, { repoRoot: "/repo", scannedAt: "t1", relPath: "b.ts" }, makeFile("b.ts"));
    // Touch a.ts so b.ts becomes oldest
    expect(cache.get(k1)?.relPath).toBe("a.ts");

    cache.set(k3, { repoRoot: "/repo", scannedAt: "t1", relPath: "c.ts" }, makeFile("c.ts"));
    expect(cache.has(k1)).toBe(true);
    expect(cache.has(k2)).toBe(false);
    expect(cache.has(k3)).toBe(true);
  });

  it("deduplicates concurrent in-flight fetches and recovers cleanly on error", async () => {
    const cache = new FileContentCache(8);
    const parts = { repoRoot: "/repo", scannedAt: "t1", relPath: "src/app.ts" };
    const key = buildFileCacheKey(parts);
    let resolveFetch!: (val: FileContentResponse) => void;
    const loader = vi.fn(
      () =>
        new Promise<FileContentResponse>((resolve) => {
          resolveFetch = resolve;
        })
    );

    const p1 = cache.fetchOrGet(key, parts, loader);
    const p2 = cache.fetchOrGet(key, parts, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    resolveFetch(makeFile("src/app.ts"));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.relPath).toBe("src/app.ts");
    expect(r2).toBe(r1);

    // Subsequent call serves synchronously from cache without calling loader
    const r3 = await cache.fetchOrGet(key, parts, loader);
    expect(r3).toBe(r1);
    expect(loader).toHaveBeenCalledTimes(1);

    // Failed fetch does not poison pending map
    const badParts = { repoRoot: "/repo", scannedAt: "t1", relPath: "missing.ts" };
    const badKey = buildFileCacheKey(badParts);
    await expect(
      cache.fetchOrGet(badKey, badParts, () => Promise.reject(new Error("404")))
    ).rejects.toThrow("404");
    expect(cache.has(badKey)).toBe(false);
  });

  it("invalidates edited paths and prunes stale repo/scan versions", () => {
    const cache = new FileContentCache(8);
    const aParts = { repoRoot: "/repo", scannedAt: "t1", relPath: "a.ts" };
    const bParts = { repoRoot: "/repo", scannedAt: "t1", relPath: "b.ts" };
    const cParts = { repoRoot: "/repo", scannedAt: "t2", relPath: "c.ts" };
    cache.set(buildFileCacheKey(aParts), aParts, makeFile("a.ts"));
    cache.set(buildFileCacheKey(bParts), bParts, makeFile("b.ts"));
    cache.set(buildFileCacheKey(cParts), cParts, makeFile("c.ts"));

    cache.invalidatePath("a.ts", "/repo");
    expect(cache.has(buildFileCacheKey(aParts))).toBe(false);
    expect(cache.has(buildFileCacheKey(bParts))).toBe(true);

    cache.pruneStaleRepo("/repo", "t2");
    expect(cache.has(buildFileCacheKey(bParts))).toBe(false);
    expect(cache.has(buildFileCacheKey(cParts))).toBe(true);
  });

  it("keeps an older generation from repopulating the cache or removing a new in-flight request", async () => {
    const cache = new FileContentCache();
    const parts = { repoRoot: "/repo", scannedAt: "t1", relPath: "a.ts" };
    const key = buildFileCacheKey(parts);
    let resolveOld!: (file: FileContentResponse) => void;
    let resolveNew!: (file: FileContentResponse) => void;
    const oldRequest = cache.fetchOrGet(key, parts, () => new Promise((resolve) => { resolveOld = resolve; }));
    cache.clear();
    const newRequest = cache.fetchOrGet(key, parts, () => new Promise((resolve) => { resolveNew = resolve; }));
    resolveOld(makeFile("a.ts", "old"));
    await oldRequest;
    expect(cache.has(key)).toBe(false);
    expect(cache.fetchOrGet(key, parts, () => Promise.reject(new Error("unexpected fetch")))).toBe(newRequest);

    const currentFile = makeFile("a.ts", "new");
    resolveNew(currentFile);
    await newRequest;
    expect(cache.get(key)).toBe(currentFile);
  });
});
