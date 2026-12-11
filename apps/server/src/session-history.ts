import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  SavedSessionSummary,
  SessionSearchHit,
  SessionSearchMatch,
  SessionSearchResponse,
  SubagentRunSummary,
  TourSession
} from "@thought-tour/shared";

export const SESSION_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const MAX_SESSIONS = 30;
const INDEX_FILE = ".index.json";
const MAX_PERSISTED_IMAGE_DATA_URL_CHARS = 256 * 1024;

function compactMessagesForDisk(messages: TourSession["actorMessages"]): TourSession["actorMessages"] {
  if (!messages?.length) return messages;
  let changed = false;
  const next = messages.map((msg) => {
    if (!msg.attachments?.length) return msg;
    let attChanged = false;
    const nextAtts = msg.attachments.map((att) => {
      if (att.kind === "image" && att.dataUrl && att.dataUrl.length > MAX_PERSISTED_IMAGE_DATA_URL_CHARS) {
        attChanged = true;
        const { dataUrl: _omitted, ...rest } = att;
        return { ...rest, truncated: true };
      }
      return att;
    });
    if (!attChanged) return msg;
    changed = true;
    return { ...msg, attachments: nextAtts };
  });
  return changed ? next : messages;
}

export function compactSessionForDisk(session: TourSession): TourSession {
  const actorMessages = compactMessagesForDisk(session.actorMessages);
  const narratorMessages = compactMessagesForDisk(session.narratorMessages);
  const subagentRuns = compactSubagentRuns(session.subagentRuns);
  if (actorMessages === session.actorMessages && narratorMessages === session.narratorMessages && subagentRuns === session.subagentRuns) {
    return session;
  }
  return {
    ...session,
    ...(actorMessages !== undefined ? { actorMessages } : {}),
    ...(narratorMessages !== undefined ? { narratorMessages } : {}),
    ...(session.subagentRuns !== undefined ? { subagentRuns } : {})
  };
}

export function compactSubagentRuns(runs: SubagentRunSummary[] | undefined): SubagentRunSummary[] | undefined {
  if (!Array.isArray(runs)) return undefined;
  if (runs.every((run) => run && typeof run.id === "string" && run.loaded === false && !("steps" in run))) return runs;
  return runs.filter((run) => run && typeof run.id === "string").map((run) => {
    const { steps: _steps, ...summary } = run as SubagentRunSummary & { steps?: unknown };
    return { ...summary, loaded: false };
  });
}

interface SessionSearchDoc {
  files: string[];
  symbols: Array<{ name: string; file?: string; stepIndex?: number }>;
  notes: Array<{ text: string; stepIndex?: number }>;
  reviews: Array<{ text: string; file: string; stepIndex?: number }>;
  turns: Array<{ text: string; stepIndex?: number }>;
  steps: Array<{ title: string; file?: string; stepIndex: number }>;
}

interface SessionIndexEntry {
  mtimeMs: number;
  size: number;
  ino?: number;
  summary: SavedSessionSummary;
  search?: SessionSearchDoc;
}

interface SessionIndexPayload {
  version: 2;
  entries: Record<string, SessionIndexEntry>;
}

