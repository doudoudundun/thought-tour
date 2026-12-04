import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { scanCodeGraph } from "@thought-tour/code-graph";
import {
  DEFAULT_DISSECTION_SKILL_ID, loadDissectionSkills, NarratorEngine, resolveDissectionSkill,
  type DissectionSkill, type NarratorInput, type NarratorLlmConfig, type SessionDossierInput
} from "@thought-tour/narrator";
import {
  discoverDshProviders, getDefaultDshConfig, getDshRedactions, listWorkspaceFiles, resolveDshEndpoint,
  type DshEndpoint, type DshSessionWatcher
} from "@thought-tour/trace-ingest";
import type {
  ChatChannel, ChatMessage, ClientsStatus, CodeGraph, DissectionSkillSummary, DshProviderPreset, DualModelConfig,
  DualModelConfigSummary, ModelEndpointConfig, ModelEndpointConfigSummary, ReasoningEffort, ServerWsEvent, SessionDossier,
  SavedSessionSummary, TourSession, TourSourceKind, TourStep, WorkbenchStateResponse, WorkspaceFilesResponse
} from "@thought-tour/shared";
import { hasSessionContent, SESSION_ID, SessionHistory } from "./session-history.js";

type Data = Record<string, unknown>;
type ClientRole = keyof ClientsStatus;
type EffectiveEndpoint = ModelEndpointConfig & { apiStyle?: DshEndpoint["apiStyle"] };
type ChatDelta = { contentDelta?: string; reasoningDelta?: string };
type PendingChatDelta = {
  delta: ChatDelta;
  tails: ChatDelta;
  timer?: ReturnType<typeof setTimeout>;
};

const EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);
const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../../../skills/", import.meta.url));

export interface StateOptions {
  configPath?: string;
  dshHome?: string;
  skillsDir?: string;
  sessionsDir?: string;
  narrationConcurrency?: number;
}

export class InputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function dataObject(value: unknown): Data {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputError("An object is required");
  return value as Data;
}

export function validEndpointUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

function textField(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) throw new InputError("Invalid configuration text field");
  return value.trim();
}

function validHeaders(value: unknown): Record<string, string> | undefined {
  if (value === null) return undefined;
  const items = Object.entries(dataObject(value));
  if (items.length > 32) throw new InputError("Too many custom headers");
  const headers = new Headers();
  try {
    for (const [name, value] of items) headers.set(name, textField(value, 4096));
  } catch {
    throw new InputError("Invalid custom headers");
  }
  return Object.fromEntries(headers);
}

function updateEndpoint(
  previous: ModelEndpointConfig, raw: unknown, providers: DshProviderPreset[]
): ModelEndpointConfig {
  if (raw === undefined) return previous;
  const patch = dataObject(raw);
  const source = patch.source ?? previous.source;
  if (source !== "manual" && source !== "dsh") throw new InputError("Invalid endpoint source");
  const same = source === previous.source;
  const effort = patch.reasoningEffort ?? previous.reasoningEffort;
  if (effort !== undefined && !EFFORTS.has(effort as ReasoningEffort)) throw new InputError("Invalid reasoning effort");
  const reasoningEffort = effort as ReasoningEffort | undefined;

  if (source === "dsh") {
    const id = patch.dshProviderId !== undefined ? textField(patch.dshProviderId, 256) : same ? previous.dshProviderId : undefined;
    const provider = providers.find((candidate) => candidate.providerId === id);
    if (!id || (!provider && (!same || previous.dshProviderId !== id))) throw new InputError("Unknown DSH provider");
    const model = (patch.model !== undefined ? textField(patch.model, 256) : "")
      || (same && id === previous.dshProviderId ? previous.model : "")
      || provider?.models[0]?.id || (id === "openrouter" ? "openrouter/auto" : "");
    return { source, dshProviderId: id, apiKey: "", baseUrl: provider?.baseUrl ?? "", model, reasoningEffort };
  }
  const baseUrl = patch.baseUrl !== undefined ? textField(patch.baseUrl, 2048) : same ? previous.baseUrl : "";
  if (baseUrl && !validEndpointUrl(baseUrl)) throw new InputError("Invalid endpoint URL");
  const providedKey = patch.apiKey !== undefined ? textField(patch.apiKey, 4096) : "";
  const apiKey = providedKey && !/^(?:[•*]+|\[redacted\])$/i.test(providedKey) ? providedKey : same ? previous.apiKey : "";
  return {
    source, baseUrl, apiKey,
    model: patch.model !== undefined ? textField(patch.model, 256) : same ? previous.model : "",
    headers: patch.headers !== undefined ? validHeaders(patch.headers) : same ? previous.headers : undefined,
    reasoningEffort
  };
}

