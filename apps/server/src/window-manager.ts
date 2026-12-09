import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { disposeAcpTextPool } from "@thought-tour/trace-ingest";
import {
  DEFAULT_WINDOW_ID,
  WINDOW_ID_PATTERN,
  type CodeGraph,
  type CreateWindowResponse,
  type ServerWsEvent,
  type TourSession,
  type WorkspaceWindowSummary
} from "@thought-tour/shared";
import { InputError } from "./config-store.js";
import { SharedWorkbenchHub, type StateOptions } from "./shared-hub.js";
import { WorkbenchState, type WorkbenchWindowHooks } from "./state.js";

export const DEFAULT_MAX_WINDOWS = 8;
const IDLE_WINDOW_TTL_MS = 30 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 5 * 60_000;
const RECENTLY_CLOSED_TTL_MS = 60_000;

export interface WindowSlot {
  id: string;
  state: WorkbenchState;
  workspaceBusy: boolean;
  startingTask: boolean;
  taskTicket: number;
  createdAt: number;
  lastActivityAt: number;
}

export interface WindowManagerOptions extends StateOptions {
  maxWindows?: number;
  idleWindowTtlMs?: number;
}

function normalizeWindowId(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_WINDOW_ID;
  if (!WINDOW_ID_PATTERN.test(trimmed)) {
    throw new InputError("Invalid window ID", 400);
  }
  return trimmed;
}

export function normalizePathKey(value: string): string {
  const unified = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? unified.toLowerCase() : unified;
}

function deriveRepoName(graph: CodeGraph | null, session: TourSession | null): string | null {
  if (graph?.repoName) return graph.repoName;
  const root = graph?.repoRoot || session?.repoRoot;
  if (!root) return null;
  const cleaned = root.replace(/[\\/]+$/, "");
  return basename(cleaned) || cleaned;
}

export function sessionAlreadyOpenError(
  owner: WorkspaceWindowSummary,
  sessionId: string
): InputError {
  const label = owner.repoName || owner.sessionTitle || owner.id;
  return new InputError(
    `该历史会话已在窗口「${label}」中打开，将自动切换到对应窗口`,
    409,
    {
      code: "SESSION_ALREADY_OPEN",
      windowId: owner.id,
      sessionId: owner.sessionId ?? sessionId,
      window: owner
    }
  );
}

interface ClaimEntry {
  windowId: string;
  token: symbol;
}

/**
 * Coordinates multiple isolated WorkbenchState slots within a single local
 * ThoughtTour daemon while enforcing single-owner guarantees on saved sessions
 * and external agent log streams.
 */
export class WindowManager {
  private readonly slots = new Map<string, WindowSlot>();
  private readonly claimingSessions = new Map<string, ClaimEntry[]>();
  private readonly claimingLogPaths = new Map<string, ClaimEntry[]>();
  private readonly recentlyClosed = new Map<string, number>();
  private slotMutationQueue: Promise<unknown> = Promise.resolve();
  private summaryTimer?: ReturnType<typeof setTimeout>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private closing = false;
  readonly maxWindows: number;
  private readonly idleTtlMs: number;

  private constructor(
    readonly hub: SharedWorkbenchHub,
    maxWindows: number,
    idleTtlMs: number
  ) {
    this.maxWindows = maxWindows;
    this.idleTtlMs = idleTtlMs;
  }

  static async create(options: WindowManagerOptions = {}): Promise<WindowManager> {
    const hub = await SharedWorkbenchHub.create(options);
    const rawMax = options.maxWindows ?? DEFAULT_MAX_WINDOWS;
    const maxWindows = Number.isFinite(rawMax) ? Math.max(2, Math.min(24, Math.trunc(rawMax))) : DEFAULT_MAX_WINDOWS;
    const rawTtl = options.idleWindowTtlMs ?? IDLE_WINDOW_TTL_MS;
    const idleTtlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : IDLE_WINDOW_TTL_MS;
    const manager = new WindowManager(hub, maxWindows, idleTtlMs);
    await manager.createSlot(DEFAULT_WINDOW_ID);
    manager.startSweepTimer();
    return manager;
  }

  get defaultSlot(): WindowSlot {
    const slot = this.slots.get(DEFAULT_WINDOW_ID);
    if (!slot) throw new Error("Default window slot is missing");
    return slot;
  }

  get defaultState(): WorkbenchState {
    return this.defaultSlot.state;
  }