function buildSearchDoc(session: TourSession): SessionSearchDoc {
  const fileSet = new Set<string>();
  const symbols: SessionSearchDoc["symbols"] = [];
  const seenSym = new Set<string>();
  const notes: SessionSearchDoc["notes"] = [];
  const reviews: SessionSearchDoc["reviews"] = [];
  const turns: SessionSearchDoc["turns"] = [];
  const steps: SessionSearchDoc["steps"] = [];

  for (const step of session.steps) {
    if (step.primaryFile) fileSet.add(step.primaryFile);
    for (const f of step.targetFiles ?? []) {
      if (fileSet.size < 120) fileSet.add(f);
    }
    const sym = step.focusRange?.symbolName?.trim();
    if (sym && !seenSym.has(sym) && symbols.length < 60) {
      seenSym.add(sym);
      symbols.push({ name: sym, ...(step.primaryFile ? { file: step.primaryFile } : {}), stepIndex: step.index });
    }
    if (step.narrator?.title && steps.length < 80) {
      steps.push({
        title: step.narrator.title.slice(0, 140),
        ...(step.primaryFile ? { file: step.primaryFile } : {}),
        stepIndex: step.index
      });
    }
    for (const note of step.pinnedNotes ?? []) {
      if (notes.length >= 40) break;
      const text = [note.question, note.content].filter(Boolean).join(" ").slice(0, 260);
      if (text) notes.push({ text, stepIndex: step.index });
    }
  }
  for (const rev of session.reviewAnnotations ?? []) {
    if (reviews.length >= 40) break;
    const text = `[${rev.kind}] ${rev.comment}`.slice(0, 260);
    reviews.push({ text, file: rev.file, ...(rev.stepIndex !== undefined ? { stepIndex: rev.stepIndex } : {}) });
  }
  for (const turn of session.turns ?? []) {
    if (turns.length >= 30) break;
    if (turn.prompt) {
      turns.push({
        text: turn.prompt.slice(0, 200),
        ...(turn.startStep !== undefined ? { stepIndex: turn.startStep } : {})
      });
    }
  }
  return {
    files: [...fileSet].slice(0, 120),
    symbols,
    notes,
    reviews,
    turns,
    steps
  };
}

function normalizeSearchRepoPath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function scoreSessionSearch(
  summary: SavedSessionSummary,
  doc: SessionSearchDoc | undefined,
  tokens: readonly string[]
): SessionSearchHit | null {
  if (!tokens.length) return null;
  const matches: SessionSearchMatch[] = [];
  let score = 0;
  const matchedTokens = new Set<string>();

  const checkField = (
    field: SessionSearchMatch["field"],
    raw: string | undefined,
    weight: number,
    meta?: { file?: string; stepIndex?: number }
  ) => {
    if (!raw) return;
    const lower = raw.toLowerCase();
    let hits = 0;
    for (const tok of tokens) {
      if (lower.includes(tok)) {
        matchedTokens.add(tok);
        hits++;
      }
    }
    if (hits > 0) {
      score += hits * weight;
      if (matches.length < 5 && !matches.some((m) => m.field === field && m.snippet === raw.slice(0, 140))) {
        matches.push({
          field,
          snippet: raw.slice(0, 140),
          ...(meta?.file ? { file: meta.file } : {}),
          ...(meta?.stepIndex !== undefined ? { stepIndex: meta.stepIndex } : {})
        });
      }
    }
  };

  checkField("title", summary.title, 12);
  checkField("task", summary.task, 8);
  checkField("file", summary.repoRoot, 3);
  if (doc) {
    for (const f of doc.files) checkField("file", f, 10, { file: f });
    for (const s of doc.symbols) checkField("symbol", s.name, 11, { file: s.file, stepIndex: s.stepIndex });
    for (const n of doc.notes) checkField("note", n.text, 9, { stepIndex: n.stepIndex });
    for (const r of doc.reviews) checkField("review", r.text, 9, { file: r.file, stepIndex: r.stepIndex });
    for (const t of doc.turns) checkField("turn", t.text, 7, { stepIndex: t.stepIndex });
    for (const st of doc.steps) checkField("step", st.title, 6, { file: st.file, stepIndex: st.stepIndex });
  }

  // Require every query token to appear somewhere in the session for high precision.
  if (matchedTokens.size < tokens.length || score <= 0) return null;
  return { session: summary, score, matches };
}

function isSessionFilename(name: string): boolean {
  return name.endsWith(".json") && SESSION_ID.test(name.slice(0, -5));
}