function updateConfig(previous: DualModelConfig, raw: unknown, providers: DshProviderPreset[]): DualModelConfig {
  const patch = dataObject(raw);
  const narratorPatch = patch.narrator === undefined ? {} : dataObject(patch.narrator);
  const enabled = narratorPatch.enabled ?? previous.narrator.enabled;
  const language = narratorPatch.language ?? previous.narrator.language;
  if (typeof enabled !== "boolean" || (language !== "zh" && language !== "en")) {
    throw new InputError("Invalid narrator settings");
  }
  return {
    actor: updateEndpoint(previous.actor, patch.actor, providers),
    narrator: { ...updateEndpoint(previous.narrator, narratorPatch, providers), enabled, language }
  };
}

async function writeConfig(path: string, config: DualModelConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), ".config-" + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export class WorkbenchState {
  graph: CodeGraph | null = null;
  session: TourSession | null = null;
  watcher?: DshSessionWatcher;
  abort?: AbortController;
  readonly narrator = new NarratorEngine();
  readonly clients = new Map<WebSocket, ClientRole | null>();
  private readonly sensitive = new Set<string>();
  private redactPattern?: RegExp;
  private configQueue: Promise<unknown> = Promise.resolve();
  private providersRefreshedAt = -Infinity;
  private providerRefresh?: Promise<void>;
  private skills: DissectionSkill[] = [];
  private skillRefresh?: { graph: CodeGraph | null; result: Promise<void> };
  private fileList?: { key: string; result: Promise<WorkspaceFilesResponse> };
  private narrationAbort = new AbortController();
  private readonly pendingNarrations = new Set<number>();
  private readonly activeNarrations = new Set<number>();
  private readonly chatDeltas = new Map<string, PendingChatDelta>();
  private readonly sessionHistory: SessionHistory;
  private sessionDirty = false;
  private sessionSaveTimer?: ReturnType<typeof setTimeout>;
  private sessionWrite = Promise.resolve();
  private sessionTransition: Promise<unknown> = Promise.resolve();
  private deletedSessionId?: string;
  private archiving = false;
  private closing = false;
  private dossierAbort?: AbortController;
  narratorChatAbort = new AbortController();
  private importedPrompts: string[] = [];
  private pendingTurnAnchor = false;

  private constructor(
    private readonly configPath: string,
    readonly dshHome: string | undefined,
    private config: DualModelConfig,
    private readonly skillsDir: string,
    sessionsDir: string,
    private readonly narrationConcurrency: number
  ) {
    this.sessionHistory = new SessionHistory(sessionsDir);
  }

  private providers: DshProviderPreset[] = [];

  static async create(options: StateOptions = {}): Promise<WorkbenchState> {
    const path = options.configPath ?? join(homedir(), ".thought-tour", "config.json");
    const initial = await getDefaultDshConfig(options.dshHome);
    const concurrency = options.narrationConcurrency ?? 2;
    const state = new WorkbenchState(path, options.dshHome, initial, options.skillsDir ?? DEFAULT_SKILLS_DIR,
      options.sessionsDir ?? join(dirname(path), "sessions"),
      Number.isFinite(concurrency) ? Math.max(1, Math.min(4, Math.trunc(concurrency))) : 2);
    await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
    let config = initial;
    let saved: string | undefined;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 128 * 1024) throw new Error("Invalid configuration file");
        saved = await file.readFile("utf8");
        await file.chmod(0o600);
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (saved !== undefined) {
      try {
        const stored = dataObject(JSON.parse(saved));
        const restore = (key: "actor" | "narrator") => {
          const value = dataObject(stored[key]);
          const existing = value.source === "dsh"
            ? { ...initial[key], source: "dsh" as const, dshProviderId: textField(value.dshProviderId, 256), model: "" }
            : initial[key];
          return updateEndpoint(existing, value, state.providers);
        };
        const narrator = dataObject(stored.narrator);
        config = {
          actor: restore("actor"),
          narrator: {
            ...restore("narrator"), enabled: typeof narrator.enabled === "boolean" ? narrator.enabled : initial.narrator.enabled,
            language: narrator.language === "zh" || narrator.language === "en" ? narrator.language : initial.narrator.language
          }
        };
      } catch {
        // Keep malformed persisted configuration available for recovery.
      }
    } else {
      await writeConfig(path, initial);
    }
    state.config = config;
    state.addConfigSecrets(config);
    return state;
  }

  private addSecrets(values: Iterable<string>): void {
    let changed = false;
    for (const value of values) {
      if (value && !this.sensitive.has(value)) {
        this.sensitive.add(value);
        changed = true;
      }
    }
    if (changed) {
      const literals = [...this.sensitive].sort((a, b) => b.length - a.length)
        .map((value) => value.replace(/[.*+?^$|{}()[\]\\]/g, "\\$&"));
      this.redactPattern = new RegExp(literals.join("|"), "g");
    }
  }

  readonly redact = (value: string): string => this.redactPattern ? value.replace(this.redactPattern, "[redacted]") : value;

  safe<T>(value: T): T {
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((part) => this.safe(part)) as T;
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .map(([key, part]) => [this.sensitive.has(key) ? "[redacted]" : key, this.safe(part)])) as T;
    return value;
  }

  private addConfigSecrets(config: DualModelConfig): void {
    for (const endpoint of [config.actor, config.narrator]) {
      this.addSecrets([endpoint.apiKey, ...Object.values(endpoint.headers ?? {})]);
    }
  }

  async refreshProviders(force = false): Promise<void> {
    if (this.providerRefresh) return this.providerRefresh;
    if (!force && Date.now() - this.providersRefreshedAt < 5_000) return;
    const result = Promise.all([discoverDshProviders(this.dshHome), getDshRedactions(this.dshHome)])
      .then(([providers, dshSecrets]) => {
        this.providers = providers;
        this.addSecrets(dshSecrets);
        this.addConfigSecrets(this.config);
        this.providersRefreshedAt = Date.now();
      }).finally(() => { this.providerRefresh = undefined; });
    this.providerRefresh = result;
    return result;
  }

  async refreshSkills(): Promise<void> {
    const graph = this.graph;
    if (this.skillRefresh?.graph === graph) return this.skillRefresh.result;
    const result = (async () => {
      const local = graph && join(graph.repoRoot, ".thought-tour", "skills");
      const extra = local && await realpath(local).catch(() => undefined) === local ? [local] : [];
      return loadDissectionSkills(this.skillsDir, extra);
    })().then((skills) => {
      if (this.graph === graph && this.skillRefresh?.result === result) this.skills = skills;
    }).finally(() => { if (this.skillRefresh?.result === result) this.skillRefresh = undefined; });
    this.skillRefresh = { graph, result };
    return result;
  }

  workspaceFiles(graph: CodeGraph): Promise<WorkspaceFilesResponse> {
    if (graph !== this.graph) return listWorkspaceFiles(graph);
    const key = graph.repoRoot + "::" + graph.scannedAt;
    if (this.fileList?.key === key) {
      const { result } = this.fileList;
      return realpath(graph.repoRoot).then((root) => {
        if (root !== graph.repoRoot) throw new Error("Workspace path changed");
        return result;
      });
    }
    const result = listWorkspaceFiles(graph).catch((error) => {
      if (this.fileList?.result === result) this.fileList = undefined;
      throw error;
    });
    this.fileList = { key, result };
    return result;
  }

  get clientsStatus(): ClientsStatus {
    const counts = { web: 0, vscode: 0 };
    for (const role of this.clients.values()) if (role) counts[role]++;
    return counts;
  }

  private summaryEndpoint(config: ModelEndpointConfig): ModelEndpointConfigSummary {
    const provider = this.providers.find((record) => record.providerId === config.dshProviderId);
    const hasApiKey = config.source === "dsh" ? Boolean(provider?.hasCredential) : Boolean(config.apiKey);
    return {
      source: config.source, dshProviderId: config.dshProviderId, dshProviderName: provider?.displayName,
      baseUrl: config.source === "dsh" ? provider?.baseUrl || config.baseUrl : config.baseUrl, model: config.model,
      hasApiKey, maskedApiKey: hasApiKey ? "••••••••" : "", reasoningEffort: config.reasoningEffort
    };
  }

  configResponse(): { config: DualModelConfigSummary; dshProviders: DshProviderPreset[] } {
    return {
      config: {
        actor: this.summaryEndpoint(this.config.actor),
        narrator: { ...this.summaryEndpoint(this.config.narrator), enabled: this.config.narrator.enabled, language: this.config.narrator.language }
      },
      dshProviders: this.providers
    };
  }

  snapshot(): WorkbenchStateResponse {
    return { graph: this.graph, session: this.session, ...this.configResponse(), clients: this.clientsStatus, skills: this.skillSummaries() };
  }

  skillSummaries(): DissectionSkillSummary[] {
    return this.skills.map(({ id, name, description, source, filePath, suggestedQuestions }) =>
      ({ id, name, description, source, filePath, suggestedQuestions }));
  }

  skill(skillId?: string): DissectionSkill {
    return resolveDissectionSkill(this.skills, skillId);
  }

  validateSkillId(raw: unknown): string {
    if (typeof raw !== "string" || !this.skills.some((skill) => skill.id === raw)) throw new InputError("Unknown dissection skill");
    return raw;
  }

  update(raw: unknown): Promise<void> {
    const update = this.configQueue.then(async () => {
      await this.refreshProviders(true);
      const next = updateConfig(this.config, raw, this.providers);
      await writeConfig(this.configPath, next);
      this.addConfigSecrets(next);
      this.config = next;
      this.cancelNarration();
      this.cancelDossier();
    });
    this.configQueue = update.catch(() => undefined);
    return update;
  }

  async endpoint(role: "actor" | "narrator"): Promise<EffectiveEndpoint | null> {
    const configured = this.config[role];
    if (configured.source === "manual") {
      return validEndpointUrl(configured.baseUrl) && configured.apiKey && configured.model ? configured : null;
    }
    if (!configured.dshProviderId) return null;
    const resolved = await resolveDshEndpoint(configured.dshProviderId, configured.model, this.dshHome);
    if (!resolved || !validEndpointUrl(resolved.baseUrl)) return null;
    this.addSecrets([resolved.apiKey, ...Object.values(resolved.headers ?? {})]);
    return { ...configured, ...resolved };
  }

  send(socket: WebSocket, event: ServerWsEvent): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(this.safe(event)));
  }

  broadcast(event: ServerWsEvent): void {
    if (!this.clients.size) return;
    const message = JSON.stringify(this.safe(event));
    for (const socket of this.clients.keys()) if (socket.readyState === WebSocket.OPEN) socket.send(message);
  }

  sessionEvent(): ServerWsEvent {
    return { type: "session.state", graph: this.graph, session: this.session, clients: this.clientsStatus };
  }

  setClientRole(socket: WebSocket, role: ClientRole): void {
    if (!this.clients.has(socket)) return;
    this.clients.set(socket, role);
    this.broadcast({ type: "clients.status", clients: this.clientsStatus });
  }

  private cancelActor(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.watcher?.stop();
    this.watcher = undefined;
  }

  private cancelNarration(): void {
    this.narrationAbort.abort();
    this.narrationAbort = new AbortController();
    this.pendingNarrations.clear();
    this.activeNarrations.clear();
  }

  private cancelDossier(): void {
    this.dossierAbort?.abort();
    this.dossierAbort = undefined;
  }

  private cancel(): void {
    this.cancelActor();
    this.cancelNarration();
    this.cancelDossier();
    this.narratorChatAbort.abort();
    this.narratorChatAbort = new AbortController();
    for (const pending of this.chatDeltas.values()) clearTimeout(pending.timer);
    this.chatDeltas.clear();
    this.importedPrompts = [];
    this.pendingTurnAnchor = false;
  }

  private transition<T>(action: () => Promise<T>): Promise<T> {
    const result = this.sessionTransition.then(() => {
      if (this.closing) throw new InputError("Server is closing", 503);
      return action();
    });
    this.sessionTransition = result.catch(() => undefined);
    return result;
  }

  private scheduleSessionSave(): void {
    if (this.closing || !this.session || this.deletedSessionId === this.session.id || !hasSessionContent(this.session)) return;
    this.sessionDirty = true;
    clearTimeout(this.sessionSaveTimer);
    this.sessionSaveTimer = setTimeout(() => {
      void this.flushSession().catch(() => undefined);
    }, 250);
    this.sessionSaveTimer.unref();
  }

  private flushSession(): Promise<void> {
    clearTimeout(this.sessionSaveTimer);
    this.sessionSaveTimer = undefined;
    const session = this.session;
    if (!this.sessionDirty || !session || this.deletedSessionId === session.id) return this.sessionWrite;
    this.sessionDirty = false;
    const write = this.sessionHistory.save(session.id, this.safe(session)).catch((error) => {
      if (this.session === session && this.sessionWrite === write) this.sessionDirty = true;
      throw error;
    });
    this.sessionWrite = write;
    return write;
  }

  private async archiveSession(): Promise<void> {
    this.archiving = true;
    this.cancel();
    try {
      do { await this.flushSession(); } while (this.sessionDirty);
      if (this.closing) throw new InputError("Server is closing", 503);
    } finally {
      this.archiving = false;
    }
  }

  private async replaceGraph(graph: CodeGraph | null): Promise<void> {
    this.graph = graph;
    this.fileList = undefined;
    await this.refreshSkills();
    if (graph) this.broadcast({ type: "graph.ready", graph });
  }

  setGraph(graph: CodeGraph | null): Promise<void> {
    return this.transition(async () => {
      if (this.session && this.session.repoRoot !== graph?.repoRoot) {
        if (graph && this.session.status === "idle" && !this.session.repoRoot) {
          this.session.repoRoot = graph.repoRoot;
          this.scheduleSessionSave();
        } else {
          await this.archiveSession();
          this.session = null;
          this.deletedSessionId = undefined;
        }
      }
      await this.replaceGraph(graph);
      this.broadcast(this.sessionEvent());
    });
  }

  async listSavedSessions(): Promise<SavedSessionSummary[]> {
    await this.flushSession();
    return this.sessionHistory.list();
  }

  loadSavedSession(id: string): Promise<{ session: TourSession; graph: CodeGraph | null }> {
    if (!SESSION_ID.test(id)) throw new InputError("Invalid session ID");
    return this.transition(async () => {
      const current = this.session?.id === id;
      if (current) await this.flushSession();
      let session = await this.sessionHistory.load(id);
      if (!session) throw new InputError("Saved session not found", 404);
      const graph = isAbsolute(session.repoRoot) ? await scanCodeGraph(session.repoRoot).catch(() => null) : null;
      await this.archiveSession();
      if (current && this.session && this.session.updatedAt !== session.updatedAt) {
        session = { ...this.safe(this.session), id };
      }
      if (this.closing) throw new InputError("Server is closing", 503);
      if (graph) session.repoRoot = graph.repoRoot;
      if (session.status === "running" || session.status === "watching") session.status = "stopped";
      session.liveFollow = false;
      const selected = Number.isFinite(session.activeStepIndex) ? Math.trunc(session.activeStepIndex) : 0;
      session.activeStepIndex = session.steps.length ? Math.min(session.steps.length - 1, Math.max(0, selected)) : -1;
      this.session = session;
      this.deletedSessionId = undefined;
      await this.replaceGraph(graph);
      this.broadcast(this.sessionEvent());
      for (const [index] of session.steps.entries()) this.queueNarration(session, index);
      this.pumpNarrations(session);
      return { session, graph };
    });
  }

  deleteSavedSession(id: string): Promise<void> {
    if (!SESSION_ID.test(id)) throw new InputError("Invalid session ID");
    return this.transition(async () => {
      const current = this.session?.id === id;
      const previous = this.deletedSessionId;
      if (current) {
        await this.flushSession();
        this.deletedSessionId = id;
        this.sessionDirty = false;
        clearTimeout(this.sessionSaveTimer);
        this.sessionSaveTimer = undefined;
      }
      try {
        if (!await this.sessionHistory.delete(id)) throw new InputError("Saved session not found", 404);
      } catch (error) {
        if (current) {
          this.deletedSessionId = previous;
          this.scheduleSessionSave();
        }
        throw error;
      }
    });
  }

  newSession(options: {
    title: string; task: string; repoRoot: string; sourceKind: TourSourceKind;
    status: TourSession["status"]; actorModel?: string; dshLogPath?: string;
  }, steps: TourStep[] = [], importedPrompts: string[] = []): Promise<TourSession> {
    return this.transition(async () => {
      await this.archiveSession();
      return this.createSession(options, steps, importedPrompts);
    });
  }

  private createSession(options: Pick<TourSession, "title" | "task" | "repoRoot" | "sourceKind" | "status" | "actorModel" | "dshLogPath">,
    steps: TourStep[] = [], importedPrompts: string[] = []): TourSession {
    const now = new Date().toISOString();
    const session: TourSession = {
      ...options, id: randomUUID(), steps: [], activeStepIndex: steps.length ? 0 : -1,
      liveFollow: false, createdAt: now, updatedAt: now,
      activeSkillId: DEFAULT_DISSECTION_SKILL_ID, dossier: undefined, actorMessages: [], narratorMessages: [],
      narratorModel: this.config.narrator.enabled ? this.config.narrator.model || undefined : undefined
    };
    this.session = session;
    this.deletedSessionId = undefined;
    this.importedPrompts = importedPrompts;
    for (const step of steps) this.addStep(session, step, false);
    this.broadcast(this.sessionEvent());
    for (const step of session.steps.slice(0, 5)) this.queueNarration(session, step.index);
    this.pumpNarrations(session);
    return session;
  }

  ensureIdleSession(repoRoot: string): Promise<TourSession> {
    return this.transition(async () => {
      if (this.session?.repoRoot === repoRoot) return this.session;
      await this.archiveSession();
      return this.createSession({ title: "Untitled session", task: "", repoRoot, sourceKind: "local-guided", status: "idle" });
    });
  }

  startActorTurn(session: TourSession, task: string, source: "open-cot-api" | "local-guided", actorModel?: string): void {
    this.cancelActor();
    this.cancelDossier();
    if (session.status === "idle") {
      session.task = task;
      session.title = task.split(/\r?\n/, 1)[0].slice(0, 120);
      session.sourceKind = source;
      session.liveFollow = false;
    }
    this.pendingTurnAnchor = session.steps.length > 0;
    session.actorModel = actorModel;
    this.setStatus(session, "running");
    this.broadcast(this.sessionEvent());
  }

  appendChatMessage(session: TourSession, entry: Omit<ChatMessage, "id" | "timestamp">): ChatMessage {
    const message = { ...entry, id: randomUUID(), timestamp: new Date().toISOString() };
    if (this.session !== session) return message;
    const messages = entry.channel === "actor" ? (session.actorMessages ??= []) : (session.narratorMessages ??= []);
    messages.push(message);
    session.updatedAt = message.timestamp;
    this.scheduleSessionSave();
    this.broadcast({ type: "chat.message", channel: entry.channel, message });
    return message;
  }

  private streamingRedaction(value: string): { clean: string; tail: string } {
    let start = value.length;
    // A credential can be split across arbitrary provider deltas.
    for (const secret of this.sensitive) {
      for (let candidate = Math.max(0, value.length - secret.length + 1); candidate < start; candidate++) {
        if (secret.startsWith(value.slice(candidate))) { start = candidate; break; }
      }
    }
    if (start < value.length && this.redactPattern) {
      for (const match of value.matchAll(this.redactPattern)) {
        if (match.index < start && match.index + match[0].length > start) { start = match.index; break; }
      }
    }
    return { clean: this.redact(value.slice(0, start)), tail: value.slice(start) };
  }

  appendChatDelta(session: TourSession, channel: ChatChannel, messageId: string, delta: ChatDelta): void {
    if (this.session !== session || this.closing || this.archiving) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === messageId);
    if (!message || message.status === "ready" || message.status === "error") return;
    const key = channel + ":" + messageId;
    const pending: PendingChatDelta = this.chatDeltas.get(key) ?? { delta: {}, tails: {} };
    this.chatDeltas.set(key, pending);
    for (const [field, property] of [["contentDelta", "content"], ["reasoningDelta", "reasoning"]] as const) {
      if (!delta[field]) continue;
      const { clean, tail } = this.streamingRedaction((pending.tails[field] ?? "") + delta[field]);
      pending.tails[field] = tail;
      if (!clean) continue;
      message[property] = (message[property] ?? "") + clean;
      pending.delta[field] = (pending.delta[field] ?? "") + clean;
    }
    if (!pending.delta.contentDelta && !pending.delta.reasoningDelta) return;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    pending.timer ??= setTimeout(() => this.flushChatDelta(channel, message, false), 60);
    pending.timer.unref();
  }

  private flushChatDelta(channel: ChatChannel, message: ChatMessage, final: boolean): void {
    const key = channel + ":" + message.id;
    const pending = this.chatDeltas.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.timer = undefined;
    if (final) {
      this.chatDeltas.delete(key);
      for (const [field, property] of [["contentDelta", "content"], ["reasoningDelta", "reasoning"]] as const) {
        const tail = pending.tails[field];
        if (!tail) continue;
        const clean = this.redact(tail);
        message[property] = (message[property] ?? "") + clean;
        pending.delta[field] = (pending.delta[field] ?? "") + clean;
      }
    }
    if (pending.delta.contentDelta || pending.delta.reasoningDelta) {
      this.broadcast({ type: "chat.delta", channel, messageId: message.id, ...pending.delta });
      pending.delta = {};
    }
  }

  updateChatMessage(
    session: TourSession, channel: ChatChannel, id: string, patch: Partial<Omit<ChatMessage, "channel" | "id" | "role" | "timestamp">>
  ): ChatMessage | undefined {
    if (this.session !== session) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === id);
    if (!message) return;
    this.flushChatDelta(channel, message, true);
    Object.assign(message, patch);
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "chat.message", channel, message });
    return message;
  }

  setDossier(session: TourSession, dossier: SessionDossier): void {
    if (this.session !== session || session.activeSkillId !== dossier.skillId || session.steps.length !== dossier.stepCount) return;
    session.dossier = dossier;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.dossier", dossier });
  }

  selectSkill(session: TourSession, skillId: string): void {
    if (this.session !== session || session.activeSkillId === skillId) return;
    this.cancelDossier();
    this.cancelNarration();
    session.activeSkillId = skillId;
    session.dossier = undefined;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast(this.sessionEvent());
  }

  private dossierInput(session: TourSession): SessionDossierInput {
    return {
      session: { task: session.task, steps: session.steps, actorMessages: session.actorMessages },
      skill: this.skill(session.activeSkillId), language: this.config.narrator.language, importedPrompts: this.importedPrompts
    };
  }

  analyzeInstant(session: TourSession): SessionDossier | undefined {
    if (!session.steps.length || this.session !== session) return;
    const dossier = this.narrator.analyzeSessionInstant(this.dossierInput(session));
    this.setDossier(session, dossier);
    return dossier;
  }

  async narratorConfig(): Promise<NarratorLlmConfig> {
    const configured = this.config.narrator;
    const endpoint = configured.enabled ? await this.endpoint("narrator").catch(() => null) : null;
    return { ...configured, ...endpoint, enabled: Boolean(endpoint) };
  }

  async analyzeSession(session: TourSession, forceLlm = false): Promise<SessionDossier | undefined> {
    if (!session.steps.length || this.session !== session) return;
    if (!forceLlm && session.dossier?.source === "llm" && session.dossier.stepCount === session.steps.length) return session.dossier;
    const fallback = session.dossier?.stepCount === session.steps.length ? session.dossier : this.analyzeInstant(session);
    if (!this.config.narrator.enabled) return fallback;
    this.cancelDossier();
    const controller = new AbortController();
    this.dossierAbort = controller;
    const input = this.safe(this.dossierInput(session));
    const stepCount = session.steps.length;
    try {
      const config = await this.narratorConfig();
      if (!config.enabled || controller.signal.aborted) return session.dossier;
      const result = await this.narrator.analyzeSessionWithLlm(input, config, controller.signal);
      if (!controller.signal.aborted && this.session === session && session.steps.length === stepCount && result.source === "llm") {
        // Keep the selected ID stable even when a configured redaction overlaps its text.
        this.setDossier(session, { ...result, skillId: session.activeSkillId ?? DEFAULT_DISSECTION_SKILL_ID });
      }
      return session.dossier;
    } finally {
      if (this.dossierAbort === controller) this.dossierAbort = undefined;
    }
  }

  refreshDossier(session: TourSession): void {
    this.analyzeInstant(session);
    void this.analyzeSession(session).catch(() => undefined);
  }

  stop(): void {
    this.cancelActor();
    this.cancelNarration();
    if (this.session && ["running", "watching"].includes(this.session.status)) this.setStatus(this.session, "stopped");
  }

  clearSession(): Promise<void> {
    return this.transition(async () => {
      await this.archiveSession();
      this.session = null;
      this.deletedSessionId = undefined;
      this.broadcast(this.sessionEvent());
    });
  }

  setStatus(session: TourSession, status: TourSession["status"], error?: string): void {
    if (this.session !== session) return;
    session.status = status;
    session.error = error;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.status", status, error });
  }

  addStep(session: TourSession, input: TourStep, publish = true): void {
    if (this.session !== session) return;
    const step = { ...input, index: session.steps.length };
    step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
    session.steps.push(step);
    if (session.activeStepIndex < 0 || this.pendingTurnAnchor || (publish && session.liveFollow)) {
      session.activeStepIndex = step.index;
      this.pendingTurnAnchor = false;
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    if (publish) {
      this.broadcast({ type: "step.added", step, activeStepIndex: session.activeStepIndex });
      this.queueNarration(session, step.index);
      this.pumpNarrations(session);
    }
  }

  select(index: number, disableFollow = true): void {
    const session = this.session;
    if (!session || !Number.isSafeInteger(index) || index < 0 || index >= session.steps.length) {
      throw new InputError("Step not found", 404);
    }
    this.pendingTurnAnchor = false;
    session.activeStepIndex = index;
    if (disableFollow) session.liveFollow = false;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "step.active", activeStepIndex: index, liveFollow: session.liveFollow });
    this.prefetchNarration(session);
  }

  follow(enabled: boolean): void {
    const session = this.session;
    if (!session) return;
    this.pendingTurnAnchor = false;
    session.liveFollow = enabled;
    if (enabled) session.activeStepIndex = session.steps.length - 1;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "step.active", activeStepIndex: session.activeStepIndex, liveFollow: enabled });
    this.prefetchNarration(session);
  }

  private narratorInput(session: TourSession, step: TourStep): NarratorInput {
    return {
      ...step, task: session.task, stepIndex: step.index, graph: this.graph, language: this.config.narrator.language,
      priorStepSummaries: session.steps.slice(Math.max(0, step.index - 4), step.index).map((entry) => entry.toolSummary),
      skillInstructions: this.skill(session.activeSkillId).instructions,
      dossier: session.dossier && { goal: session.dossier.goal, summary: session.dossier.summary }
    };
  }

  private queueNarration(session: TourSession, index: number): void {
    if (this.closing || this.archiving || !this.config.narrator.enabled || !this.config.narrator.model
      || session.steps[index]?.narrator.source !== "heuristic" || this.activeNarrations.has(index)) return;
    this.pendingNarrations.add(index);
  }

  private prefetchNarration(session: TourSession): void {
    const index = session.activeStepIndex;
    if (index >= 0) {
      this.queueNarration(session, index);
      this.queueNarration(session, index + 1);
    }
    this.pumpNarrations(session);
  }

  private pumpNarrations(session: TourSession): void {
    if (this.session !== session || this.closing) return;
    const signal = this.narrationAbort.signal;
    while (this.activeNarrations.size < this.narrationConcurrency && this.pendingNarrations.size) {
      const selected = session.activeStepIndex;
      let next = [selected, selected + 1, selected + 2].find((index) => this.pendingNarrations.has(index));
      if (next === undefined) {
        let minimum = Infinity;
        for (const index of this.pendingNarrations) minimum = Math.min(minimum, index);
        next = minimum;
      }
      const index = next;
      this.pendingNarrations.delete(index);
      if (session.steps[index]?.narrator.source !== "heuristic") continue;
      this.activeNarrations.add(index);
      void this.narrate(session, index, signal).catch(() => undefined).finally(() => {
        if (signal.aborted || this.session !== session) return;
        this.activeNarrations.delete(index);
        this.pumpNarrations(session);
      });
    }
  }

  async narrate(session: TourSession, index: number, signal: AbortSignal = this.narrationAbort.signal): Promise<void> {
    if (this.session !== session || !session.steps[index]) throw new InputError("Step not found", 404);
    const step = session.steps[index];
    const configured = this.config.narrator;
    const endpoint = configured.enabled ? await this.endpoint("narrator") : null;
    if (signal.aborted || this.session !== session) return;
    const input = this.narratorInput(session, step);
    const narrator = endpoint
      ? await this.narrator.narrateWithLlm(this.safe(input), { ...endpoint, enabled: configured.enabled, language: configured.language }, signal)
      : this.narrator.narrateInstant(input);
    if (signal.aborted || this.session !== session) return;
    step.narrator = narrator;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "step.narrated", stepIndex: index, narrator });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.cancel();
    await this.sessionTransition;
    await this.flushSession();
  }
}