  get size(): number {
    return this.slots.size;
  }

  getSlot(windowId: string): WindowSlot | undefined {
    return this.slots.get(windowId);
  }

  isRecentlyClosed(rawWindowId?: string | null): boolean {
    const trimmed = rawWindowId?.trim();
    if (!trimmed || trimmed === DEFAULT_WINDOW_ID) return false;
    const expiresAt = this.recentlyClosed.get(trimmed);
    if (expiresAt === undefined) return false;
    if (Date.now() > expiresAt) {
      this.recentlyClosed.delete(trimmed);
      return false;
    }
    return true;
  }

  private startSweepTimer(): void {
    this.sweepTimer = setInterval(() => {
      void this.reclaimIdleWindows().catch(() => undefined);
    }, IDLE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  private createHooks(windowId: string): WorkbenchWindowHooks {
    return {
      listWindows: () => this.listWindows(),
      onSummaryChanged: () => {
        const slot = this.slots.get(windowId);
        if (slot) slot.lastActivityAt = Date.now();
        this.notifyWindowsChanged();
      },
      flushAllSessions: () => this.flushAllSessions(),
      findSessionOwner: (sessionId) => this.findSessionOwner(sessionId),
      claimSession: (sessionId, requesterWindowId) => this.claimSession(sessionId, requesterWindowId),
      assertSessionNotOpenElsewhere: (sessionId, requesterWindowId) =>
        this.assertSessionNotOpenElsewhere(sessionId, requesterWindowId),
      isSessionActiveOrClaimed: (sessionId) => this.isSessionActiveOrClaimed(sessionId),
      getActiveSession: (sessionId) => {
        for (const slot of this.slots.values()) {
          if (slot.state.session?.id === sessionId) return slot.state.session;
        }
        return undefined;
      }
    };
  }

  private async createSlot(windowId: string): Promise<WindowSlot> {
    const state = await WorkbenchState.createWithHub(windowId, this.hub, this.createHooks(windowId));
    const now = Date.now();
    const slot: WindowSlot = {
      id: windowId,
      state,
      workspaceBusy: false,
      startingTask: false,
      taskTicket: 0,
      createdAt: now,
      lastActivityAt: now
    };
    this.slots.set(windowId, slot);
    return slot;
  }

  summarize(slot: WindowSlot): WorkspaceWindowSummary {
    const { graph, session } = slot.state;
    const repoRoot = graph?.repoRoot ?? session?.repoRoot ?? null;
    return {
      id: slot.id,
      repoRoot,
      repoName: deriveRepoName(graph, session),
      sessionId: session?.id ?? null,
      sessionTitle: session ? (session.title || session.task || session.id) : null,
      sessionStatus: session?.status ?? null,
      ...(session?.dshLogPath ? { dshLogPath: session.dshLogPath } : {}),
      stepCount: session?.steps.length ?? 0,
      clients: slot.state.clientsStatus,
      updatedAt: session?.updatedAt ?? new Date(slot.lastActivityAt).toISOString(),
      ...(slot.id === DEFAULT_WINDOW_ID ? { isDefault: true } : {})
    };
  }

  listWindows(): WorkspaceWindowSummary[] {
    return [...this.slots.values()]
      .sort((a, b) => {
        if (a.id === DEFAULT_WINDOW_ID) return -1;
        if (b.id === DEFAULT_WINDOW_ID) return 1;
        return a.createdAt - b.createdAt;
      })
      .map((slot) => this.summarize(slot));
  }

  private serializeSlotMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.slotMutationQueue.then(fn, fn);
    this.slotMutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private pruneExpiredTombstones(now = Date.now()): void {
    for (const [id, expiresAt] of [...this.recentlyClosed.entries()]) {
      if (now > expiresAt) this.recentlyClosed.delete(id);
    }
  }

  isSessionActiveOrClaimed(sessionId: string): boolean {
    if (this.findSessionOwner(sessionId)) return true;
    const entries = this.claimingSessions.get(sessionId);
    return Boolean(entries && entries.length > 0);
  }

  findSessionOwner(sessionId: string, excludeWindowId?: string): WorkspaceWindowSummary | undefined {
    for (const slot of this.slots.values()) {
      if (slot.id === excludeWindowId) continue;
      if (slot.state.session?.id === sessionId) {
        return this.summarize(slot);
      }
    }
    const entries = this.claimingSessions.get(sessionId);
    if (entries) {
      for (const entry of entries) {
        if (entry.windowId === excludeWindowId) continue;
        const slot = this.slots.get(entry.windowId);
        if (slot) return this.summarize(slot);
      }
    }
    return undefined;
  }

  findLogPathOwner(canonicalLogPath: string, excludeWindowId?: string): WorkspaceWindowSummary | undefined {
    const targetKey = normalizePathKey(canonicalLogPath);
    for (const slot of this.slots.values()) {
      if (slot.id === excludeWindowId) continue;
      const existing = slot.state.session?.dshLogPath;
      if (existing && normalizePathKey(existing) === targetKey) {
        return this.summarize(slot);
      }
    }
    const entries = this.claimingLogPaths.get(targetKey);
    if (entries) {
      for (const entry of entries) {
        if (entry.windowId === excludeWindowId) continue;
        const slot = this.slots.get(entry.windowId);
        if (slot) return this.summarize(slot);
      }
    }
    return undefined;
  }

  claimSession(sessionId: string, windowId: string): () => void {
    const owner = this.findSessionOwner(sessionId, windowId);
    if (owner) {
      throw sessionAlreadyOpenError(owner, sessionId);
    }
    const token = Symbol("session-claim");
    const list = this.claimingSessions.get(sessionId) ?? [];
    list.push({ windowId, token });
    this.claimingSessions.set(sessionId, list);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.claimingSessions.get(sessionId);
      if (!current) return;
      const next = current.filter((entry) => entry.token !== token);
      if (next.length > 0) this.claimingSessions.set(sessionId, next);
      else this.claimingSessions.delete(sessionId);
    };
  }

  claimLogPath(canonicalLogPath: string, windowId: string): () => void {
    const owner = this.findLogPathOwner(canonicalLogPath, windowId);
    if (owner) {
      throw sessionAlreadyOpenError(owner, owner.sessionId ?? "");
    }
    const key = normalizePathKey(canonicalLogPath);
    const token = Symbol("log-claim");
    const list = this.claimingLogPaths.get(key) ?? [];
    list.push({ windowId, token });
    this.claimingLogPaths.set(key, list);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.claimingLogPaths.get(key);
      if (!current) return;
      const next = current.filter((entry) => entry.token !== token);
      if (next.length > 0) this.claimingLogPaths.set(key, next);
      else this.claimingLogPaths.delete(key);
    };
  }