function summarizeSession(session: TourSession): SavedSessionSummary {
  const { id, title, task, repoRoot, sourceKind, agentSource, status, actorModel, steps, createdAt, updatedAt, forkOrigin, dshLogPath, turns } = session;
  const distinctTurns = new Set(
    steps.map((s) => s.turnIndex).filter((t): t is number => typeof t === "number" && t > 0)
  );
  const turnCount = Math.max(distinctTurns.size, turns?.length ?? 0);
  return {
    id,
    title,
    task,
    repoRoot,
    sourceKind,
    ...(agentSource ? { agentSource } : {}),
    status,
    actorModel,
    stepCount: steps.length,
    createdAt,
    updatedAt,
    ...(dshLogPath ? { dshLogPath } : {}),
    ...(turnCount > 0 ? { turnCount } : {}),
    ...(session.subagentRuns?.length ? { subagentCount: session.subagentRuns.length } : {}),
    ...(forkOrigin ? { forkOrigin } : {})
  };
}

function isValidIndexSummary(value: unknown): value is SavedSessionSummary {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<SavedSessionSummary>;
  if (
    s.forkOrigin !== undefined &&
    (!s.forkOrigin ||
      typeof s.forkOrigin !== "object" ||
      typeof s.forkOrigin.parentSessionId !== "string" ||
      typeof s.forkOrigin.forkedFromStepIndex !== "number")
  ) {
    return false;
  }
  return typeof s.id === "string"
    && SESSION_ID.test(s.id)
    && typeof s.title === "string"
    && typeof s.task === "string"
    && typeof s.repoRoot === "string"
    && typeof s.stepCount === "number"
    && Number.isFinite(s.stepCount)
    && typeof s.createdAt === "string"
    && Number.isFinite(Date.parse(s.createdAt))
    && typeof s.updatedAt === "string"
    && Number.isFinite(Date.parse(s.updatedAt));
}

export function hasSessionContent(session: TourSession): boolean {
  return Boolean(session.steps.length || session.actorMessages?.length || session.narratorMessages?.length || session.subagentRuns?.length);
}

