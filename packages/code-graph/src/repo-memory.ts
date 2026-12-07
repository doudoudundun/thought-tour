import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
  CodeGraph,
  RepoMemoryAnchor,
  RepoMemoryEntry,
  RepoMemoryKind,
  RepoMemorySnapshot,
  RepoMemoryStaleReason,
  RepoMemoryValidationResult,
  TourSession
} from "@thought-tour/shared";
import { hashContentSha256 } from "./graph-cache.js";

export const REPO_MEMORY_VERSION = 1 as const;
const MAX_MEMORY_BYTES = 2 * 1024 * 1024;
const MAX_ANCHOR_FILE_BYTES = 512 * 1024;
const MAX_MEMORY_ENTRIES = 80;
const SECRET_COMPONENT =
  /^(?:\.git|\.dsh|\.thought-tour|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.credentials(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;

export interface RepoMemoryIoOptions {
  memoryPath?: string;
}

export interface UpsertRepoMemoryInput {
  kind: RepoMemoryKind;
  moduleId?: string;
  claim: string;
  detail?: string;
  anchors: RepoMemoryAnchor[];
  confidence: number;
  sourceSessionId?: string;
  sourceStepIndex?: number;
}

export interface UpsertRepoMemoryResult {
  added: number;
  updated: number;
  prunedStale: number;
  totalActive: number;
  entries: RepoMemoryEntry[];
}

export interface RecallRepoMemoryResult extends RepoMemoryValidationResult {
  matched: RepoMemoryEntry[];
}

function defaultMemoryPath(repoRoot: string): string {
  return join(repoRoot, ".thought-tour", "repo-memory.json");
}

function resolveMemoryPath(repoRoot: string, options?: RepoMemoryIoOptions): {
  memoryPath: string;
  isDefaultRepoPath: boolean;
} {
  if (options?.memoryPath) {
    return { memoryPath: options.memoryPath, isDefaultRepoPath: false };
  }
  return { memoryPath: defaultMemoryPath(repoRoot), isDefaultRepoPath: true };
}

function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\") || isAbsolute(relPath) || /^[a-z]:/i.test(relPath)) {
    return false;
  }
  const parts = relPath.split("/");
  return parts.every((part) => Boolean(part) && part !== "." && part !== ".." && !SECRET_COMPONENT.test(part));
}