  assertSessionNotOpenElsewhere(sessionId: string, windowId: string): void {
    const owner = this.findSessionOwner(sessionId, windowId);
    if (owner) {
      const label = owner.repoName || owner.sessionTitle || owner.id;
      throw new InputError(
        `该历史会话正在窗口「${label}」中打开，请先切换或关闭对应窗口后再删除`,
        409,
        {
          code: "SESSION_ALREADY_OPEN",
          windowId: owner.id,
          sessionId,
          window: owner
        }
      );
    }
  }

  async resolve(
    rawWindowId?: string | null,
    options: { createIfMissing?: boolean } = {}
  ): Promise<WindowSlot> {
    if (this.closing) throw new InputError("Server is closing", 503);
    const id = normalizeWindowId(rawWindowId);
    const existing = this.slots.get(id);
    if (existing) {
      existing.lastActivityAt = Date.now();
      return existing;
    }
    if (this.isRecentlyClosed(id)) {
      throw new InputError("该窗口已关闭", 410, {
        code: "WINDOW_CLOSED",
        windowId: id,
        fallbackWindowId: DEFAULT_WINDOW_ID
      });
    }
    if (!options.createIfMissing) {
      throw new InputError("Workspace window not found", 404);
    }
    return this.serializeSlotMutation(async () => {
      if (this.closing) throw new InputError("Server is closing", 503);
      const retryExisting = this.slots.get(id);
      if (retryExisting) {
        retryExisting.lastActivityAt = Date.now();
        return retryExisting;
      }
      if (this.isRecentlyClosed(id)) {
        throw new InputError("该窗口已关闭", 410, {
          code: "WINDOW_CLOSED",
          windowId: id,
          fallbackWindowId: DEFAULT_WINDOW_ID
        });
      }
      await this.ensureCapacity();
      const created = await this.createSlot(id);
      this.notifyWindowsChanged(true);
      return created;
    });
  }

