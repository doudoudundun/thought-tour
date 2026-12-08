import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  computeBlastRadius,
  deleteRepoMemoryEntry,
  distillMemoriesFromSession,
  formatRepoMemoriesForPrompt,
  recallRepoMemories,
  scanCodeGraph,
  type RecallRepoMemoryResult,
  type UpsertRepoMemoryResult
} from "@thought-tour/code-graph";
import {
  DEFAULT_DISSECTION_SKILL_ID,
  enrichDossierWithHeuristics,
  isMetaOnlyDiscardedHypothesis,
  loadDissectionSkills,
  NarratorEngine,
  resolveDissectionSkill,
  type DissectionSkill,
  type NarratorInput,
  type NarratorLlmConfig,
  type SessionDossierInput
} from "@thought-tour/narrator";
import {
  AcpSessionPool,
  defaultAgentHomes,
  discoverAcpAgents,
  discoverProviders,
  fetchRemoteProviderModels,
  getAcpAgentSpec,
  getDefaultDshConfig,
  getProviderRedactions,
  listWorkspaceFiles,
  probeAcpAgentModels,
  resolveAcpPresetCommand,
  resolveProviderConnection,
  resolveProviderEndpoint,
  runAcpTextPrompt,
  type AgentHomes,
  type AgentSessionWatcher,
  type DshEndpoint
} from "@thought-tour/trace-ingest";
import {
  pruneNoiseSteps,
  toFilteredNoiseRecord,
  type AcpAgentPreset,
  type AcpPermissionMode,
  type AcpTransportKind,
  type ActorExecutionOverride,
  type AgentSourceId,
  type ChatChannel,
  type ChatMessage,
  type ChatToolTrace,
  type ClientsStatus,
  type CodeGraph,
  type DissectionSkillSummary,
  type DshProviderPreset,
  type DualModelConfig,
  type LlmCallTelemetry,
  type ModelApiStyle,
  type NarratorNote,
  type RemoteModelListResponse,
  type RepoMemoryEntry,
  type ServerWsEvent,
  type SessionDossier,
  type SessionForkOrigin,
  type FilteredNoiseStepRecord,
  type StepNoiseClassification,
  type StepNoiseReason,
  type StepPinnedNote,
  type TourSession,
  type TourSourceKind,
  type TourStep,
  type WorkbenchStateResponse,
  type WorkspaceFilesResponse
} from "@thought-tour/shared";
import { ChatStreamBuffer, type ChatDelta } from "./chat-stream.js";
import {
  InputError,
  loadPersistedConfig,
  summarizeEndpoint,
  updateConfig,
  validEndpointUrl,
  writeConfig
} from "./config-store.js";
import { buildNarratorInput, NarrationScheduler } from "./narration-scheduler.js";
import { SecretVault } from "./secrets.js";
import { hasSessionContent, SESSION_ID, SessionHistory } from "./session-history.js";
import { SessionTelemetryTracker } from "./telemetry-store.js";
import { type ClientRole, WsClientHub } from "./ws-hub.js";

export { dataObject, InputError, validEndpointUrl } from "./config-store.js";

type EffectiveEndpoint = import("@thought-tour/shared").ModelEndpointConfig & {
  apiStyle?: DshEndpoint["apiStyle"];
};

export interface EffectiveAcpEndpoint {
  agentId?: string;
  command: string;
  args: string[];
  transport: AcpTransportKind;
  model?: string;
  permissionMode: AcpPermissionMode;
}

/** Resolves the built-in skills directory across source/ESM and bundled CJS VSIX builds. */
function resolveDefaultSkillsDir(): string {
  if (process.env.THOUGHT_TOUR_SKILLS_DIR) return process.env.THOUGHT_TOUR_SKILLS_DIR;
  const base = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
  const bundled = join(base, "../skills");
  if (existsSync(bundled)) return bundled;
  return join(base, "../../../skills");
}

export interface StateOptions {
  configPath?: string;
  dshHome?: string;
  claudeHome?: string;
  codexHome?: string;
  geminiHome?: string;
  skillsDir?: string;
  sessionsDir?: string;
  narrationConcurrency?: number;
}

/**
 * Facade and lifecycle coordinator for the ThoughtTour local daemon.
 * Delegates secret redaction, config persistence, WebSocket delivery, delta buffering,
 * background narration scheduling, and session disk history to focused helpers.
 */
export class WorkbenchState {
  graph: CodeGraph | null = null;
  session: TourSession | null = null;
  watcher?: AgentSessionWatcher;
  abort?: AbortController;
  readonly narrator = new NarratorEngine();
  private readonly secrets = new SecretVault();
  private readonly wsHub = new WsClientHub(this.secrets);
  private readonly chatStream: ChatStreamBuffer;
  private readonly narrationScheduler: NarrationScheduler;
  private readonly sessionHistory: SessionHistory;
  private readonly telemetryTracker = new SessionTelemetryTracker();
  private configQueue: Promise<unknown> = Promise.resolve();
  private providersRefreshedAt = -Infinity;
  private providerRefresh?: Promise<void>;
  private providers: DshProviderPreset[] = [];
  private acpAgents: AcpAgentPreset[] = [];
  private acpNarratorQueue: Promise<unknown> = Promise.resolve();
  readonly acpSessionPool = new AcpSessionPool();
  private sessionActorOverride?: { sessionId: string; override: ActorExecutionOverride };
  private skills: DissectionSkill[] = [];
  private skillRefresh?: { graph: CodeGraph | null; result: Promise<void> };
  private fileList?: { key: string; result: Promise<WorkspaceFilesResponse> };
  private sessionDirty = false;
  private sessionSaveTimer?: ReturnType<typeof setTimeout>;
  private sessionWrite = Promise.resolve();
  private sessionTransition: Promise<unknown> = Promise.resolve();
  private deletedSessionId?: string;
  private archiving = false;
  private closing = false;
  private dossierAbort?: AbortController;
  private lastDossierStepCount = 0;
  narratorChatAbort = new AbortController();
  private importedPrompts: string[] = [];
  private pendingTurnAnchor = false;
  private repoMemories: RepoMemoryEntry[] = [];

  private constructor(
    private readonly configPath: string,
    readonly agentHomes: AgentHomes,
    private config: DualModelConfig,
    private readonly skillsDir: string,
    sessionsDir: string,
    narrationConcurrency: number
  ) {
    this.sessionHistory = new SessionHistory(sessionsDir);
    this.narrationScheduler = new NarrationScheduler(narrationConcurrency);
    this.chatStream = new ChatStreamBuffer(this.secrets, (event) => this.wsHub.broadcast(event));
  }