function insideRoot(realRoot: string, targetPath: string): boolean {
  const rel = relative(realRoot, targetPath);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/**
 * Safely hashes a single repository-relative text file (`O_NOFOLLOW`, inside `realRoot`).
 * Returns `null` if missing, escaped via symlink, binary/secret, or oversized.
 */
export async function hashAnchorFile(realRoot: string, relPath: string): Promise<string | null> {
  if (!isSafeRepoRelativePath(relPath)) return null;
  const candidate = join(realRoot, ...relPath.split("/"));
  try {
    const absPath = await realpath(candidate);
    if (!insideRoot(realRoot, absPath)) return null;
    const verifiedRel = relative(realRoot, absPath).split(sep).join("/");
    if (!isSafeRepoRelativePath(verifiedRel)) return null;

    const file = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_ANCHOR_FILE_BYTES) return null;
      const diskStat = await stat(absPath);
      if (diskStat.ino !== info.ino || diskStat.dev !== info.dev) return null;

      const bytes = Buffer.allocUnsafe(info.size);
      let offset = 0;
      while (offset < info.size) {
        const { bytesRead } = await file.read(bytes, offset, info.size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const slice = bytes.subarray(0, offset);
      if (slice.includes(0)) return null;
      const text = slice.toString("utf8");
      return hashContentSha256(text);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

function isValidAnchor(value: unknown): value is RepoMemoryAnchor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const a = value as Partial<RepoMemoryAnchor>;
  return (
    typeof a.file === "string" &&
    isSafeRepoRelativePath(a.file) &&
    typeof a.sha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(a.sha256) &&
    (a.symbols === undefined ||
      (Array.isArray(a.symbols) && a.symbols.every((s) => typeof s === "string" && s.length > 0)))
  );
}

function isValidEntry(value: unknown): value is RepoMemoryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Partial<RepoMemoryEntry>;
  const validKind =
    e.kind === "invariant" ||
    e.kind === "pitfall" ||
    e.kind === "hub_role" ||
    e.kind === "refuted_hypothesis";
  return (
    typeof e.id === "string" &&
    e.id.length > 0 &&
    validKind &&
    typeof e.claim === "string" &&
    e.claim.trim().length > 0 &&
    Array.isArray(e.anchors) &&
    e.anchors.length > 0 &&
    e.anchors.every(isValidAnchor) &&
    typeof e.confidence === "number" &&
    Number.isFinite(e.confidence) &&
    typeof e.hitCount === "number" &&
    Number.isFinite(e.hitCount) &&
    typeof e.createdAt === "string" &&
    typeof e.updatedAt === "string"
  );
}

/** Loads persisted repository episodic memories from `.thought-tour/repo-memory.json` (or `memoryPath`). */
export async function loadRepoMemory(
  repoRoot: string,
  options?: RepoMemoryIoOptions
): Promise<RepoMemoryEntry[]> {
  let realRoot: string;
  try {
    realRoot = await realpath(repoRoot);
  } catch {
    return [];
  }
  const { memoryPath } = resolveMemoryPath(realRoot, options);
  try {
    const linkInfo = await lstat(memoryPath);
    if (!linkInfo.isFile() || linkInfo.isSymbolicLink() || linkInfo.size > MAX_MEMORY_BYTES) {
      return [];
    }
    const file = await open(memoryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_MEMORY_BYTES) return [];
      const raw = await file.readFile("utf8");
      const parsed = JSON.parse(raw) as Partial<RepoMemorySnapshot> | null;
      if (
        !parsed ||
        parsed.version !== REPO_MEMORY_VERSION ||
        parsed.repoRoot !== realRoot ||
        !Array.isArray(parsed.entries)
      ) {
        return [];
      }
      return parsed.entries.filter(isValidEntry);
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}

/** Atomically saves repository episodic memories with `O_NOFOLLOW` symlink guards. */
export async function saveRepoMemory(
  repoRoot: string,
  entries: readonly RepoMemoryEntry[],
  options?: RepoMemoryIoOptions
): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await realpath(repoRoot);
  } catch {
    return;
  }
  const { memoryPath, isDefaultRepoPath } = resolveMemoryPath(realRoot, options);
  const dir = dirname(memoryPath);
  const temp = join(dir, `.repo-memory-${randomUUID()}.tmp`);

  try {
    if (isDefaultRepoPath) {
      if ((await realpath(repoRoot)) !== realRoot) return;
      const hiddenDir = join(realRoot, ".thought-tour");
      try {
        const hiddenStat = await lstat(hiddenDir);
        if (hiddenStat.isSymbolicLink() || !hiddenStat.isDirectory()) return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }

    await mkdir(dir, { recursive: true, mode: 0o700 });
    const realDir = await realpath(dir);
    if (isDefaultRepoPath && !insideRoot(realRoot, realDir)) return;

    const payload: RepoMemorySnapshot = {
      version: REPO_MEMORY_VERSION,
      repoRoot: realRoot,
      updatedAt: new Date().toISOString(),
      entries: [...entries]
    };
    await writeFile(temp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if ((await realpath(dir)) !== realDir) return;
    await rename(temp, memoryPath);
  } catch {
    // Graceful no-op on read-only workspaces.
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * Validates every memory entry against current file SHA-256 hashes on disk and
 * optionally against the live AST symbol table in `graph`.
 */
export async function validateRepoMemories(
  repoRoot: string,
  entries: readonly RepoMemoryEntry[],
  options?: { graph?: CodeGraph | null }
): Promise<RepoMemoryValidationResult> {
  const checkedAt = new Date().toISOString();
  let realRoot: string;
  try {
    realRoot = await realpath(repoRoot);
  } catch {
    return {
      active: [],
      stale: entries.map((entry) => ({
        entry,
        reason: "deleted" as RepoMemoryStaleReason,
        anchorFile: entry.anchors[0]?.file ?? "",
        detail: "Repository root is unavailable"
      })),
      checkedAt
    };
  }

  const hashCache = new Map<string, string | null>();
  const getHash = async (relPath: string): Promise<string | null> => {
    if (hashCache.has(relPath)) return hashCache.get(relPath)!;
    const h = await hashAnchorFile(realRoot, relPath);
    hashCache.set(relPath, h);
    return h;
  };

  const nodeByFile = options?.graph
    ? new Map(options.graph.nodes.map((node) => [node.id, node]))
    : undefined;

  const active: RepoMemoryEntry[] = [];
  const stale: RepoMemoryValidationResult["stale"] = [];

  for (const entry of entries) {
    let invalid:
      | { reason: RepoMemoryStaleReason; anchorFile: string; detail: string }
      | undefined;

    for (const anchor of entry.anchors) {
      const diskHash = await getHash(anchor.file);
      if (!diskHash) {
        invalid = {
          reason: "deleted",
          anchorFile: anchor.file,
          detail: `Anchored file "${anchor.file}" was deleted or moved.`
        };
        break;
      }
      if (diskHash !== anchor.sha256) {
        invalid = {
          reason: "modified",
          anchorFile: anchor.file,
          detail: `Anchored file "${anchor.file}" content SHA-256 changed.`
        };
        break;
      }
      if (anchor.symbols?.length && nodeByFile) {
        const node = nodeByFile.get(anchor.file);
        if (node) {
          const present = new Set(node.symbols.map((s) => s.name));
          const missing = anchor.symbols.find((sym) => !present.has(sym));
          if (missing) {
            invalid = {
              reason: "missing_symbol",
              anchorFile: anchor.file,
              detail: `Anchored symbol "${missing}" no longer exists in "${anchor.file}".`
            };
            break;
          }
        }
      }
    }

    if (invalid) {
      stale.push({ entry, ...invalid });
    } else {
      active.push(entry);
    }
  }

  return { active, stale, checkedAt };
}

function dedupKey(kind: RepoMemoryKind, claim: string, anchors: readonly RepoMemoryAnchor[]): string {
  const normClaim = claim.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 140);
  const files = [...new Set(anchors.map((a) => a.file))].sort().join(",");
  return `${kind}::${files}::${normClaim}`;
}

function entryIdFor(key: string): string {
  return "mem-" + createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function sortAndCapEntries(entries: RepoMemoryEntry[]): RepoMemoryEntry[] {
  return [...entries]
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        b.hitCount - a.hitCount ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    )
    .slice(0, MAX_MEMORY_ENTRIES);
}

/**
 * Merges incoming memories into `.thought-tour/repo-memory.json`, automatically pruning stale entries
 * and deduplicating repeated findings with hitCount reinforcement.
 */
export async function upsertRepoMemories(
  repoRoot: string,
  incoming: readonly UpsertRepoMemoryInput[],
  options?: RepoMemoryIoOptions & { graph?: CodeGraph | null; pruneStale?: boolean }
): Promise<UpsertRepoMemoryResult> {
  const existing = await loadRepoMemory(repoRoot, options);
  const validation = await validateRepoMemories(repoRoot, existing, { graph: options?.graph });
  const pruneStale = options?.pruneStale !== false;
  const baseEntries = pruneStale ? validation.active : existing;
  const prunedStale = pruneStale ? validation.stale.length : 0;

  const byKey = new Map<string, RepoMemoryEntry>();
  for (const entry of baseEntries) {
    byKey.set(dedupKey(entry.kind, entry.claim, entry.anchors), { ...entry });
  }

  const now = new Date().toISOString();
  let added = 0;
  let updated = 0;

  for (const item of incoming) {
    const claim = item.claim.replace(/\s+/g, " ").trim().slice(0, 320);
    if (!claim || !item.anchors.length || !item.anchors.every(isValidAnchor)) continue;
    const key = dedupKey(item.kind, claim, item.anchors);
    const existingEntry = byKey.get(key);

    if (existingEntry) {
      const mergedAnchors = new Map<string, RepoMemoryAnchor>();
      for (const a of existingEntry.anchors) mergedAnchors.set(a.file, a);
      for (const a of item.anchors) {
        const prev = mergedAnchors.get(a.file);
        const symbols = [...new Set([...(prev?.symbols ?? []), ...(a.symbols ?? [])])].slice(0, 8);
        mergedAnchors.set(a.file, {
          file: a.file,
          sha256: a.sha256,
          ...(symbols.length ? { symbols } : {})
        });
      }
      byKey.set(key, {
        ...existingEntry,
        detail: item.detail?.trim() || existingEntry.detail,
        moduleId: item.moduleId ?? existingEntry.moduleId,
        anchors: [...mergedAnchors.values()],
        confidence: Math.max(existingEntry.confidence, Math.min(1, Math.max(0.1, item.confidence))),
        hitCount: existingEntry.hitCount + 1,
        sourceSessionId: item.sourceSessionId ?? existingEntry.sourceSessionId,
        sourceStepIndex: item.sourceStepIndex ?? existingEntry.sourceStepIndex,
        updatedAt: now
      });
      updated += 1;
    } else {
      byKey.set(key, {
        id: entryIdFor(key),
        kind: item.kind,
        ...(item.moduleId ? { moduleId: item.moduleId } : {}),
        claim,
        ...(item.detail?.trim() ? { detail: item.detail.trim().slice(0, 500) } : {}),
        anchors: item.anchors,
        confidence: Math.min(1, Math.max(0.1, item.confidence)),
        hitCount: 1,
        ...(item.sourceSessionId ? { sourceSessionId: item.sourceSessionId } : {}),
        ...(item.sourceStepIndex !== undefined ? { sourceStepIndex: item.sourceStepIndex } : {}),
        createdAt: now,
        updatedAt: now
      });
      added += 1;
    }
  }

  const finalEntries = sortAndCapEntries([...byKey.values()]);
  if (added > 0 || updated > 0 || prunedStale > 0) {
    await saveRepoMemory(repoRoot, finalEntries, options);
  }

  return {
    added,
    updated,
    prunedStale,
    totalActive: finalEntries.length,
    entries: finalEntries
  };
}

/** Deletes a single persisted memory entry by ID. */
export async function deleteRepoMemoryEntry(
  repoRoot: string,
  id: string,
  options?: RepoMemoryIoOptions
): Promise<boolean> {
  const existing = await loadRepoMemory(repoRoot, options);
  const next = existing.filter((e) => e.id !== id);
  if (next.length === existing.length) return false;
  await saveRepoMemory(repoRoot, next, options);
  return true;
}

/**
 * Distills verified invariants, pitfalls, hub roles, and refuted hypotheses from a completed
 * or analyzed session into hash-anchored persistent repository memory.
 */
export async function distillMemoriesFromSession(
  repoRoot: string,
  session: Pick<TourSession, "id" | "steps" | "dossier">,
  graph: CodeGraph | null,
  options?: RepoMemoryIoOptions
): Promise<UpsertRepoMemoryResult> {
  let realRoot: string;
  try {
    realRoot = await realpath(repoRoot);
  } catch {
    return { added: 0, updated: 0, prunedStale: 0, totalActive: 0, entries: [] };
  }

  const nodeByFile = new Map(graph?.nodes.map((n) => [n.id, n]) ?? []);
  const hashMemo = new Map<string, string | null>();
  const getHash = async (relPath: string): Promise<string | null> => {
    if (hashMemo.has(relPath)) return hashMemo.get(relPath)!;
    const h = await hashAnchorFile(realRoot, relPath);
    hashMemo.set(relPath, h);
    return h;
  };

  const buildAnchors = async (
    files: readonly string[],
    preferredSymbol?: string
  ): Promise<RepoMemoryAnchor[]> => {
    const anchors: RepoMemoryAnchor[] = [];
    for (const file of [...new Set(files)].slice(0, 3)) {
      const sha256 = await getHash(file);
      if (!sha256) continue;
      const node = nodeByFile.get(file);
      const validSymbols = new Set(node?.symbols.map((s) => s.name) ?? []);
      const symbols: string[] = [];
      if (preferredSymbol && (!node || validSymbols.has(preferredSymbol))) {
        symbols.push(preferredSymbol);
      } else if (node) {
        const exported = node.symbols.filter((s) => s.exported).slice(0, 2).map((s) => s.name);
        symbols.push(...exported);
      }
      anchors.push({
        file,
        sha256,
        ...(symbols.length ? { symbols } : {})
      });
    }
    return anchors;
  };

  const candidates: UpsertRepoMemoryInput[] = [];

  for (const hyp of session.dossier?.hypotheses ?? []) {
    if (hyp.status !== "confirmed" && hyp.status !== "refuted") continue;
    const stepIndices = [
      ...hyp.evidenceSteps,
      ...(hyp.pivotStep !== undefined ? [hyp.pivotStep] : [])
    ];
    const files: string[] = [];
    for (const idx of stepIndices) {
      const st = session.steps[idx];
      if (!st) continue;
      if (st.primaryFile) files.push(st.primaryFile);
      files.push(...st.targetFiles.slice(0, 2));
    }
    const anchors = await buildAnchors(files);
    if (!anchors.length) continue;
    candidates.push({
      kind: hyp.status === "confirmed" ? "invariant" : "refuted_hypothesis",
      moduleId: nodeByFile.get(anchors[0].file)?.moduleId,
      claim: hyp.claim,
      detail: hyp.detail,
      anchors,
      confidence: hyp.status === "confirmed" ? 0.92 : 0.85,
      sourceSessionId: session.id,
      sourceStepIndex: hyp.evidenceSteps[0]
    });
  }

  for (const step of session.steps) {
    if (!step.primaryFile || !step.narrator.pitfalls?.length) continue;
    if (step.narrator.grounding?.status === "flagged") continue;
    const anchors = await buildAnchors([step.primaryFile], step.focusRange?.symbolName);
    if (!anchors.length) continue;
    const confidence =
      step.narrator.grounding?.status === "verified" || step.narrator.grounding?.status === "repaired"
        ? 0.88
        : 0.74;
    for (const pitfall of step.narrator.pitfalls.slice(0, 2)) {
      candidates.push({
        kind: "pitfall",
        moduleId: nodeByFile.get(step.primaryFile)?.moduleId,
        claim: pitfall,
        detail: `${step.primaryFile}: ${step.narrator.title}`,
        anchors,
        confidence,
        sourceSessionId: session.id,
        sourceStepIndex: step.index
      });
    }
  }

  for (const kf of session.dossier?.keyFiles ?? []) {
    const node = nodeByFile.get(kf.file);
    if (!node || node.inDegree < 2) continue;
    const anchors = await buildAnchors([kf.file]);
    if (!anchors.length) continue;
    candidates.push({
      kind: "hub_role",
      moduleId: node.moduleId,
      claim: `${kf.file}: ${kf.role}`,
      anchors,
      confidence: 0.78,
      sourceSessionId: session.id
    });
  }

  return upsertRepoMemories(repoRoot, candidates, { ...options, graph });
}

function tokenizeQuery(raw: string): string[] {
  return [...new Set(raw.toLowerCase().split(/[^a-z0-9_/\-.]+/i).filter((t) => t.length >= 2))];
}

const KIND_PRIORITY: Record<RepoMemoryKind, number> = {
  invariant: 1.0,
  pitfall: 0.95,
  refuted_hypothesis: 0.85,
  hub_role: 0.75
};

/**
 * Loads and validates repository memories, strictly filtering out stale entries whose anchored
 * files or symbols changed, and ranks relevant active memories for prompts or MCP callers.
 */
export async function recallRepoMemories(
  repoRoot: string,
  options?: RepoMemoryIoOptions & {
    query?: string;
    focusFiles?: readonly string[];
    graph?: CodeGraph | null;
    limit?: number;
  }
): Promise<RecallRepoMemoryResult> {
  const entries = await loadRepoMemory(repoRoot, options);
  const validation = await validateRepoMemories(repoRoot, entries, { graph: options?.graph });
  const focusSet = new Set(options?.focusFiles ?? []);
  const focusModules = new Set(
    (options?.focusFiles ?? [])
      .map((f) => options?.graph?.nodes.find((n) => n.id === f)?.moduleId)
      .filter((m): m is string => Boolean(m))
  );
  const queryTokens = options?.query ? tokenizeQuery(options.query) : [];

  const scored = validation.active
    .map((entry) => {
      let score = KIND_PRIORITY[entry.kind] + entry.confidence + Math.min(1, Math.log1p(entry.hitCount) * 0.25);
      for (const anchor of entry.anchors) {
        if (focusSet.has(anchor.file)) score += 4.0;
      }
      if (entry.moduleId && focusModules.has(entry.moduleId)) {
        score += 1.2;
      }
      if (queryTokens.length) {
        const text = [
          entry.claim,
          entry.detail ?? "",
          ...entry.anchors.map((a) => `${a.file} ${(a.symbols ?? []).join(" ")}`)
        ]
          .join(" ")
          .toLowerCase();
        for (const tok of queryTokens) {
          if (text.includes(tok)) score += 1.0;
        }
      }
      return { entry, score };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.entry.confidence - a.entry.confidence ||
        Date.parse(b.entry.updatedAt) - Date.parse(a.entry.updatedAt)
    );

  const limit = Math.max(1, options?.limit ?? 8);
  return {
    ...validation,
    matched: scored.slice(0, limit).map((s) => s.entry)
  };
}

/** Formats verified repository memories into a compact prompt block within a character budget. */
export function formatRepoMemoriesForPrompt(
  entries: readonly RepoMemoryEntry[],
  maxChars = 2400
): string {
  if (!entries.length) return "";
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const anchors = entry.anchors.map((a) => a.file).join(", ");
    const line = `- [${entry.kind}] ${entry.claim} (anchors: ${anchors})`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}