  private isReclaimableIdle(slot: WindowSlot, now: number): boolean {
    if (slot.id === DEFAULT_WINDOW_ID) return false;
    if (slot.workspaceBusy || slot.startingTask) return false;
    if (slot.state.clients.size > 0) return false;
    const status = slot.state.session?.status;
    if (status === "running" || status === "watching") return false;
    return now - slot.lastActivityAt >= this.idleTtlMs;
  }

  async reclaimIdleWindows(): Promise<number> {
    if (this.closing) return 0;
    const now = Date.now();
    this.pruneExpiredTombstones(now);
    const candidates = [...this.slots.values()].filter((slot) => this.isReclaimableIdle(slot, now));
    let reclaimed = 0;
    for (const slot of candidates) {
      if (!this.isReclaimableIdle(slot, Date.now())) continue;
      this.slots.delete(slot.id);
      await slot.state.close({ disposeGlobalPools: false }).catch(() => undefined);
      reclaimed += 1;
    }
    if (reclaimed > 0) this.notifyWindowsChanged(true);
    return reclaimed;
  }

  private async ensureCapacity(): Promise<void> {
    if (this.slots.size < this.maxWindows) return;
    await this.reclaimIdleWindows();
    if (this.slots.size >= this.maxWindows) {
      throw new InputError(
        `最多同时打开 ${this.maxWindows} 个项目窗口，请先关闭闲置窗口后再新建`,
        409,
        { code: "WINDOW_LIMIT_REACHED", maxWindows: this.maxWindows }
      );
    }
  }

