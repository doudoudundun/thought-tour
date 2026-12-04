import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  DEFAULT_DISSECTION_SKILL_ID, loadDissectionSkills, NarratorEngine, resolveDissectionSkill,
  type DissectionSkill, type NarratorInput, type NarratorLlmConfig, type SessionDossierInput
} from "@thought-tour/narrator";
import {
  discoverDshProviders, getDefaultDshConfig, getDshRedactions, resolveDshEndpoint,
  type DshEndpoint, type DshSessionWatcher
} from "@thought-tour/trace-ingest";
import type {
  ChatChannel, ChatMessage, ClientsStatus, CodeGraph, DissectionSkillSummary, DshProviderPreset, DualModelConfig,
  DualModelConfigSummary, ModelEndpointConfig, ModelEndpointConfigSummary, ReasoningEffort, ServerWsEvent, SessionDossier,
  TourSession, TourSourceKind, TourStep, WorkbenchStateResponse
} from "@thought-tour/shared";

type Data = Record<string, unknown>;
type ClientRole = keyof ClientsStatus;
type EffectiveEndpoint = ModelEndpointConfig & { apiStyle?: DshEndpoint["apiStyle"] };

const EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);
const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../../../skills/", import.meta.url));

export interface StateOptions {
  configPath?: string;
  dshHome?: string;
  skillsDir?: string;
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
  private narrationQueue: Promise<void> = Promise.resolve();
  private narrationAbort = new AbortController();
  private readonly queuedNarrations = new Set<number>();
  private dossierAbort?: AbortController;
  narratorChatAbort = new AbortController();
  private importedPrompts: string[] = [];
  private pendingTurnAnchor = false;

  private constructor(
    private readonly configPath: string,
    readonly dshHome: string | undefined,
    private config: DualModelConfig,
    private providers: DshProviderPreset[],
    private readonly skills: DissectionSkill[]
  ) {}

  static async create(options: StateOptions = {}): Promise<WorkbenchState> {
    const path = options.configPath ?? join(homedir(), ".thought-tour", "config.json");
    const [initial, providers, skills] = await Promise.all([
      getDefaultDshConfig(options.dshHome), discoverDshProviders(options.dshHome),
      loadDissectionSkills(options.skillsDir ?? DEFAULT_SKILLS_DIR)
    ]);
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
          return updateEndpoint(existing, value, providers);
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
    const state = new WorkbenchState(path, options.dshHome, config, providers, skills);
    await state.refreshProviders();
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

  async refreshProviders(): Promise<void> {
    const [providers, dshSecrets] = await Promise.all([
      discoverDshProviders(this.dshHome), getDshRedactions(this.dshHome)
    ]);
    this.providers = providers;
    this.addSecrets(dshSecrets);
    for (const endpoint of [this.config.actor, this.config.narrator]) {
      this.addSecrets([endpoint.apiKey, ...Object.values(endpoint.headers ?? {})]);
    }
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
      await this.refreshProviders();
      const next = updateConfig(this.config, raw, this.providers);
      await writeConfig(this.configPath, next);
      for (const endpoint of [next.actor, next.narrator]) {
        this.addSecrets([endpoint.apiKey, ...Object.values(endpoint.headers ?? {})]);
      }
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
    this.narrationQueue = Promise.resolve();
    this.queuedNarrations.clear();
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
    this.importedPrompts = [];
    this.pendingTurnAnchor = false;
  }

  setGraph(graph: CodeGraph): void {
    if (this.session && this.session.repoRoot !== graph.repoRoot) {
      if (this.session.status === "idle" && !this.session.repoRoot) this.session.repoRoot = graph.repoRoot;
      else {
        this.cancel();
        this.session = null;
      }
    }
    this.graph = graph;
    this.broadcast({ type: "graph.ready", graph });
    this.broadcast(this.sessionEvent());
  }

  newSession(options: {
    title: string; task: string; repoRoot: string; sourceKind: TourSourceKind;
    status: TourSession["status"]; actorModel?: string; dshLogPath?: string;
  }, steps: TourStep[] = [], importedPrompts: string[] = []): TourSession {
    this.cancel();
    const now = new Date().toISOString();
    const session: TourSession = {
      ...options, id: randomUUID(), steps: [], activeStepIndex: steps.length ? 0 : -1,
      liveFollow: false, createdAt: now, updatedAt: now,
      activeSkillId: DEFAULT_DISSECTION_SKILL_ID, dossier: undefined, actorMessages: [], narratorMessages: [],
      narratorModel: this.config.narrator.enabled ? this.config.narrator.model || undefined : undefined
    };
    this.session = session;
    this.importedPrompts = importedPrompts;
    for (const step of steps) this.addStep(session, step, false);
    this.broadcast(this.sessionEvent());
    for (const step of session.steps.slice(0, 5)) this.queueNarration(session, step.index);
    return session;
  }

  ensureIdleSession(repoRoot: string): TourSession {
    if (this.session?.repoRoot === repoRoot) return this.session;
    return this.newSession({ title: "Untitled session", task: "", repoRoot, sourceKind: "local-guided", status: "idle" });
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
    this.broadcast({ type: "chat.message", channel: entry.channel, message });
    return message;
  }

  updateChatMessage(
    session: TourSession, channel: ChatChannel, id: string, patch: Partial<Omit<ChatMessage, "channel" | "id" | "role" | "timestamp">>
  ): ChatMessage | undefined {
    if (this.session !== session) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === id);
    if (!message) return;
    Object.assign(message, patch);
    session.updatedAt = new Date().toISOString();
    this.broadcast({ type: "chat.message", channel, message });
    return message;
  }

