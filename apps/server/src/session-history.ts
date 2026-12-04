import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SavedSessionSummary, TourSession } from "@thought-tour/shared";

export const SESSION_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const MAX_SESSIONS = 30;

export function hasSessionContent(session: TourSession): boolean {
  return Boolean(session.steps.length || session.actorMessages?.length || session.narratorMessages?.length);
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
        return { ...value, id };
      } catch {
        return undefined;
      }
    });
  }

  private async summaries(root: string, entries: Dirent[]): Promise<SavedSessionSummary[]> {
    const sessions: SavedSessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const session = await this.read(root, entry.name.slice(0, -5)).catch(() => undefined);
      if (!session || !hasSessionContent(session)) continue;
      const { id, title, task, repoRoot, sourceKind, status, actorModel, steps, createdAt, updatedAt } = session;
      sessions.push({ id, title, task, repoRoot, sourceKind, status, actorModel, stepCount: steps.length, createdAt, updatedAt });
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

  save(id: string, session: TourSession): Promise<void> {
    return this.serialize(async () => {
      if (!SESSION_ID.test(id)) throw new Error("Invalid session ID");
      const root = await this.root(true);
      if (!root) throw new Error("Session directory is unavailable");
      const temp = join(root, ".session-" + randomUUID() + ".tmp");
      try {
        await writeFile(temp, JSON.stringify(session) + "\n", { mode: 0o600, flag: "wx" });
        if (await realpath(root) !== root) throw new Error("Session directory changed");
        await rename(temp, join(root, id + ".json"));
      } finally {
        await rm(temp, { force: true });
      }
      const entries = await readdir(root, { withFileTypes: true });
      if (entries.length > MAX_SESSIONS) {
        const old = (await this.summaries(root, entries)).slice(MAX_SESSIONS);
        for (const session of old) await this.remove(root, session.id);
      }
    });
  }

  list(): Promise<SavedSessionSummary[]> {
    return this.serialize(async () => {
      const root = await this.root();
      return root ? this.summaries(root, await readdir(root, { withFileTypes: true })) : [];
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
      return root ? this.remove(root, id) : false;
    });
  }
}