  get clients(): Map<WebSocket, ClientRole | null> {
    return this.wsHub.clients;
  }

  get dshHome(): string | undefined {
    return this.agentHomes.dshHome;
  }

  static async create(options: StateOptions = {}): Promise<WorkbenchState> {
    const envHome = process.env.THOUGHT_TOUR_HOME?.trim();
    const defaultHome = envHome ? resolve(envHome) : join(homedir(), ".thought-tour");
    const path = options.configPath ?? join(defaultHome, "config.json");
    const hasExplicitHomes =
      options.dshHome !== undefined ||
      options.claudeHome !== undefined ||
      options.codexHome !== undefined ||
      options.geminiHome !== undefined;
    const agentHomes: AgentHomes = hasExplicitHomes
      ? {
          ...(options.dshHome !== undefined ? { dshHome: options.dshHome } : {}),
          ...(options.claudeHome !== undefined ? { claudeHome: options.claudeHome } : {}),
          ...(options.codexHome !== undefined ? { codexHome: options.codexHome } : {}),
          ...(options.geminiHome !== undefined ? { geminiHome: options.geminiHome } : {})
        }
      : defaultAgentHomes();
    const initial = await getDefaultDshConfig(agentHomes);
    const rawConcurrency = options.narrationConcurrency ?? 2;
    const concurrency = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.min(4, Math.trunc(rawConcurrency)))
      : 2;
    const state = new WorkbenchState(
      path,
      agentHomes,
      initial,
      options.skillsDir ?? resolveDefaultSkillsDir(),
      options.sessionsDir ?? join(dirname(path), "sessions"),
      concurrency
    );
    await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
    const config = await loadPersistedConfig(path, initial, state.providers, state.acpAgents);
    state.config = config;
    state.secrets.addConfig(config);
    return state;
  }

  readonly redact = (value: string): string => this.secrets.redact(value);

  safe<T>(value: T): T {
    return this.secrets.safe(value);
  }

  async refreshProviders(force = false): Promise<void> {
    if (this.providerRefresh) return this.providerRefresh;
    if (!force && Date.now() - this.providersRefreshedAt < 5_000) return;
    const result = Promise.all([
      discoverProviders(this.agentHomes),
      getProviderRedactions(this.agentHomes),
      discoverAcpAgents()
    ])
      .then(([providers, dshSecrets, acpAgents]) => {
        this.providers = providers;
        this.acpAgents = acpAgents;
        this.secrets.add(dshSecrets);
        this.secrets.addConfig(this.config);
        this.providersRefreshedAt = Date.now();
      })
      .finally(() => {
        this.providerRefresh = undefined;
      });
    this.providerRefresh = result;
    return result;
  }

  async refreshSkills(): Promise<void> {
    const graph = this.graph;
    if (this.skillRefresh?.graph === graph) return this.skillRefresh.result;
    const result = (async () => {
      const local = graph && join(graph.repoRoot, ".thought-tour", "skills");
      const extra = local && (await realpath(local).catch(() => undefined)) === local ? [local] : [];
      return loadDissectionSkills(this.skillsDir, extra);
    })()
      .then((skills) => {
        if (this.graph === graph && this.skillRefresh?.result === result) this.skills = skills;
      })
      .finally(() => {
        if (this.skillRefresh?.result === result) this.skillRefresh = undefined;
      });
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
    return this.wsHub.status;
  }

  configResponse(): {
    config: import("@thought-tour/shared").DualModelConfigSummary;
    dshProviders: DshProviderPreset[];
    acpAgents: AcpAgentPreset[];
  } {
    return {
      config: {
        actor: summarizeEndpoint(this.config.actor, this.providers, this.acpAgents),
        narrator: {
          ...summarizeEndpoint(this.config.narrator, this.providers, this.acpAgents),
          enabled: this.config.narrator.enabled,
          language: this.config.narrator.language,
          stepReasoningEffort: this.config.narrator.stepReasoningEffort
        }
      },
      dshProviders: this.providers,
      acpAgents: this.acpAgents
    };
  }

  snapshot(): WorkbenchStateResponse {
    return {
      graph: this.graph,
      session: this.session,
      ...this.configResponse(),
      clients: this.clientsStatus,
      skills: this.skillSummaries()
    };
  }

  skillSummaries(): DissectionSkillSummary[] {
    return this.skills.map(({ id, name, description, source, filePath, suggestedQuestions }) => ({
      id,
      name,
      description,
      source,
      filePath,
      suggestedQuestions
    }));
  }

  skill(skillId?: string): DissectionSkill {
    return resolveDissectionSkill(this.skills, skillId);
  }

  validateSkillId(raw: unknown): string {
    if (typeof raw !== "string" || !this.skills.some((skill) => skill.id === raw)) {
      throw new InputError("Unknown dissection skill");
    }
    return raw;
  }

  update(raw: unknown): Promise<void> {
    const update = this.configQueue.then(async () => {
      await this.refreshProviders(true);
      const next = updateConfig(this.config, raw, this.providers, this.acpAgents);
      await writeConfig(this.configPath, next);
      this.secrets.addConfig(next);
      this.config = next;
      this.narrationScheduler.cancel();
      this.cancelDossier();
    });
    this.configQueue = update.catch(() => undefined);
    return update;
  }

  manualApiKey(role?: "actor" | "narrator"): string {
    const roles: Array<"actor" | "narrator"> = role ? [role] : ["actor", "narrator"];
    for (const item of roles) {
      const configured = this.config[item];
      if (configured.source === "manual" && configured.apiKey) return configured.apiKey;
    }
    return "";
  }

  async fetchProviderModels(input: {
    source: "dsh" | "manual" | "acp";
    dshProviderId?: string;
    acpAgentId?: string;
    acpCommand?: string;
    acpArgs?: string[];
    baseUrl?: string;
    apiKey?: string;
    apiStyle?: ModelApiStyle;
    role?: "actor" | "narrator";
  }): Promise<RemoteModelListResponse> {
    if (input.source === "acp") {
      await this.refreshProviders(true);
      const preset = this.acpAgents.find((item) => item.id === input.acpAgentId) ?? getAcpAgentSpec(input.acpAgentId);
      const command = resolveAcpPresetCommand(preset, input.acpCommand);
      if (!command) {
        throw new InputError("ACP command is required", 400);
      }
      return this.safe(
        await probeAcpAgentModels({
          agentId: input.acpAgentId,
          command,
          args: input.acpArgs !== undefined ? input.acpArgs : preset?.args,
          transport: preset?.transport,
          cwd: this.graph?.repoRoot ?? process.cwd()
        })
      );
    }
    if (input.source === "dsh") {
      const providerId = input.dshProviderId?.trim();
      if (!providerId) throw new InputError("dshProviderId is required");
      await this.refreshProviders(true);
      const conn = await resolveProviderConnection(providerId, this.agentHomes);
      if (!conn) {
        throw new InputError("Provider is not configured or missing credentials", 400);
      }
      this.secrets.add([conn.apiKey, ...Object.values(conn.headers)]);
      return this.safe(await fetchRemoteProviderModels(conn));
    }

    const baseUrl = (input.baseUrl ?? "").trim();
    if (!baseUrl || !validEndpointUrl(baseUrl)) {
      throw new InputError("Invalid endpoint URL");
    }
    const providedKey = (input.apiKey ?? "").trim();
    const usableProvided =
      providedKey && !/^(?:[•*]+|\[redacted\])$/i.test(providedKey) ? providedKey : "";
    const savedKey = usableProvided ? "" : this.manualApiKey(input.role);
    const apiKey = usableProvided || savedKey;
    if (savedKey) this.secrets.add([savedKey]);

    const apiStyle: ModelApiStyle = input.apiStyle ?? "openai-completions";
    if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(apiStyle)) {
      throw new InputError("Invalid API style");
    }
    const headers =
      !usableProvided && input.role && this.config[input.role].source === "manual"
        ? this.config[input.role].headers ?? {}
        : {};
    const result = await fetchRemoteProviderModels({ baseUrl, apiKey, headers, apiStyle });
    if (apiKey || Object.keys(headers).length > 0) {
      const vault = new SecretVault();
      vault.add([apiKey, ...Object.values(headers)]);
      return this.safe(vault.safe(result));
    }
    return this.safe(result);
  }

  resolveAcpEndpoint(role: "actor" | "narrator"): EffectiveAcpEndpoint | null {
    const configured = this.config[role];
    if (configured.source !== "acp") return null;
    const preset = this.acpAgents.find((item) => item.id === configured.acpAgentId) ?? getAcpAgentSpec(configured.acpAgentId);
    const command = resolveAcpPresetCommand(preset, configured.acpCommand);
    if (!command) return null;
    const transport: AcpTransportKind = command === "claude-agent-acp" || command === "codex-acp"
      ? "acp-stdio"
      : preset?.transport ?? "acp-stdio";
    return {
      agentId: configured.acpAgentId,
      command,
      args: configured.acpArgs !== undefined ? [...configured.acpArgs] : [...(preset?.args ?? [])],
      transport,
      model: configured.model || undefined,
      permissionMode: configured.acpPermissionMode ?? "read-only"
    };
  }

  setSessionActorOverride(sessionId: string, override?: ActorExecutionOverride): void {
    this.sessionActorOverride = override ? { sessionId, override } : undefined;
  }

  getSessionActorOverride(sessionId?: string | null): ActorExecutionOverride | undefined {
    if (!sessionId || this.sessionActorOverride?.sessionId !== sessionId) return undefined;
    return this.sessionActorOverride.override;
  }

  resolveAcpOverride(override?: ActorExecutionOverride | null): EffectiveAcpEndpoint | null {
    if (!override || override.source !== "acp") return null;
    const preset = this.acpAgents.find((item) => item.id === override.acpAgentId) ?? getAcpAgentSpec(override.acpAgentId);
    const command = resolveAcpPresetCommand(preset, override.acpCommand);
    if (!command) return null;
    const transport: AcpTransportKind = command === "claude-agent-acp" || command === "codex-acp"
      ? "acp-stdio"
      : preset?.transport ?? "acp-stdio";
    return {
      agentId: override.acpAgentId,
      command,
      args: override.acpArgs !== undefined ? [...override.acpArgs] : [...(preset?.args ?? [])],
      transport,
      model: override.model?.trim() || undefined,
      permissionMode: override.acpPermissionMode ?? "yolo"
    };
  }

  async resolveApiOverride(override?: ActorExecutionOverride | null): Promise<EffectiveEndpoint | null> {
    if (!override) return null;
    if (override.source === "dsh" && override.dshProviderId) {
      const resolved = await resolveProviderEndpoint(override.dshProviderId, override.model ?? "", this.agentHomes);
      if (!resolved) return null;
      this.secrets.add([resolved.apiKey, ...Object.values(resolved.headers ?? {})]);
      return {
        source: "dsh",
        dshProviderId: override.dshProviderId,
        ...resolved
      };
    }
    if (override.source === "manual") {
      const base = await this.endpoint("actor");
      if (!base) return null;
      return override.model?.trim() ? { ...base, model: override.model.trim() } : base;
    }
    return null;
  }

  async endpoint(role: "actor" | "narrator"): Promise<EffectiveEndpoint | null> {
    const configured = this.config[role];
    if (configured.source === "acp") return null;
    if (configured.source === "manual") {
      return configured.baseUrl && configured.apiKey && configured.model ? configured : null;
    }
    if (!configured.dshProviderId) return null;
    const resolved = await resolveProviderEndpoint(configured.dshProviderId, configured.model, this.agentHomes);
    if (!resolved) return null;
    try {
      const parsed = new URL(resolved.baseUrl);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
        return null;
      }
    } catch {
      return null;
    }
    this.secrets.add([resolved.apiKey, ...Object.values(resolved.headers ?? {})]);
    return { ...configured, ...resolved };
  }

  send(socket: WebSocket, event: ServerWsEvent): void {
    this.wsHub.send(socket, event);
  }

  broadcast(event: ServerWsEvent): void {
    this.wsHub.broadcast(event);
  }

  sessionEvent(): ServerWsEvent {
    return { type: "session.state", graph: this.graph, session: this.session, clients: this.clientsStatus };
  }

  setClientRole(socket: WebSocket, role: ClientRole): void {
    this.wsHub.setRole(socket, role);
  }

  private cancelActor(): void {
    this.abort?.abort();
    this.abort = undefined;
    this.watcher?.stop();
    this.watcher = undefined;
  }

  private cancelDossier(): void {
    this.dossierAbort?.abort();
    this.dossierAbort = undefined;
  }

  private cancel(): void {
    this.cancelActor();
    this.narrationScheduler.cancel();
    this.cancelDossier();
    this.narratorChatAbort.abort();
    this.narratorChatAbort = new AbortController();
    this.chatStream.clear();
    this.importedPrompts = [];
    this.pendingTurnAnchor = false;
    this.lastDossierStepCount = 0;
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
    if (this.closing || !this.session || this.deletedSessionId === this.session.id || !hasSessionContent(this.session)) {
      return;
    }
    this.sessionDirty = true;
    clearTimeout(this.sessionSaveTimer);
    const stepCount = this.session.steps.length;
    const delayMs = stepCount > 120 ? 1500 : stepCount >= 40 ? 800 : 250;
    this.sessionSaveTimer = setTimeout(() => {
      void this.flushSession().catch(() => undefined);
    }, delayMs);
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
      do {
        await this.flushSession();
      } while (this.sessionDirty);
      if (this.closing) throw new InputError("Server is closing", 503);
    } finally {
      this.archiving = false;
    }
  }

  private async replaceGraph(graph: CodeGraph | null): Promise<void> {
    this.graph = graph;
    this.fileList = undefined;
    this.repoMemories = [];
    await this.refreshSkills();
    if (graph) {
      this.broadcast({ type: "graph.ready", graph });
      const recalled = await recallRepoMemories(graph.repoRoot, { graph }).catch(() => null);
      if (this.graph === graph && recalled) {
        this.repoMemories = recalled.active;
      }
    }
  }

  async recallRepoMemory(query?: string, focusFiles?: readonly string[]): Promise<RecallRepoMemoryResult> {
    if (!this.graph) throw new InputError("Select a workspace first", 409);
    const result = await recallRepoMemories(this.graph.repoRoot, {
      query,
      focusFiles,
      graph: this.graph
    });
    this.repoMemories = result.active;
    return result;
  }

  async distillActiveSessionMemory(session = this.session): Promise<UpsertRepoMemoryResult> {
    if (!this.graph) throw new InputError("Select a workspace first", 409);
    if (!session || session.repoRoot !== this.graph.repoRoot) {
      throw new InputError("No matching active session to distill", 409);
    }
    const result = await distillMemoriesFromSession(this.graph.repoRoot, session, this.graph);
    this.repoMemories = result.entries;
    return result;
  }

  async deleteRepoMemory(id: string): Promise<boolean> {
    if (!this.graph) throw new InputError("Select a workspace first", 409);
    const removed = await deleteRepoMemoryEntry(this.graph.repoRoot, id);
    if (removed) {
      this.repoMemories = this.repoMemories.filter((entry) => entry.id !== id);
    }
    return removed;
  }

  async promptRepoMemoryContext(query?: string, focusFiles?: readonly string[]): Promise<string> {
    if (!this.graph) return "";
    try {
      const result = await this.recallRepoMemory(query, focusFiles);
      return formatRepoMemoriesForPrompt(result.matched);
    } catch {
      return "";
    }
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

  async listSavedSessions(): Promise<import("@thought-tour/shared").SavedSessionSummary[]> {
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
      session.activeSkillId ||= DEFAULT_DISSECTION_SKILL_ID;
      const selected = Number.isFinite(session.activeStepIndex) ? Math.trunc(session.activeStepIndex) : 0;
      const turnBoundaryIndices = new Set<number>();
      for (const msg of session.actorMessages ?? []) {
        const from = msg.stepRange?.from;
        if (typeof from === "number" && Number.isSafeInteger(from) && from > 0) {
          turnBoundaryIndices.add(from);
        }
      }
      const pruned = pruneNoiseSteps(
        session.steps,
        turnBoundaryIndices.size ? { turnBoundaryIndices } : undefined
      );
      let sessionMutated = false;
      if (pruned.removedCount > 0) {
        session.steps = pruned.steps;
        session.filteredNoiseCount = (session.filteredNoiseCount ?? 0) + pruned.removedCount;
        const breakdown: Partial<Record<StepNoiseReason, number>> = {
          ...(session.filteredNoiseBreakdown ?? {})
        };
        for (const reason of ["loop-repeat", "hallucination", "empty-spin"] as const) {
          if (pruned.removedByReason[reason] > 0) {
            breakdown[reason] = (breakdown[reason] ?? 0) + pruned.removedByReason[reason];
          }
        }
        session.filteredNoiseBreakdown = breakdown;
        this.appendFilteredNoise(session, pruned.removedSteps);
        for (const msg of session.actorMessages ?? []) {
          if (!msg.stepRange) continue;
          const { from, to } = msg.stepRange;
          let mappedFrom: number | undefined;
          let mappedTo: number | undefined;
          for (let newIdx = 0; newIdx < pruned.keptOriginalIndices.length; newIdx++) {
            const origIdx = pruned.keptOriginalIndices[newIdx];
            if (origIdx >= from && origIdx <= to) {
              if (mappedFrom === undefined) mappedFrom = newIdx;
              mappedTo = newIdx;
            }
          }
          msg.stepRange =
            mappedFrom !== undefined && mappedTo !== undefined
              ? { from: mappedFrom, to: mappedTo }
              : undefined;
        }
        for (const msg of session.narratorMessages ?? []) {
          if (
            typeof msg.contextStepIndex === "number" &&
            Number.isSafeInteger(msg.contextStepIndex) &&
            msg.contextStepIndex >= 0
          ) {
            const oldIdx = msg.contextStepIndex;
            if (oldIdx < pruned.indexMap.length) {
              const mappedIdx = pruned.indexMap[oldIdx];
              msg.contextStepIndex =
                mappedIdx >= 0 && mappedIdx < session.steps.length ? mappedIdx : undefined;
            } else {
              msg.contextStepIndex = session.steps.length ? session.steps.length - 1 : undefined;
            }
          }
        }
        const mapped =
          selected >= 0 && selected < pruned.indexMap.length ? pruned.indexMap[selected] : selected;
        session.activeStepIndex = session.steps.length
          ? Math.min(session.steps.length - 1, Math.max(0, mapped))
          : -1;
        sessionMutated = true;
      } else {
        session.activeStepIndex = session.steps.length ? Math.min(session.steps.length - 1, Math.max(0, selected)) : -1;
      }
      this.session = session;
      this.telemetryTracker.restore(session.telemetry);
      this.deletedSessionId = undefined;
      this.lastDossierStepCount =
        !sessionMutated && session.dossier?.source === "llm" ? session.dossier.stepCount : 0;
      await this.replaceGraph(graph);
      if (session.steps.length > 0) {
        const normalizedIndices = new Set<number>();
        for (const step of session.steps) {
          if (this.normalizeGrepStepTarget(step, graph)) {
            normalizedIndices.add(step.index);
            sessionMutated = true;
          }
        }
        for (const step of session.steps) {
          if (step.narrator.status === "pending") {
            step.narrator = { ...step.narrator, status: "ready" };
            sessionMutated = true;
          }
          const nextStep = session.steps[step.index + 1];
          const shouldRefreshHeuristic =
            step.narrator.source === "heuristic" &&
            (sessionMutated || this.isStaleHeuristicNote(step.narrator));
          const shouldRefreshLlm =
            step.narrator.source === "llm" &&
            this.isStaleLlmNote(step, nextStep, pruned.removedCount > 0, normalizedIndices);
          if (shouldRefreshHeuristic || shouldRefreshLlm) {
            step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
            sessionMutated = true;
          }
        }
        if (sessionMutated) this.scheduleSessionSave();
        const input = this.dossierInput(session);
        if (
          !session.dossier ||
          sessionMutated ||
          /探索定位\s*·\s*tests\b/.test(session.dossier.summary) ||
          session.dossier.phases.some((phase) => /探索定位\s*·\s*tests\b/.test(phase.title))
        ) {
          session.dossier = this.narrator.analyzeSessionInstant(input);
        } else if (
          !session.dossier.subGoals ||
          !session.dossier.coverageStats ||
          !session.dossier.hypotheses ||
          !session.dossier.coverageGaps ||
          !session.dossier.phases.every((phase) => phase.stageKind !== undefined)
        ) {
          session.dossier = enrichDossierWithHeuristics(session.dossier, input);
        }
      }
      this.broadcast(this.sessionEvent());
      this.queueNarrationWindow(session, Math.max(0, session.activeStepIndex), 5);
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
        if (!(await this.sessionHistory.delete(id))) throw new InputError("Saved session not found", 404);
      } catch (error) {
        if (current) {
          this.deletedSessionId = previous;
          this.scheduleSessionSave();
        }
        throw error;
      }
    });
  }

  async loadSessionSnapshot(id: string): Promise<TourSession | null> {
    if (!SESSION_ID.test(id)) throw new InputError("Invalid session ID");
    if (this.session?.id === id) {
      return this.safe(structuredClone(this.session));
    }
    const loaded = await this.sessionHistory.load(id);
    return loaded ? this.safe(loaded) : null;
  }

  newSession(
    options: {
      title: string;
      task: string;
      repoRoot: string;
      sourceKind: TourSourceKind;
      agentSource?: AgentSourceId;
      status: TourSession["status"];
      actorModel?: string;
      dshLogPath?: string;
      forkOrigin?: SessionForkOrigin;
      filteredNoiseCount?: number;
      filteredNoiseBreakdown?: Partial<Record<StepNoiseReason, number>>;
      filteredNoiseSteps?: FilteredNoiseStepRecord[];
    },
    steps: TourStep[] = [],
    importedPrompts: string[] = []
  ): Promise<TourSession> {
    return this.transition(async () => {
      await this.archiveSession();
      return this.createSession(options, steps, importedPrompts);
    });
  }

  private createSession(
    options: Pick<
      TourSession,
      "title" | "task" | "repoRoot" | "sourceKind" | "agentSource" | "status" | "actorModel" | "dshLogPath" | "forkOrigin" | "filteredNoiseCount" | "filteredNoiseBreakdown" | "filteredNoiseSteps"
    >,
    steps: TourStep[] = [],
    importedPrompts: string[] = []
  ): TourSession {
    this.acpSessionPool.disposeAll();
    this.sessionActorOverride = undefined;
    const acpNarrator = this.config.narrator.enabled ? this.resolveAcpEndpoint("narrator") : null;
    const now = new Date().toISOString();
    const session: TourSession = {
      ...options,
      id: randomUUID(),
      steps: [],
      activeStepIndex: options.forkOrigin ? (steps.length ? steps.length - 1 : -1) : steps.length ? 0 : -1,
      liveFollow: false,
      createdAt: now,
      updatedAt: now,
      activeSkillId: DEFAULT_DISSECTION_SKILL_ID,
      dossier: undefined,
      actorMessages: [],
      narratorMessages: [],
      narratorModel: this.config.narrator.enabled
        ? (acpNarrator ? acpNarrator.model || `ACP:${acpNarrator.agentId ?? acpNarrator.command}` : this.config.narrator.model || undefined)
        : undefined
    };
    this.session = session;
    this.telemetryTracker.reset();
    this.deletedSessionId = undefined;
    this.lastDossierStepCount = 0;
    this.importedPrompts = importedPrompts;
    for (const step of steps) this.addStep(session, step, false);
    if (options.forkOrigin) {
      this.pendingTurnAnchor = steps.length > 0;
      session.activeStepIndex = steps.length ? steps.length - 1 : -1;
    }
    if (session.steps.length > 0) {
      session.dossier = this.narrator.analyzeSessionInstant(this.dossierInput(session));
    }
    this.broadcast(this.sessionEvent());
    this.queueNarrationWindow(session, Math.max(0, session.activeStepIndex), 5);
    this.pumpNarrations(session);
    return session;
  }

  ensureIdleSession(repoRoot: string): Promise<TourSession> {
    return this.transition(async () => {
      if (this.session?.repoRoot === repoRoot) return this.session;
      await this.archiveSession();
      return this.createSession({
        title: "Untitled session",
        task: "",
        repoRoot,
        sourceKind: "local-guided",
        status: "idle"
      });
    });
  }

  startActorTurn(
    session: TourSession,
    task: string,
    source: "open-cot-api" | "local-guided" | "acp-agent",
    actorModel?: string
  ): void {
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

  appendChatDelta(session: TourSession, channel: ChatChannel, messageId: string, delta: ChatDelta): void {
    if (this.session !== session || this.closing || this.archiving) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === messageId);
    if (!message) return;
    if (this.chatStream.appendDelta(channel, message, delta)) {
      session.updatedAt = new Date().toISOString();
      this.scheduleSessionSave();
    }
  }

  updateChatMessage(
    session: TourSession,
    channel: ChatChannel,
    id: string,
    patch: Partial<Omit<ChatMessage, "channel" | "id" | "role" | "timestamp">>
  ): ChatMessage | undefined {
    if (this.session !== session) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === id);
    if (!message) return;
    this.chatStream.flush(channel, message, true);
    Object.assign(message, patch);
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "chat.message", channel, message });
    return message;
  }

  appendChatToolTrace(session: TourSession, channel: ChatChannel, messageId: string, trace: ChatToolTrace): void {
    if (this.session !== session || this.closing || this.archiving) return;
    const messages = channel === "actor" ? session.actorMessages : session.narratorMessages;
    const message = messages?.find((entry) => entry.id === messageId);
    if (!message) return;
    const list = (message.toolTraces ??= []);
    const idx = list.findIndex((entry) => entry.id === trace.id);
    if (idx >= 0) list[idx] = trace;
    else list.push(trace);
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "chat.tool", channel, messageId, trace });
  }

  recordTelemetry(session: TourSession, entry: LlmCallTelemetry): void {
    if (this.session !== session || this.closing || this.archiving) return;
    const summary = this.telemetryTracker.record(this.safe(entry));
    session.telemetry = summary;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.telemetry", telemetry: summary });
  }

  setDossier(session: TourSession, dossier: SessionDossier): void {
    if (
      this.session !== session ||
      session.activeSkillId !== dossier.skillId ||
      session.steps.length !== dossier.stepCount
    ) {
      return;
    }
    session.dossier = dossier;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.dossier", dossier });
  }

  selectSkill(session: TourSession, skillId: string): void {
    if (this.session !== session || session.activeSkillId === skillId) return;
    this.cancelDossier();
    this.narrationScheduler.cancel();
    this.lastDossierStepCount = 0;
    session.activeSkillId = skillId;
    session.dossier = undefined;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast(this.sessionEvent());
  }

  private dossierInput(session: TourSession): SessionDossierInput {
    return {
      session: { task: session.task, steps: session.steps, actorMessages: session.actorMessages },
      skill: this.skill(session.activeSkillId),
      language: this.config.narrator.language,
      importedPrompts: this.importedPrompts,
      graph: this.graph
    };
  }

  analyzeInstant(session: TourSession): SessionDossier | undefined {
    if (!session.steps.length || this.session !== session) return;
    const dossier = this.narrator.analyzeSessionInstant(this.dossierInput(session));
    this.setDossier(session, dossier);
    return dossier;
  }

  async narratorConfig(
    session?: TourSession,
    outerSignal?: AbortSignal,
    mode?: "step" | "chat" | "dossier"
  ): Promise<NarratorLlmConfig> {
    const configured = this.config.narrator;
    const reasoningEffort = mode === "step" && configured.stepReasoningEffort
      ? configured.stepReasoningEffort
      : configured.reasoningEffort;
    const acp = configured.enabled ? this.resolveAcpEndpoint("narrator") : null;
    const targetSession = session ?? this.session;
    if (acp) {
      const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
        const next = this.acpNarratorQueue.then(fn, fn);
        this.acpNarratorQueue = next.catch(() => undefined);
        return next;
      };
      return {
        ...configured,
        reasoningEffort,
        model: acp.model || `${acp.agentId ?? "acp"}-cli`,
        enabled: true,
        ...(targetSession
          ? {
              onTelemetry: (entry: LlmCallTelemetry) => {
                this.recordTelemetry(targetSession, entry);
              }
            }
          : {}),
        customTransport: (messages, callSignal, onDelta) => {
          const combined = callSignal && outerSignal
            ? AbortSignal.any([outerSignal, callSignal])
            : (callSignal ?? outerSignal);
          return runSerialized(() => {
            if (combined?.aborted) {
              return Promise.reject(combined.reason ?? new Error("Aborted"));
            }
            return runAcpTextPrompt({
              agentId: acp.agentId,
              command: acp.command,
              args: acp.args,
              transport: acp.transport,
              model: acp.model,
              cwd: this.graph?.repoRoot ?? process.cwd(),
              permissionMode: acp.permissionMode,
              reasoningEffort,
              timeoutMs: 180_000,
              messages,
              signal: combined,
              redact: this.redact,
              onDelta
            });
          });
        }
      };
    }

    const endpoint = configured.enabled ? await this.endpoint("narrator").catch(() => null) : null;
    return {
      ...configured,
      ...endpoint,
      reasoningEffort,
      enabled: Boolean(endpoint),
      ...(targetSession
        ? {
            onTelemetry: (entry: LlmCallTelemetry) => {
              this.recordTelemetry(targetSession, entry);
            }
          }
        : {})
    };
  }

  private shouldRefreshLlmDossier(session: TourSession): boolean {
    if (!this.config.narrator.enabled || !session.steps.length || this.dossierAbort) return false;
    const count = session.steps.length;
    if (count < 4) return false;
    const interval = count <= 40 ? 4 : count <= 80 ? 8 : 12;
    return count - this.lastDossierStepCount >= interval;
  }

  async analyzeSession(session: TourSession, forceLlm = false): Promise<SessionDossier | undefined> {
    if (!session.steps.length || this.session !== session) return;
    if (!forceLlm && session.dossier?.source === "llm" && session.dossier.stepCount === session.steps.length) {
      return session.dossier;
    }
    const fallback =
      session.dossier?.stepCount === session.steps.length ? session.dossier : this.analyzeInstant(session);
    if (!this.config.narrator.enabled) return fallback;
    this.cancelDossier();
    const controller = new AbortController();
    this.dossierAbort = controller;
    const input = this.safe(this.dossierInput(session));
    const stepCount = session.steps.length;
    this.lastDossierStepCount = stepCount;
    try {
      const config = await this.narratorConfig(session, undefined, "dossier");
      if (!config.enabled || controller.signal.aborted) return session.dossier;
      const result = await this.narrator.analyzeSessionWithLlm(input, config, controller.signal);
      if (
        !controller.signal.aborted &&
        this.session === session &&
        session.steps.length === stepCount &&
        result.source === "llm"
      ) {
        // Keep the selected ID stable even when a configured redaction overlaps its text.
        this.setDossier(session, { ...result, skillId: session.activeSkillId ?? DEFAULT_DISSECTION_SKILL_ID });
      }
      return session.dossier;
    } finally {
      if (this.dossierAbort === controller) this.dossierAbort = undefined;
    }
  }

  refreshDossier(session: TourSession, options: { force?: boolean } = {}): void {
    this.analyzeInstant(session);
    void this.analyzeSession(session, options.force).catch(() => undefined);
  }

  stop(): void {
    if (this.session) {
      this.acpSessionPool.dispose(this.session.id);
    }
    this.cancelActor();
    this.narrationScheduler.cancel();
    if (this.session && ["running", "watching"].includes(this.session.status)) {
      this.setStatus(this.session, "stopped");
    }
  }

  clearSession(): Promise<void> {
    return this.transition(async () => {
      await this.archiveSession();
      this.acpSessionPool.disposeAll();
      this.sessionActorOverride = undefined;
      this.telemetryTracker.reset();
      this.session = null;
      this.deletedSessionId = undefined;
      this.lastDossierStepCount = 0;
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
    if (status === "completed" && session.steps.length > 0 && this.graph?.repoRoot === session.repoRoot) {
      void this.distillActiveSessionMemory(session).catch(() => undefined);
    }
  }

  private appendFilteredNoise(session: TourSession, records: readonly FilteredNoiseStepRecord[]): void {
    if (!records.length) return;
    session.filteredNoiseSteps = [...(session.filteredNoiseSteps ?? []), ...records].slice(-80);
  }

  recordFilteredNoise(session: TourSession, step: TourStep, noise: StepNoiseClassification): void {
    if (this.session !== session) return;
    session.filteredNoiseCount = (session.filteredNoiseCount ?? 0) + 1;
    session.filteredNoiseBreakdown = {
      ...(session.filteredNoiseBreakdown ?? {}),
      [noise.reason]: (session.filteredNoiseBreakdown?.[noise.reason] ?? 0) + 1
    };
    this.appendFilteredNoise(session, [toFilteredNoiseRecord(step, noise, step.index)]);
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({
      type: "session.noise",
      filteredNoiseCount: session.filteredNoiseCount,
      filteredNoiseBreakdown: session.filteredNoiseBreakdown,
      filteredNoiseSteps: session.filteredNoiseSteps ?? []
    });
  }

  addStep(session: TourSession, input: TourStep, publish = true): TourStep | undefined {
    if (this.session !== session) return undefined;
    const step = { ...input, index: session.steps.length };
    if (input.narrator?.source === "llm" && input.narrator.status === "ready") {
      step.narrator = structuredClone(input.narrator);
    } else {
      step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
    }
    session.steps.push(step);
    if (session.activeStepIndex < 0 || this.pendingTurnAnchor || (publish && session.liveFollow)) {
      session.activeStepIndex = step.index;
      this.pendingTurnAnchor = false;
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    if (publish) {
      this.broadcast({ type: "step.added", step, activeStepIndex: session.activeStepIndex });
      this.analyzeInstant(session);
      this.queueNarration(session, step.index);
      this.pumpNarrations(session);
      if (this.shouldRefreshLlmDossier(session)) {
        void this.analyzeSession(session).catch(() => undefined);
      }
    }
    return step;
  }

  addStepsBatch(session: TourSession, inputs: readonly TourStep[]): void {
    if (this.session !== session || !inputs.length) return;
    const startIndex = session.steps.length;
    const addedSteps: TourStep[] = [];
    for (const input of inputs) {
      const step = { ...input, index: session.steps.length };
      step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
      session.steps.push(step);
      addedSteps.push(step);
      if (session.activeStepIndex < 0 || this.pendingTurnAnchor || session.liveFollow) {
        session.activeStepIndex = step.index;
        this.pendingTurnAnchor = false;
      }
    }
    if (addedSteps.length === 1) {
      this.broadcast({ type: "step.added", step: addedSteps[0], activeStepIndex: session.activeStepIndex });
    } else if (addedSteps.length > 1) {
      this.broadcast({ type: "steps.batch", steps: addedSteps, activeStepIndex: session.activeStepIndex });
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.analyzeInstant(session);
    this.queueNarrationWindow(session, Math.max(0, session.activeStepIndex), 5);
    if (inputs.length <= 5) {
      for (let idx = startIndex; idx < session.steps.length; idx++) {
        this.queueNarration(session, idx);
      }
    }
    this.pumpNarrations(session);
    if (this.shouldRefreshLlmDossier(session)) {
      void this.analyzeSession(session).catch(() => undefined);
    }
  }

  pinStepNote(
    session: TourSession,
    stepIndex: number,
    input: { content: string; question?: string; sourceMessageId?: string }
  ): { note: StepPinnedNote; pinnedNotes: StepPinnedNote[] } {
    if (this.session !== session || !Number.isSafeInteger(stepIndex) || !session.steps[stepIndex]) {
      throw new InputError("Step not found", 404);
    }
    if (typeof input.content !== "string") throw new InputError("Invalid note content");
    const content = this.redact(input.content.trim().slice(0, 12_000));
    if (!content) throw new InputError("Invalid note content");
    if (input.question !== undefined && typeof input.question !== "string") {
      throw new InputError("Invalid note question");
    }
    if (input.sourceMessageId !== undefined && typeof input.sourceMessageId !== "string") {
      throw new InputError("Invalid source message ID");
    }
    const question = input.question ? this.redact(input.question.trim().slice(0, 1_000)) : undefined;
    const sourceMessageId = input.sourceMessageId?.trim().slice(0, 200) || undefined;
    const now = new Date().toISOString();
    const note: StepPinnedNote = {
      id: randomUUID(),
      content,
      ...(question ? { question } : {}),
      createdAt: now,
      ...(sourceMessageId ? { sourceMessageId } : {})
    };
    const step = session.steps[stepIndex];
    const pinnedNotes = [...(step.pinnedNotes ?? []), note].slice(-20);
    step.pinnedNotes = pinnedNotes;
    session.updatedAt = now;
    this.scheduleSessionSave();
    this.broadcast({ type: "step.notes", stepIndex, pinnedNotes });
    return { note, pinnedNotes };
  }

  unpinStepNote(session: TourSession, stepIndex: number, noteId: string): StepPinnedNote[] {
    if (this.session !== session || !Number.isSafeInteger(stepIndex) || !session.steps[stepIndex]) {
      throw new InputError("Step not found", 404);
    }
    const step = session.steps[stepIndex];
    const pinnedNotes = (step.pinnedNotes ?? []).filter((note) => note.id !== noteId);
    step.pinnedNotes = pinnedNotes;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "step.notes", stepIndex, pinnedNotes });
    return pinnedNotes;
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
    return buildNarratorInput({
      session,
      step,
      graph: this.graph,
      language: this.config.narrator.language,
      skillInstructions: this.skill(session.activeSkillId).instructions,
      repoMemories: this.repoMemories
    });
  }

  private normalizeGrepStepTarget(step: TourStep, graph: CodeGraph | null): boolean {
    if (step.actionKind !== "grep" || !step.primaryFile) return false;
    const noisePathRe =
      /(?:^|\/)(?:tests?|__tests__|spec|specs|runs|scripts|fixtures|examples|artifacts|mocks?|bench|benchmarks|tmp|temp|build|dist|out|cache)\/|^(?:tests?|runs|tmp|temp)\/|(?:^|\/)(?:test_[^/]+|[^/]+(?:_test|\.test|\.spec)\.[^/]+)$/i;
    if (!noisePathRe.test(step.primaryFile)) return false;
    const coreHit = (step.searchHits ?? []).find((hit) => hit.file && !noisePathRe.test(hit.file));
    if (!coreHit) return false;

    step.primaryFile = coreHit.file;
    if (typeof coreHit.line === "number" && coreHit.line > 0) {
      step.focusRange = { startLine: coreHit.line, endLine: coreHit.line };
    }
    const coreFiles = step.targetFiles.filter((f) => f && !noisePathRe.test(f));
    const noiseFiles = step.targetFiles.filter((f) => f && noisePathRe.test(f));
    step.targetFiles = [...new Set([coreHit.file, ...coreFiles, ...noiseFiles])];
    if (step.discoveredFiles?.length) {
      const coreDisc = step.discoveredFiles.filter((d) => !noisePathRe.test(d.file));
      const noiseDisc = step.discoveredFiles.filter((d) => noisePathRe.test(d.file));
      step.discoveredFiles = [...coreDisc, ...noiseDisc];
    }
    if (graph) {
      step.blastRadiusFiles = computeBlastRadius(graph, coreHit.file).downstream;
    }
    return true;
  }

  private isStaleLlmNote(
    step: TourStep,
    nextStep: TourStep | undefined,
    timelinePruned: boolean,
    normalizedIndices: ReadonlySet<number>
  ): boolean {
    const note = step.narrator;
    if (note.source !== "llm") return false;
    if (normalizedIndices.has(step.index) || (nextStep && normalizedIndices.has(nextStep.index))) {
      return true;
    }
    const nextUsage = note.nextStepUsage ?? "";
    if (nextStep && nextUsage) {
      const expectedNextNo = nextStep.index + 1;
      for (const match of nextUsage.matchAll(/#(\d+)\b/g)) {
        const cited = Number(match[1]);
        if (Number.isFinite(cited) && cited !== expectedNextNo) {
          return true;
        }
      }
      if (
        nextStep.toolName !== "get_repo_overview" &&
        /(?:回看全仓模块概览|全仓模块概览)/.test(nextUsage)
      ) {
        return true;
      }
      if (/片段外符号\s+sleep\b/.test(nextUsage)) {
        return true;
      }
    }
    if (note.discardedHypothesis && isMetaOnlyDiscardedHypothesis(note.discardedHypothesis)) {
      return true;
    }
    if (timelinePruned && nextStep && /#\d+/.test(nextUsage)) {
      return true;
    }
    return false;
  }

  private isStaleHeuristicNote(note: TourStep["narrator"]): boolean {
    if (note.source !== "heuristic") return false;
    const hay = [note.title, note.why, note.whatFound, ...(note.pitfalls ?? [])].join("\n");
    return (
      hay.includes("[Loop Guard:") ||
      hay.includes("读入并提取上下文：") ||
      hay.includes("静态工作区依赖图已截断") ||
      hay.includes("扫描目录定位入口结构") ||
      hay.includes("全库检索关键符号与调用点") ||
      /(?:working memory checkpoint|the task is vague|let me look at|let's read|let's check)/i.test(hay)
    );
  }

  private hasConfiguredNarratorTarget(): boolean {
    return (
      this.config.narrator.enabled &&
      (Boolean(this.config.narrator.model?.trim()) || Boolean(this.resolveAcpEndpoint("narrator")))
    );
  }

  private canQueueStep(session: TourSession, index: number): boolean {
    return (
      !this.closing &&
      !this.archiving &&
      this.hasConfiguredNarratorTarget() &&
      session.steps[index]?.narrator.source === "heuristic"
    );
  }

  private queueNarration(session: TourSession, index: number): void {
    this.narrationScheduler.queue(index, (idx) => this.canQueueStep(session, idx));
  }

  queueNarrationBatch(session: TourSession, indices: number[]): number[] {
    if (this.session !== session) return [];
    const queued: number[] = [];
    for (const index of new Set(indices)) {
      if (!Number.isSafeInteger(index)) continue;
      if (this.narrationScheduler.queue(index, (idx) => this.canQueueStep(session, idx))) {
        queued.push(index);
      }
    }
    this.pumpNarrations(session);
    return queued;
  }

  private queueNarrationWindow(session: TourSession, center: number, maxCount = 5): void {
    this.narrationScheduler.queueWindow(center, session.steps.length, (idx) => this.canQueueStep(session, idx), maxCount);
  }

  private prefetchNarration(session: TourSession): void {
    this.narrationScheduler.prefetch(
      session.activeStepIndex,
      (idx) => this.canQueueStep(session, idx),
      this.narrationHost(session)
    );
  }

  private pumpNarrations(session: TourSession): void {
    this.narrationScheduler.pump(this.narrationHost(session));
  }

  private narrationHost(session: TourSession) {
    return {
      isAlive: () => !this.closing && this.session === session,
      getSelectedIndex: () => session.activeStepIndex,
      canNarrateStep: (idx: number) => session.steps[idx]?.narrator.source === "heuristic",
      narrateStep: (idx: number, signal: AbortSignal) => this.narrate(session, idx, signal)
    };
  }

  async narrate(
    session: TourSession,
    index: number,
    signal: AbortSignal = this.narrationScheduler.signal
  ): Promise<void> {
    if (this.session !== session || !session.steps[index]) throw new InputError("Step not found", 404);
    const step = session.steps[index];
    const llmConfig = await this.narratorConfig(session, signal, "step");
    if (signal.aborted || this.session !== session) return;
    const input = this.narratorInput(session, step);
    const prevStatus = step.narrator.status;
    const restoredStatus = prevStatus === "pending" ? "ready" : prevStatus;
    let markedPending = false;
    if (llmConfig.enabled) {
      markedPending = true;
      step.narrator = { ...step.narrator, status: "pending" };
      this.broadcast({ type: "step.narration_status", stepIndex: index, status: "pending" });
    }
    const resetPendingStatus = () => {
      if (!markedPending || step.narrator.status !== "pending") return;
      step.narrator = { ...step.narrator, status: restoredStatus };
      if (this.session === session) {
        this.scheduleSessionSave();
        this.broadcast({ type: "step.narration_status", stepIndex: index, status: restoredStatus });
      }
    };
    let narrator: NarratorNote;
    try {
      narrator = llmConfig.enabled
        ? await this.narrator.narrateWithLlm(this.safe(input), llmConfig, signal)
        : this.narrator.narrateInstant(input);
    } catch (error) {
      resetPendingStatus();
      throw error;
    }
    if (signal.aborted || this.session !== session) {
      resetPendingStatus();
      return;
    }
    step.narrator = narrator;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "step.narrated", stepIndex: index, narrator });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.cancel();
    this.acpSessionPool.disposeAll();
    this.sessionActorOverride = undefined;
    await this.sessionTransition;
    await this.flushSession();
  }
}