  setDossier(session: TourSession, dossier: SessionDossier): void {
    if (this.session !== session || session.activeSkillId !== dossier.skillId || session.steps.length !== dossier.stepCount) return;
    session.dossier = dossier;
    session.updatedAt = new Date().toISOString();
    this.broadcast({ type: "session.dossier", dossier });
  }

  selectSkill(session: TourSession, skillId: string): void {
    if (this.session !== session || session.activeSkillId === skillId) return;
    this.cancelDossier();
    this.cancelNarration();
    session.activeSkillId = skillId;
    session.dossier = undefined;
    session.updatedAt = new Date().toISOString();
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

  clearSession(): void {
    this.cancel();
    this.session = null;
    this.broadcast(this.sessionEvent());
  }

  setStatus(session: TourSession, status: TourSession["status"], error?: string): void {
    if (this.session !== session) return;
    session.status = status;
    session.error = error;
    session.updatedAt = new Date().toISOString();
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
    if (publish) {
      this.broadcast({ type: "step.added", step, activeStepIndex: session.activeStepIndex });
      this.queueNarration(session, step.index);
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
    this.broadcast({ type: "step.active", activeStepIndex: index, liveFollow: session.liveFollow });
    if (session.steps[index]?.narrator.source === "heuristic") {
      this.queueNarration(session, index);
    }
  }

  follow(enabled: boolean): void {
    const session = this.session;
    if (!session) return;
    this.pendingTurnAnchor = false;
    session.liveFollow = enabled;
    if (enabled) session.activeStepIndex = session.steps.length - 1;
    this.broadcast({ type: "step.active", activeStepIndex: session.activeStepIndex, liveFollow: enabled });
    if (enabled && session.activeStepIndex >= 0 && session.steps[session.activeStepIndex]?.narrator.source === "heuristic") {
      this.queueNarration(session, session.activeStepIndex);
    }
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
    if (!this.config.narrator.enabled || !this.config.narrator.model) return;
    if (this.queuedNarrations.has(index)) return;
    this.queuedNarrations.add(index);
    const signal = this.narrationAbort.signal;
    this.narrationQueue = this.narrationQueue.then(async () => {
      if (!signal.aborted) await this.narrate(session, index, signal);
    }).catch(() => undefined);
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
    this.broadcast({ type: "step.narrated", stepIndex: index, narrator });
  }

  close(): void { this.cancel(); }
}