export class SessionHistory {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly directory: string) {}

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async root(create = false): Promise<string | undefined> {
    if (create) await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      if (!(await lstat(this.directory)).isDirectory()) return;
      return await realpath(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async readIndex(root: string): Promise<{ entries: Record<string, SessionIndexEntry>; exists: boolean }> {
    const path = join(root, INDEX_FILE);
    try {
      if (await realpath(path) !== path) return { entries: {}, exists: false };
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        const current = await lstat(path);
        if (!info.isFile() || info.nlink !== 1 || !current.isFile() || current.dev !== info.dev || current.ino !== info.ino) {
          return { entries: {}, exists: false };
        }
        const raw = await file.readFile("utf8");
        const parsed = JSON.parse(raw) as Partial<SessionIndexPayload> | null;
        if (!parsed || parsed.version !== 2 || !parsed.entries || typeof parsed.entries !== "object") {
          return { entries: {}, exists: true };
        }
        const entries: Record<string, SessionIndexEntry> = {};
        for (const [id, entry] of Object.entries(parsed.entries)) {
          if (!SESSION_ID.test(id) || !entry || typeof entry !== "object") continue;
          if (typeof entry.mtimeMs !== "number" || typeof entry.size !== "number" || !isValidIndexSummary(entry.summary)) {
            continue;
          }
          entries[id] = {
            mtimeMs: entry.mtimeMs,
            size: entry.size,
            ...(typeof entry.ino === "number" ? { ino: entry.ino } : {}),
            summary: { ...entry.summary, id },
            ...(entry.search && typeof entry.search === "object" ? { search: entry.search } : {})
          };
        }
        return { entries, exists: true };
      } finally {
        await file.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
        return { entries: {}, exists: false };
      }
      return { entries: {}, exists: false };
    }
  }

  private async writeIndex(root: string, entries: Record<string, SessionIndexEntry>): Promise<void> {
    if (await realpath(root) !== root) throw new Error("Session directory changed");
    const target = join(root, INDEX_FILE);
    const temp = join(root, ".index-" + randomUUID() + ".tmp");
    const payload: SessionIndexPayload = { version: 2, entries };
    try {
      await writeFile(temp, JSON.stringify(payload) + "\n", { mode: 0o600, flag: "wx" });
      if (await realpath(root) !== root) throw new Error("Session directory changed");
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true });
    }
  }

  private async withSessionFile<T>(root: string, id: string, callback: (
    file: Awaited<ReturnType<typeof open>>, path: string
  ) => Promise<T>): Promise<T | undefined> {
    if (!SESSION_ID.test(id)) return;
    const path = join(root, id + ".json");
    try {
      if (await realpath(path) !== path) return;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        const current = await lstat(path);
        if (!info.isFile() || info.nlink !== 1 || !current.isFile() || current.dev !== info.dev || current.ino !== info.ino
          || await realpath(path) !== path) return;
        return await callback(file, path);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }

  private read(root: string, id: string): Promise<TourSession | undefined> {
    return this.withSessionFile(root, id, async (file) => {
      const raw = await file.readFile("utf8");
      try {
        const value = JSON.parse(raw) as TourSession | null;
        if (!value || typeof value.title !== "string" || typeof value.task !== "string" || typeof value.repoRoot !== "string"
          || !Number.isFinite(Date.parse(value.updatedAt)) || !Number.isFinite(Date.parse(value.createdAt))
          || !Array.isArray(value.steps) || !value.steps.every((step) => step?.narrator && typeof step.toolSummary === "string")
          || (value.actorMessages !== undefined && (!Array.isArray(value.actorMessages) || value.actorMessages.some((entry) => !entry)))
          || (value.narratorMessages !== undefined && (!Array.isArray(value.narratorMessages) || value.narratorMessages.some((entry) => !entry)))) return;
        return { ...value, id, ...(value.subagentRuns !== undefined ? { subagentRuns: compactSubagentRuns(value.subagentRuns) } : {}) };
      } catch {
        return undefined;
      }
    });
  }

  private async summaries(root: string, entries: Dirent[]): Promise<SavedSessionSummary[]> {
    const { entries: cachedIndex, exists: hasIndexFile } = await this.readIndex(root);
    const nextIndex: Record<string, SessionIndexEntry> = {};
    const sessions: SavedSessionSummary[] = [];
    let indexDirty = false;

    for (const entry of entries) {
      if (!entry.isFile() || !isSessionFilename(entry.name)) continue;
      const id = entry.name.slice(0, -5);
      const filePath = join(root, entry.name);
      let info;
      try {
        info = await lstat(filePath);
        if (!info.isFile() || info.nlink !== 1 || (await realpath(filePath)) !== filePath) {
          indexDirty = indexDirty || id in cachedIndex;
          continue;
        }
      } catch {
        indexDirty = indexDirty || id in cachedIndex;
        continue;
      }
      const cached = cachedIndex[id];
      if (cached && cached.search && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.ino === info.ino) {
        nextIndex[id] = cached;
        sessions.push(cached.summary);
        continue;
      }
      const session = await this.read(root, id).catch(() => undefined);
      if (!session || !hasSessionContent(session)) {
        indexDirty = indexDirty || id in cachedIndex;
        continue;
      }
      const summary = summarizeSession(session);
      nextIndex[id] = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        ino: info.ino,
        summary,
        search: buildSearchDoc(session)
      };
      sessions.push(summary);
      indexDirty = true;
    }

    for (const existingId of Object.keys(cachedIndex)) {
      if (!(existingId in nextIndex)) {
        indexDirty = true;
        break;
      }
    }
    if (indexDirty || (!hasIndexFile && Object.keys(nextIndex).length > 0)) {
      await this.writeIndex(root, nextIndex).catch(() => undefined);
    }
    return sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      || Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
  }

  private async remove(root: string, id: string): Promise<boolean> {
    return await this.withSessionFile(root, id, async (_file, path) => {
      await unlink(path);
      return true;
    }) ?? false;
  }

  save(
    id: string,
    session: TourSession,
    options?: { isProtected?: (sessionId: string) => boolean }
  ): Promise<void> {
    return this.serialize(async () => {
      if (!SESSION_ID.test(id)) throw new Error("Invalid session ID");
      const root = await this.root(true);
      if (!root) throw new Error("Session directory is unavailable");
      const temp = join(root, ".session-" + randomUUID() + ".tmp");
      const target = join(root, id + ".json");
      try {
        await writeFile(temp, JSON.stringify(compactSessionForDisk(session)) + "\n", { mode: 0o600, flag: "wx" });
        if (await realpath(root) !== root) throw new Error("Session directory changed");
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
      const { entries: currentIndex } = await this.readIndex(root);
      const info = await lstat(target).catch(() => undefined);
      if (info?.isFile() && hasSessionContent(session)) {
        currentIndex[id] = {
          mtimeMs: info.mtimeMs,
          size: info.size,
          ino: info.ino,
          summary: summarizeSession({ ...session, id }),
          search: buildSearchDoc({ ...session, id })
        };
      } else {
        delete currentIndex[id];
      }
      await this.writeIndex(root, currentIndex).catch(() => undefined);

      const entries = await readdir(root, { withFileTypes: true });
      const sessionEntries = entries.filter((entry) => entry.isFile() && isSessionFilename(entry.name));
      if (sessionEntries.length > MAX_SESSIONS) {
        const old = (await this.summaries(root, sessionEntries))
          .slice(MAX_SESSIONS)
          .filter((item) => item.id !== id && !options?.isProtected?.(item.id));
        const { entries: refreshedIndex } = await this.readIndex(root);
        let removedAny = false;
        for (const oldSession of old) {
          if (await this.remove(root, oldSession.id)) {
            delete refreshedIndex[oldSession.id];
            removedAny = true;
          }
        }
        if (removedAny) {
          await this.writeIndex(root, refreshedIndex).catch(() => undefined);
        }
      }
    });
  }

  list(): Promise<SavedSessionSummary[]> {
    return this.serialize(async () => {
      const root = await this.root();
      return root ? this.summaries(root, await readdir(root, { withFileTypes: true })) : [];
    });
  }

  search(
    rawQuery: string,
    options: { repoRoot?: string; limit?: number } = {}
  ): Promise<SessionSearchResponse> {
    const query = rawQuery.trim();
    const tokens = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .slice(0, 8);
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const filterRepo = options.repoRoot ? normalizeSearchRepoPath(options.repoRoot) : "";

    return this.serialize(async () => {
      if (!tokens.length) return { query, total: 0, hits: [] };
      const root = await this.root();
      if (!root) return { query, total: 0, hits: [] };
      // Refresh v2 index cleanly before searching so every saved session has an up-to-date searchDoc.
      await this.summaries(root, await readdir(root, { withFileTypes: true }));
      const { entries } = await this.readIndex(root);
      const hits: SessionSearchHit[] = [];
      for (const entry of Object.values(entries)) {
        if (filterRepo && normalizeSearchRepoPath(entry.summary.repoRoot) !== filterRepo) {
          continue;
        }
        const hit = scoreSessionSearch(entry.summary, entry.search, tokens);
        if (hit) hits.push(hit);
      }
      hits.sort(
        (a, b) =>
          b.score - a.score ||
          Date.parse(b.session.updatedAt) - Date.parse(a.session.updatedAt) ||
          a.session.id.localeCompare(b.session.id)
      );
      return { query, total: hits.length, hits: hits.slice(0, limit) };
    });
  }

  load(id: string): Promise<TourSession | undefined> {
    return this.serialize(async () => {
      const root = await this.root();
      return root ? this.read(root, id) : undefined;
    });
  }

  delete(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const root = await this.root();
      if (!root) return false;
      const removed = await this.remove(root, id);
      if (removed) {
        const { entries, exists } = await this.readIndex(root);
        if (exists && id in entries) {
          delete entries[id];
          await this.writeIndex(root, entries).catch(() => undefined);
        }
      }
      return removed;
    });
  }
}