  private generateWindowId(): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = `w-${randomUUID().slice(0, 8)}`;
      if (!this.slots.has(candidate) && !this.isRecentlyClosed(candidate)) {
        return candidate;
      }
    }
    return `w-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }

  async findWindowByRepo(repoRoot: string): Promise<WindowSlot | undefined> {
    const canonical = await realpath(repoRoot).catch(() => repoRoot);
    const targetKey = normalizePathKey(canonical);
    for (const slot of this.slots.values()) {
      const current = slot.state.graph?.repoRoot ?? slot.state.session?.repoRoot;
      if (!current) continue;
      const currentCanonical = await realpath(current).catch(() => current);
      if (normalizePathKey(currentCanonical) === targetKey) {
        return slot;
      }
    }
    return undefined;
  }

  async createWindow(options: {
    windowId?: string;
    repoRoot?: string;
    sessionId?: string;
    reuseRepo?: boolean;
    syncSession?: boolean;
    scanWorkspace?: (repoRoot: string) => Promise<CodeGraph>;
  } = {}): Promise<CreateWindowResponse> {
    if (this.closing) throw new InputError("Server is closing", 503);

    if (options.sessionId) {
      const owner = this.findSessionOwner(options.sessionId);
      if (owner) {
        return {
          window: owner,
          windows: this.listWindows(),
          reusedExisting: true
        };
      }
    }

    if (options.reuseRepo && options.repoRoot && !options.sessionId) {
      const matching = await this.findWindowByRepo(options.repoRoot);
      if (matching) {
        matching.lastActivityAt = Date.now();
        return {
          window: this.summarize(matching),
          windows: this.listWindows(),
          reusedExisting: true
        };
      }
      // If only the default window exists and is completely blank, claim it cleanly.
      const def = this.defaultSlot;
      if (
        this.slots.size === 1 &&
        !def.state.graph &&
        !def.state.session &&
        !def.workspaceBusy &&
        !def.startingTask &&
        options.scanWorkspace
      ) {
        def.workspaceBusy = true;
        try {
          const graph = await options.scanWorkspace(options.repoRoot);
          await def.state.setGraph(graph);
          def.lastActivityAt = Date.now();
          this.notifyWindowsChanged(true);
          return {
            window: this.summarize(def),
            windows: this.listWindows(),
            reusedExisting: true
          };
        } finally {
          def.workspaceBusy = false;
        }
      }
    }

    const reserved = await this.serializeSlotMutation(async (): Promise<
      | { reused: CreateWindowResponse }
      | { slot: WindowSlot }
    > => {
      if (this.closing) throw new InputError("Server is closing", 503);
      if (options.sessionId) {
        const owner = this.findSessionOwner(options.sessionId);
        if (owner) {
          return {
            reused: {
              window: owner,
              windows: this.listWindows(),
              reusedExisting: true
            }
          };
        }
      }
      const id = options.windowId ? normalizeWindowId(options.windowId) : this.generateWindowId();
      const existing = this.slots.get(id);
      if (existing) {
        return {
          reused: {
            window: this.summarize(existing),
            windows: this.listWindows(),
            reusedExisting: true
          }
        };
      }
      this.recentlyClosed.delete(id);
      await this.ensureCapacity();
      const slot = await this.createSlot(id);
      return { slot };
    });

    if ("reused" in reserved) {
      return reserved.reused;
    }
    const slot = reserved.slot;

    try {
      if (options.sessionId) {
        slot.workspaceBusy = true;
        try {
          await slot.state.loadSavedSession(options.sessionId, { sync: options.syncSession ?? true });
        } finally {
          slot.workspaceBusy = false;
        }
      } else if (options.repoRoot && options.scanWorkspace) {
        slot.workspaceBusy = true;
        try {
          const graph = await options.scanWorkspace(options.repoRoot);
          await slot.state.setGraph(graph);
        } finally {
          slot.workspaceBusy = false;
        }
      }
    } catch (error) {
      this.slots.delete(slot.id);
      await slot.state.close({ disposeGlobalPools: false }).catch(() => undefined);
      this.notifyWindowsChanged(true);
      if (
        options.sessionId &&
        error instanceof InputError &&
        error.details?.code === "SESSION_ALREADY_OPEN"
      ) {
        const owner = this.findSessionOwner(options.sessionId);
        if (owner) {
          return {
            window: owner,
            windows: this.listWindows(),
            reusedExisting: true
          };
        }
      }
      throw error;
    }

    slot.lastActivityAt = Date.now();
    this.notifyWindowsChanged(true);
    return {
      window: this.summarize(slot),
      windows: this.listWindows(),
      reusedExisting: false
    };
  }

  async closeWindow(rawWindowId: string): Promise<WorkspaceWindowSummary[]> {
    const id = normalizeWindowId(rawWindowId);
    if (id === DEFAULT_WINDOW_ID) {
      throw new InputError("默认主窗口无法关闭，如需重置请使用清空会话", 400);
    }
    const slot = this.slots.get(id);
    if (!slot) {
      throw new InputError("Workspace window not found", 404);
    }
    this.recentlyClosed.set(id, Date.now() + RECENTLY_CLOSED_TTL_MS);
    this.slots.delete(id);
    for (const [sessionId, entries] of [...this.claimingSessions.entries()]) {
      const remaining = entries.filter((entry) => entry.windowId !== id);
      if (remaining.length > 0) this.claimingSessions.set(sessionId, remaining);
      else this.claimingSessions.delete(sessionId);
    }
    for (const [logKey, entries] of [...this.claimingLogPaths.entries()]) {
      const remaining = entries.filter((entry) => entry.windowId !== id);
      if (remaining.length > 0) this.claimingLogPaths.set(logKey, remaining);
      else this.claimingLogPaths.delete(logKey);
    }

    const closedEvent: ServerWsEvent = {
      type: "window.closed",
      windowId: id,
      fallbackWindowId: DEFAULT_WINDOW_ID
    };
    const sockets = [...slot.state.clients.keys()];
    for (const socket of sockets) {
      slot.state.send(socket, closedEvent);
      try {
        socket.close(4100, "Window closed");
      } catch {
        socket.terminate();
      }
    }
    await slot.state.close({ disposeGlobalPools: false });
    this.notifyWindowsChanged(true);
    return this.listWindows();
  }

  async flushAllSessions(): Promise<void> {
    await Promise.all(
      [...this.slots.values()].map((slot) => slot.state.flushSession().catch(() => undefined))
    );
  }

  broadcastAll(event: ServerWsEvent): void {
    for (const slot of this.slots.values()) {
      slot.state.broadcast(event);
    }
  }

  notifyWindowsChanged(immediate = false): void {
    if (this.closing) return;
    if (immediate) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = undefined;
      this.broadcastAll({ type: "windows.updated", windows: this.listWindows() });
      return;
    }
    if (this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      if (this.closing) return;
      this.broadcastAll({ type: "windows.updated", windows: this.listWindows() });
    }, 50);
    this.summaryTimer.unref();
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    clearTimeout(this.summaryTimer);
    this.summaryTimer = undefined;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    const all = [...this.slots.values()];
    try {
      await Promise.allSettled(
        all.map((slot) => slot.state.close({ disposeGlobalPools: false }))
      );
    } finally {
      disposeAcpTextPool();
    }
  }
}
