import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { WebSocket } from "ws";
import {
  computeBlastRadius,
  deleteRepoMemoryEntry,
  distillMemoriesFromSession,
  formatRepoMemoriesForPrompt,
  normalizeGraphRefreshPath,
  recallRepoMemories,
  refreshRepositoryGraphFiles,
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
  AgentSessionWatcher,
  createDiffFileContentResolver,
  disposeAcpTextPool,
  fetchRemoteProviderModels,
  filterCommandFailureLocations,
  filterRepositoryEditDiff,
  getAcpAgentSpec,
  listWorkspaceFiles,
  normalizeCandidateRepoPath,
  parseAgentSessionFile,
  probeAcpAgentModels,
  resolveAcpPresetCommand,
  resolveAllowedAgentSessionPath,
  resolveProviderConnection,
  resolveProviderEndpoint,
  runAcpTextPrompt,
  type AgentHomes,
  type DshSessionWatchUpdateMeta,
  type DshEndpoint
} from "@thought-tour/trace-ingest";
import {
  auditDossierQuality,
  auditNarratorNote,
  auditSessionQuality,
  classifyStepNoise,
  compactTurnPrompt,
  DEFAULT_WINDOW_ID,
  extractStepEditDiff,
  hasSecretPathSegment,
  isInjectedUserPrompt,
  isNoisePath,
  parseInteractiveTourHtml,
  pruneNoiseSteps,
  reorderStepsForReading,
  resolveStepCommandVerification,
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
  type ConversationTurnSummary,
  type DissectionSkillSummary,
  type DshProviderPreset,
  type DualModelConfig,
  type LlmCallTelemetry,
  type ModelApiStyle,
  type NarratorNote,
  type ReasoningEffort,
  type RemoteModelListResponse,
  type RepoMemoryEntry,
  type ReviewAnnotation,
  type ReviewAnnotationKind,
  type SavedSessionSummary,
  type ServerWsEvent,
  type SessionDossier,
  type SessionForkOrigin,
  type SessionSearchResponse,
  type FilteredNoiseStepRecord,
  type StepNoiseClassification,
  type StepNoiseReason,
  type StepPinnedNote,
  type SubagentRunSummary,
  type TourSession,
  type TourSourceKind,
  type TourStep,
  type WorkbenchStateResponse,
  type WorkspaceFilesResponse,
  type WorkspaceWindowSummary
} from "@thought-tour/shared";
import { ChatStreamBuffer, type ChatDelta } from "./chat-stream.js";
import { InputError, sameManualEndpoint, usableManualKey, validEndpointUrl } from "./config-store.js";
import { buildNarratorInput, NarrationScheduler } from "./narration-scheduler.js";
import { SecretVault } from "./secrets.js";
import { compactSubagentRuns, hasSessionContent, SESSION_ID, SessionHistory } from "./session-history.js";
import { buildSessionNetDiff, buildWorkspaceGitDiff, type SessionNetDiff } from "./session-net-diff.js";
import {
  SharedWorkbenchHub,
  type ConfigResponsePayload,
  type StateOptions
} from "./shared-hub.js";
import { SessionTelemetryTracker } from "./telemetry-store.js";
import { type ClientRole, WsClientHub } from "./ws-hub.js";

export { dataObject, InputError, validEndpointUrl } from "./config-store.js";
export type { StateOptions } from "./shared-hub.js";

export interface WorkbenchWindowHooks {
  listWindows(): WorkspaceWindowSummary[];
  onSummaryChanged(): void;
  flushAllSessions(): Promise<void>;
  findSessionOwner(sessionId: string): WorkspaceWindowSummary | undefined;
  claimSession(sessionId: string, windowId: string): () => void;
  assertSessionNotOpenElsewhere(sessionId: string, windowId: string): void;
  isSessionActiveOrClaimed?(sessionId: string): boolean;
  getActiveSession(sessionId: string): TourSession | undefined;
}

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

/**
 * Facade and lifecycle coordinator for a single ThoughtTour workspace window.
 * Shared daemon state (config persistence, provider cache, secrets, session history,
 * global LLM narration concurrency cap) is delegated to SharedWorkbenchHub.
 */
export class WorkbenchState {
  graph: CodeGraph | null = null;
  session: TourSession | null = null;
  watcher?: AgentSessionWatcher;
  abort?: AbortController;
  readonly narrator = new NarratorEngine();
  private readonly wsHub: WsClientHub;
  private readonly chatStream: ChatStreamBuffer;
  private readonly narrationScheduler: NarrationScheduler;
  private readonly telemetryTracker = new SessionTelemetryTracker();
  readonly acpSessionPool = new AcpSessionPool();
  private sessionActorOverride?: { sessionId: string; override: ActorExecutionOverride };
  private skills: DissectionSkill[] = [];
  private skillRefresh?: { graph: CodeGraph | null; result: Promise<void> };
  private fileList?: { key: string; result: Promise<WorkspaceFilesResponse> };
  private readonly pendingGraphRefreshFiles = new Set<string>();
  private graphRefreshTimer?: ReturnType<typeof setTimeout>;
  private graphRefreshRun: Promise<void> = Promise.resolve();
  private graphRefreshEpoch = 0;
  private activeFileWatcher?: FSWatcher;
  private activeWatchedDir?: string;
  private activeWatchedTarget?: { repoRoot: string; relPath: string; fileName: string };
  private activeFileDebounceTimer?: ReturnType<typeof setTimeout>;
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
  private readonly unsubConfig: () => void;

  private constructor(
    readonly windowId: string,
    readonly hub: SharedWorkbenchHub,
    private readonly windowHooks?: WorkbenchWindowHooks
  ) {
    this.wsHub = new WsClientHub(hub.secrets);
    this.narrationScheduler = new NarrationScheduler(hub.narrationConcurrency, hub.narrationPool);
    this.chatStream = new ChatStreamBuffer(hub.secrets, (event) => this.wsHub.broadcast(event));
    this.unsubConfig = hub.onConfigUpdated((payload) => {
      this.narrationScheduler.cancel();
      this.cancelDossier();
      this.broadcast({ type: "config.updated", ...payload });
    });
  }

  private get config(): DualModelConfig {
    return this.hub.config;
  }

  private get providers(): DshProviderPreset[] {
    return this.hub.providers;
  }

  private get acpAgents(): AcpAgentPreset[] {
    return this.hub.acpAgents;
  }

  private get secrets(): SecretVault {
    return this.hub.secrets;
  }

  private get sessionHistory(): SessionHistory {
    return this.hub.sessionHistory;
  }

  private get skillsDir(): string {
    return this.hub.skillsDir;
  }

  get agentHomes(): AgentHomes {
    return this.hub.agentHomes;
  }

  get clients(): Map<WebSocket, ClientRole | null> {
    return this.wsHub.clients;
  }

  get dshHome(): string | undefined {
    return this.hub.agentHomes.dshHome;
  }

  static async create(options: StateOptions = {}): Promise<WorkbenchState> {
    const hub = await SharedWorkbenchHub.create(options);
    return WorkbenchState.createWithHub(DEFAULT_WINDOW_ID, hub);
  }

  static async createWithHub(
    windowId: string,
    hub: SharedWorkbenchHub,
    windowHooks?: WorkbenchWindowHooks
  ): Promise<WorkbenchState> {
    const state = new WorkbenchState(windowId, hub, windowHooks);
    await state.refreshSkills();
    return state;
  }

  readonly redact = (value: string): string => this.hub.redact(value);

  safe<T>(value: T): T {
    return this.hub.safe(value);
  }

  refreshProviders(force = false): Promise<void> {
    return this.hub.refreshProviders(force);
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

  configResponse(): ConfigResponsePayload {
    return this.hub.configResponse();
  }

  snapshot(): WorkbenchStateResponse {
    const windows = this.windowHooks?.listWindows();
    return {
      windowId: this.windowId,
      ...(windows ? { windows } : {}),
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
    return this.hub.updateConfig(raw);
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
    headers?: Record<string, string> | null;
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
    const apiStyle: ModelApiStyle = input.apiStyle ?? "openai-completions";
    if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(apiStyle)) {
      throw new InputError("Invalid API style");
    }
    const providedKey = usableManualKey((input.apiKey ?? "").trim());
    const saved = input.role ? this.config[input.role] : undefined;
    const reuse = !providedKey && saved && sameManualEndpoint(saved, baseUrl, apiStyle) ? saved : undefined;
    const apiKey = providedKey || reuse?.apiKey || "";
    const headers = (input.headers === undefined ? reuse?.headers : input.headers) ?? {};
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
    this.windowHooks?.onSummaryChanged();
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

  flushSession(): Promise<void> {
    clearTimeout(this.sessionSaveTimer);
    this.sessionSaveTimer = undefined;
    const session = this.session;
    if (!this.sessionDirty || !session || this.deletedSessionId === session.id) return this.sessionWrite;
    this.sessionDirty = false;
    const write = this.sessionHistory
      .save(session.id, this.safe(session), {
        isProtected: (candidateId) => Boolean(this.windowHooks?.isSessionActiveOrClaimed?.(candidateId))
      })
      .catch((error) => {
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
    this.clearGraphRefresh();
    this.stopActiveFileWatch();
    this.graph = graph;
    this.fileList = undefined;
    this.repoMemories = [];
    await this.refreshSkills();
    if (graph && this.graph === graph) {
      this.broadcast({ type: "graph.ready", graph });
      const recalled = await recallRepoMemories(graph.repoRoot, { graph }).catch(() => null);
      if (this.graph === graph && recalled) {
        this.repoMemories = recalled.active;
      }
    }
  }

  private clearGraphRefresh(): void {
    clearTimeout(this.graphRefreshTimer);
    this.graphRefreshTimer = undefined;
    this.pendingGraphRefreshFiles.clear();
    this.graphRefreshEpoch++;
  }

  /**
   * Watches the parent directory of the single currently inspected file so external
   * IDE/terminal saves (including atomic rename saves) push `{ type: "file.changed" }`
   * to CodeViewer and trigger incremental CodeGraph hot-refresh with zero FD leaks.
   */
  watchActiveFile(repoRoot: string, relPath: string): void {
    if (this.closing || !repoRoot || !relPath || hasSecretPathSegment(relPath)) return;
    if (this.graph?.repoRoot !== repoRoot) return;
    const normalizedRel = relPath.replace(/\\/g, "/");
    if (
      this.activeWatchedTarget?.repoRoot === repoRoot &&
      this.activeWatchedTarget.relPath === normalizedRel &&
      this.activeFileWatcher
    ) {
      return;
    }

    const absPath = join(repoRoot, normalizedRel);
    const parentDir = dirname(absPath);
    const fileName = basename(absPath);
    if (!fileName) return;

    this.activeWatchedTarget = { repoRoot, relPath: normalizedRel, fileName };
    if (this.activeFileWatcher && this.activeWatchedDir === parentDir) {
      return;
    }

    this.closeActiveFileWatcherOnly();
    try {
      const watcher = watch(parentDir, { persistent: false }, (_eventType, changedName) => {
        const target = this.activeWatchedTarget;
        if (this.closing || !target || this.graph?.repoRoot !== target.repoRoot) return;
        if (changedName) {
          const nameStr = typeof changedName === "string" ? changedName : String(changedName);
          const matches =
            process.platform === "win32" || process.platform === "darwin"
              ? nameStr.toLowerCase() === target.fileName.toLowerCase()
              : nameStr === target.fileName;
          if (!matches) return;
        }
        clearTimeout(this.activeFileDebounceTimer);
        this.activeFileDebounceTimer = setTimeout(() => {
          this.activeFileDebounceTimer = undefined;
          const current = this.activeWatchedTarget;
          if (this.closing || !current || this.graph?.repoRoot !== current.repoRoot) return;
          this.broadcast({ type: "file.changed", relPath: current.relPath });
          this.scheduleGraphRefreshForPaths([current.relPath]);
        }, 180);
        this.activeFileDebounceTimer.unref();
      });
      watcher.on("error", () => {
        this.stopActiveFileWatch();
      });
      this.activeFileWatcher = watcher;
      this.activeWatchedDir = parentDir;
    } catch {
      this.stopActiveFileWatch();
    }
  }

  private closeActiveFileWatcherOnly(): void {
    clearTimeout(this.activeFileDebounceTimer);
    this.activeFileDebounceTimer = undefined;
    if (this.activeFileWatcher) {
      try {
        this.activeFileWatcher.close();
      } catch {
        // ignore close errors
      }
      this.activeFileWatcher = undefined;
    }
    this.activeWatchedDir = undefined;
  }

  stopActiveFileWatch(): void {
    this.activeWatchedTarget = undefined;
    this.closeActiveFileWatcherOnly();
  }

  private scheduleGraphRefreshForPaths(rawPaths: readonly string[]): void {
    const root = this.graph?.repoRoot;
    if (this.closing || !root) return;

    let touched = false;
    for (const path of rawPaths) {
      if (!path) continue;
      const relative = normalizeCandidateRepoPath(path, root);
      const normalized = relative && normalizeGraphRefreshPath(relative);
      if (!normalized) continue;
      this.pendingGraphRefreshFiles.add(normalized);
      touched = true;
    }
    if (!touched) return;

    const epoch = this.graphRefreshEpoch;
    clearTimeout(this.graphRefreshTimer);
    this.graphRefreshTimer = setTimeout(() => {
      this.graphRefreshTimer = undefined;
      const files = [...this.pendingGraphRefreshFiles];
      this.pendingGraphRefreshFiles.clear();
      // Serialize scans so a slower refresh cannot overwrite a later one or race its cache write.
      this.graphRefreshRun = this.graphRefreshRun.then(async () => {
        const currentGraph = this.graph;
        if (this.closing || epoch !== this.graphRefreshEpoch || currentGraph?.repoRoot !== root) return;
        const graph = await refreshRepositoryGraphFiles(currentGraph, files);
        if (this.closing || epoch !== this.graphRefreshEpoch || this.graph !== currentGraph
          || graph.repoRoot !== root || graph === currentGraph) return;
        this.graph = graph;
        this.fileList = undefined;
        this.broadcast({ type: "graph.ready", graph });
      }).catch(() => undefined);
    }, 800);
    this.graphRefreshTimer.unref();
  }

  private scheduleGraphRefreshForSteps(steps: readonly TourStep[]): void {
    const root = this.graph?.repoRoot;
    if (this.closing || !root || this.session?.repoRoot !== root) return;

    const rawPaths: string[] = [];
    for (const step of steps) {
      if (step.actionKind !== "edit" && step.actionKind !== "write") continue;
      for (const path of [step.primaryFile, ...step.targetFiles, ...(step.editDiff?.files.map((file) => file.filePath) ?? [])]) {
        if (path) rawPaths.push(path);
      }
    }
    if (rawPaths.length) this.scheduleGraphRefreshForPaths(rawPaths);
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
      this.windowHooks?.onSummaryChanged();
    });
  }

  async listSavedSessions(): Promise<SavedSessionSummary[]> {
    if (this.windowHooks) {
      await this.windowHooks.flushAllSessions();
    } else {
      await this.flushSession();
    }
    const list = await this.sessionHistory.list();
    if (!this.windowHooks) return list;
    return list.map((item) => {
      const owner = this.windowHooks?.findSessionOwner(item.id);
      return owner ? { ...item, openInWindowId: owner.id } : item;
    });
  }

  async searchSavedSessions(
    query: string,
    options: { repoRoot?: string; limit?: number } = {}
  ): Promise<SessionSearchResponse> {
    if (this.windowHooks) {
      await this.windowHooks.flushAllSessions();
    } else {
      await this.flushSession();
    }
    const result = await this.sessionHistory.search(query, options);
    if (!this.windowHooks) return this.safe(result);
    return this.safe({
      ...result,
      hits: result.hits.map((hit) => {
        const owner = this.windowHooks?.findSessionOwner(hit.session.id);
        return owner
          ? { ...hit, session: { ...hit.session, openInWindowId: owner.id } }
          : hit;
      })
    });
  }

  async getSessionNetDiff(): Promise<SessionNetDiff> {
    const session = this.session;
    if (!session) throw new InputError("No active session", 404);
    return this.safe(await buildSessionNetDiff(session, this.redact));
  }

  async getWorkspaceGitDiff(
    options: { scope?: import("@thought-tour/shared").WorkspaceGitDiffScope; ref?: string } = {}
  ): Promise<import("@thought-tour/shared").WorkspaceGitDiffResponse> {
    const repoRoot = this.graph?.repoRoot ?? this.session?.repoRoot;
    if (!repoRoot) throw new InputError("Select a workspace first", 409);
    return this.safe(await buildWorkspaceGitDiff(repoRoot, options, this.redact));
  }

  private backfillStepChanges(session: TourSession): boolean {
    const root = session.repoRoot;
    const normalizePath = (path: string) => normalizeCandidateRepoPath(path, root);
    const fileContentResolver = isAbsolute(root) ? createDiffFileContentResolver(root, this.redact) : undefined;
    let changed = false;
    for (const step of session.steps) {
      if ((step.actionKind === "edit" || step.actionKind === "write") && !step.editDiff) {
        const diff = filterRepositoryEditDiff(root, extractStepEditDiff(this.safe(step), { normalizePath, fileContentResolver }));
        if (diff) {
          step.editDiff = diff;
          changed = true;
        }
      } else if (step.actionKind === "bash") {
        if (!step.commandVerification) {
          const verification = filterCommandFailureLocations(root, resolveStepCommandVerification(this.safe(step), normalizePath));
          if (verification) {
            step.commandVerification = verification;
            changed = true;
          }
        }
        if (!step.editDiff) {
          const diff = filterRepositoryEditDiff(root, extractStepEditDiff(this.safe(step), { normalizePath }));
          if (diff) {
            step.editDiff = diff;
            if (!step.primaryFile && diff.files[0]?.filePath) {
              step.primaryFile = diff.files[0].filePath;
            }
            if (step.targetFiles.length === 0 && diff.files.length > 0) {
              step.targetFiles = diff.files.map((f) => f.filePath);
            }
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  loadSavedSession(
    id: string,
    options: { sync?: boolean } = {}
  ): Promise<{ session: TourSession; graph: CodeGraph | null }> {
    if (!SESSION_ID.test(id)) throw new InputError("Invalid session ID");
    const releaseClaim = this.windowHooks?.claimSession(id, this.windowId);
    let entered = false;
    const result = this.transition(async () => {
      entered = true;
      try {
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
        for (const reason of ["loop-repeat", "hallucination", "empty-spin", "history-context"] as const) {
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
        this.recordSeenRawStepIds(
          session,
          pruned.removedSteps.map((r) => r.originalStepId).filter((v): v is string => Boolean(v))
        );
        const mapped =
          selected >= 0 && selected < pruned.indexMap.length ? pruned.indexMap[selected] : selected;
        session.activeStepIndex = session.steps.length
          ? Math.min(session.steps.length - 1, Math.max(0, mapped))
          : -1;
        sessionMutated = true;
      } else {
        session.activeStepIndex = session.steps.length ? Math.min(session.steps.length - 1, Math.max(0, selected)) : -1;
      }
      this.recordSeenRawStepIds(session, session.steps.map((s) => s.id));
      const stepChangesBackfilled = this.backfillStepChanges(session);
      this.syncSessionTurns(session);
      this.windowHooks?.assertSessionNotOpenElsewhere(id, this.windowId);
      this.session = session;
      releaseClaim?.();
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
            (sessionMutated || this.isStaleHeuristicNote(step, nextStep));
          const shouldRefreshLlm =
            step.narrator.source === "llm" &&
            this.isStaleLlmNote(step, nextStep, pruned.removedCount > 0, normalizedIndices);
          if (shouldRefreshHeuristic || shouldRefreshLlm) {
            step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
            sessionMutated = true;
          }
        }
        if (sessionMutated || stepChangesBackfilled) this.scheduleSessionSave();
        const input = this.dossierInput(session);
        const dossierLang = this.config.narrator.language === "en" ? "en" : "zh";
        const dossierQualityIssues = auditDossierQuality(session.dossier, session.steps, dossierLang);
        const dossierHasHighIssue = dossierQualityIssues.some((issue) => issue.severity === "high");
        if (
          !session.dossier ||
          sessionMutated ||
          dossierHasHighIssue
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
      this.windowHooks?.onSummaryChanged();
      this.queueNarrationWindow(session, Math.max(0, session.activeStepIndex), 5);
      this.pumpNarrations(session);
      if (options.sync !== false && session.dshLogPath) {
        await this.syncExternalSessionLog(session, { startWatch: true }).catch(() => undefined);
      }
      return { session, graph };
      } catch (error) {
        releaseClaim?.();
        throw error;
      }
    });
    if (releaseClaim) {
      void result.catch(() => {
        if (!entered) releaseClaim();
      });
    }
    return result;
  }

  deleteSavedSession(id: string): Promise<void> {
    if (!SESSION_ID.test(id)) throw new InputError("Invalid session ID");
    this.windowHooks?.assertSessionNotOpenElsewhere(id, this.windowId);
    return this.transition(async () => {
      this.windowHooks?.assertSessionNotOpenElsewhere(id, this.windowId);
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
    const live = this.session?.id === id
      ? this.session
      : this.windowHooks?.getActiveSession(id);
    const loaded = live ? structuredClone(live) : await this.sessionHistory.load(id);
    if (!loaded) return null;
    this.backfillStepChanges(loaded);
    return this.safe(loaded);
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
      turns?: ConversationTurnSummary[];
      subagentRuns?: SubagentRunSummary[];
      seenRawStepIds?: string[];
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

  /**
   * Restores an exported ThoughtTour offline interactive HTML file back into a live,
   * dynamic TourSession (secret-redacted, persisted to history/search index, linked to
   * the active workspace's live CodeGraph & Blast Radius, with restored dossier & reviews).
   */
  async importInteractiveHtml(
    html: string,
    options: { filename?: string; repoRoot?: string; mergeIntoCurrent?: boolean } = {}
  ): Promise<{
    session: TourSession;
    mergeMode: "imported" | "merged";
    addedReviewsCount: number;
    updatedReviewsCount: number;
    workspaceMatch: {
      repoRoot: string | null;
      repoName: string;
      matchedFiles: string[];
      missingFiles: string[];
      totalFiles: number;
    };
    skippedSecretFiles: string[];
  }> {
    let parsed;
    try {
      parsed = parseInteractiveTourHtml(html, { fallbackTitle: options.filename });
    } catch (error) {
      throw new InputError(error instanceof Error ? error.message : "无法解析导入的 HTML 导览文件", 400);
    }

    const redactOpt = (value?: string): string | undefined => (value ? this.redact(value) : undefined);
    const activeGraph = this.graph;
    const effectiveRepoRoot = options.repoRoot?.trim() || activeGraph?.repoRoot || "";

    const matchedFiles: string[] = [];
    const missingFiles: string[] = [];
    const graphNodeIds = new Set((activeGraph?.nodes ?? []).map((n) => n.id));
    for (const relPath of parsed.referencedFiles) {
      if (graphNodeIds.has(relPath)) {
        matchedFiles.push(relPath);
        continue;
      }
      if (effectiveRepoRoot) {
        const exists = await stat(join(effectiveRepoRoot, relPath))
          .then((st) => st.isFile())
          .catch(() => false);
        if (exists) {
          matchedFiles.push(relPath);
          continue;
        }
      }
      missingFiles.push(relPath);
    }

    const sanitizedSteps: TourStep[] = parsed.steps.map((step) => {
      const blastRadiusFiles =
        activeGraph && step.primaryFile && graphNodeIds.has(step.primaryFile)
          ? computeBlastRadius(activeGraph, step.primaryFile, 2).directDownstream.slice(0, 12)
          : [];
      return {
        ...step,
        toolSummary: this.redact(step.toolSummary),
        ...(step.toolOutputPreview ? { toolOutputPreview: this.redact(step.toolOutputPreview) } : {}),
        ...(step.turnPrompt ? { turnPrompt: this.redact(step.turnPrompt) } : {}),
        blastRadiusFiles,
        ...(step.editDiff
          ? {
              editDiff: {
                ...step.editDiff,
                ...(step.editDiff.unifiedDiff ? { unifiedDiff: this.redact(step.editDiff.unifiedDiff) } : {}),
                files: step.editDiff.files.map((f) => ({
                  ...f,
                  hunks: f.hunks.map((h) => ({
                    ...h,
                    ...(h.header ? { header: this.redact(h.header) } : {}),
                    lines: h.lines.map((l) => ({ ...l, text: this.redact(l.text) }))
                  }))
                }))
              }
            }
          : {}),
        ...(step.commandVerification
          ? {
              commandVerification: {
                ...step.commandVerification,
                command: this.redact(step.commandVerification.command),
                summary: this.redact(step.commandVerification.summary),
                ...(step.commandVerification.failureLocations
                  ? {
                      failureLocations: step.commandVerification.failureLocations.map((loc) => ({
                        ...loc,
                        ...(loc.message ? { message: this.redact(loc.message) } : {})
                      }))
                    }
                  : {})
              }
            }
          : {}),
        ...(step.pinnedNotes?.length
          ? {
              pinnedNotes: step.pinnedNotes.map((n) => ({
                ...n,
                ...(n.question ? { question: this.redact(n.question) } : {}),
                content: this.redact(n.content)
              }))
            }
          : {}),
        narrator: {
          ...step.narrator,
          title: this.redact(step.narrator.title),
          why: this.redact(step.narrator.why),
          whatFound: this.redact(step.narrator.whatFound),
          ...(step.narrator.codeExplanation?.length
            ? { codeExplanation: step.narrator.codeExplanation.map((line) => this.redact(line)) }
            : {}),
          ...(step.narrator.nextStepUsage ? { nextStepUsage: this.redact(step.narrator.nextStepUsage) } : {}),
          ...(step.narrator.pitfalls?.length
            ? { pitfalls: step.narrator.pitfalls.map((line) => this.redact(line)) }
            : {}),
          ...(step.narrator.focusHint ? { focusHint: redactOpt(step.narrator.focusHint) } : {}),
          ...(step.narrator.architectureNote ? { architectureNote: redactOpt(step.narrator.architectureNote) } : {}),
          ...(step.narrator.discardedHypothesis
            ? { discardedHypothesis: redactOpt(step.narrator.discardedHypothesis) }
            : {}),
          ...(step.narrator.socraticQuestion ? { socraticQuestion: redactOpt(step.narrator.socraticQuestion) } : {}),
          ...(step.narrator.socraticHint ? { socraticHint: redactOpt(step.narrator.socraticHint) } : {})
        }
      };
    });

    const sanitizedReviews: ReviewAnnotation[] = parsed.reviewAnnotations.map((r) => ({
      ...r,
      comment: this.redact(r.comment),
      ...(r.author ? { author: this.redact(r.author) } : {}),
      ...(r.codeSnippet ? { codeSnippet: this.redact(r.codeSnippet) } : {})
    }));

    const workspaceMatch = {
      repoRoot: effectiveRepoRoot || null,
      repoName: parsed.repoName,
      matchedFiles,
      missingFiles,
      totalFiles: parsed.referencedFiles.length
    };

    const current = this.session;
    const shouldMergeIntoCurrent = Boolean(
      current &&
        (options.mergeIntoCurrent === true ||
          (options.mergeIntoCurrent !== false &&
            parsed.sourceSessionId &&
            current.id === parsed.sourceSessionId))
    );

    if (shouldMergeIntoCurrent && current) {
      const existing = [...(current.reviewAnnotations ?? [])];
      const byId = new Map(existing.map((item, idx) => [item.id, idx]));
      const fingerprint = (a: ReviewAnnotation) =>
        `${a.file}:${a.startLine}:${a.endLine}:${a.comment.trim()}`;
      const byFp = new Map(existing.map((item, idx) => [fingerprint(item), idx]));
      let addedReviewsCount = 0;
      let updatedReviewsCount = 0;

      for (const incoming of sanitizedReviews) {
        const matchIdx = byId.get(incoming.id) ?? byFp.get(fingerprint(incoming));
        if (matchIdx === undefined) {
          const nextIdx = existing.length;
          existing.push(incoming);
          byId.set(incoming.id, nextIdx);
          byFp.set(fingerprint(incoming), nextIdx);
          addedReviewsCount += 1;
        } else {
          const prev = existing[matchIdx];
          if (
            prev.resolved !== incoming.resolved ||
            prev.comment !== incoming.comment ||
            prev.kind !== incoming.kind ||
            prev.author !== incoming.author
          ) {
            existing[matchIdx] = {
              ...prev,
              kind: incoming.kind,
              comment: incoming.comment,
              resolved: incoming.resolved,
              ...(incoming.author ? { author: incoming.author } : {})
            };
            updatedReviewsCount += 1;
          }
        }
      }

      // Also merge any new pinned notes on matching steps idempotently
      for (const importedStep of sanitizedSteps) {
        const targetStep = current.steps[importedStep.index];
        if (!targetStep || !importedStep.pinnedNotes?.length) continue;
        const notes = [...(targetStep.pinnedNotes ?? [])];
        const noteSet = new Set(notes.map((n) => `${n.id}|${n.content}`));
        let noteChanged = false;
        for (const note of importedStep.pinnedNotes) {
          const key = `${note.id}|${note.content}`;
          if (!noteSet.has(key) && !notes.some((n) => n.content === note.content)) {
            notes.push(note);
            noteSet.add(key);
            noteChanged = true;
          }
        }
        if (noteChanged) {
          targetStep.pinnedNotes = notes;
          this.broadcast({
            type: "step.notes",
            stepIndex: targetStep.index,
            pinnedNotes: notes
          });
        }
      }

      current.reviewAnnotations = existing;
      current.updatedAt = new Date().toISOString();
      this.scheduleSessionSave();
      this.broadcast({
        type: "session.reviews",
        reviewAnnotations: existing
      });
      this.broadcast(this.sessionEvent());

      return {
        session: this.safe(current),
        mergeMode: "merged",
        addedReviewsCount,
        updatedReviewsCount,
        workspaceMatch,
        skippedSecretFiles: parsed.skippedSecretFiles
      };
    }

    const session = await this.newSession(
      {
        title: this.redact(parsed.title),
        task: this.redact(parsed.task),
        repoRoot: effectiveRepoRoot,
        sourceKind: "html-import",
        status: "completed",
        ...(parsed.actorModel ? { actorModel: this.redact(parsed.actorModel) } : {})
      },
      sanitizedSteps
    );

    if (parsed.dossier) {
      const redactedDossier: SessionDossier = {
        ...parsed.dossier,
        goal: this.redact(parsed.dossier.goal),
        summary: this.redact(parsed.dossier.summary),
        phases: parsed.dossier.phases.map((p) => ({
          ...p,
          title: this.redact(p.title),
          summary: this.redact(p.summary)
        })),
        pivots: parsed.dossier.pivots.map((p) => this.redact(p)),
        keyFiles: parsed.dossier.keyFiles.map((kf) => ({
          ...kf,
          role: this.redact(kf.role)
        })),
        ...(parsed.dossier.subGoals?.length
          ? {
              subGoals: parsed.dossier.subGoals.map((g) => ({
                ...g,
                title: this.redact(g.title),
                ...(g.summary ? { summary: this.redact(g.summary) } : {})
              }))
            }
          : {})
      };
      session.dossier = session.steps.length
        ? enrichDossierWithHeuristics(redactedDossier, this.dossierInput(session))
        : redactedDossier;
    }

    if (sanitizedReviews.length) {
      session.reviewAnnotations = sanitizedReviews;
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast(this.sessionEvent());
    if (sanitizedReviews.length) {
      this.broadcast({
        type: "session.reviews",
        reviewAnnotations: sanitizedReviews
      });
    }

    return {
      session: this.safe(session),
      mergeMode: "imported",
      addedReviewsCount: sanitizedReviews.length,
      updatedReviewsCount: 0,
      workspaceMatch,
      skippedSecretFiles: parsed.skippedSecretFiles
    };
  }

  /**
   * Returns a line-aligned read-only code snapshot from an active HTML-imported session
   * when the referenced file does not exist in the currently open local workspace.
   */
  getImportedFileSnapshot(relPath: string): { content: string; totalLines: number } | null {
    const session = this.session;
    if (!session || session.sourceKind !== "html-import") return null;
    const step = session.steps.find((s) => s.primaryFile === relPath && s.toolOutputPreview);
    if (!step?.toolOutputPreview) return null;

    const rawLines = step.toolOutputPreview.split(/\r?\n/);
    const numbered: Array<{ line: number; text: string }> = [];
    for (const raw of rawLines) {
      const m = /^(\d+)\|\s?(.*)$/.exec(raw);
      if (m) {
        const lineNum = Number(m[1]);
        if (Number.isInteger(lineNum) && lineNum >= 1 && lineNum <= 20_000) {
          numbered.push({ line: lineNum, text: m[2] });
        }
      }
    }

    if (!numbered.length) {
      return { content: step.toolOutputPreview, totalLines: rawLines.length };
    }

    const minLine = Math.min(...numbered.map((n) => n.line));
    const maxLine = Math.max(...numbered.map((n) => n.line));
    const out = new Array<string>(maxLine).fill("");
    if (minLine > 1) {
      out[minLine - 2] = `// [离线 HTML 回导快照：本地工作区未匹配到 ${relPath}，以下展示内嵌第 ${minLine}–${maxLine} 行片段]`;
    }
    for (const item of numbered) {
      out[item.line - 1] = item.text;
    }
    return { content: out.join("\n"), totalLines: out.length };
  }

  private createSession(
    options: Pick<
      TourSession,
      "title" | "task" | "repoRoot" | "sourceKind" | "agentSource" | "status" | "actorModel" | "dshLogPath" | "forkOrigin" | "turns" | "subagentRuns" | "seenRawStepIds" | "filteredNoiseCount" | "filteredNoiseBreakdown" | "filteredNoiseSteps"
    >,
    steps: TourStep[] = [],
    importedPrompts: string[] = []
  ): TourSession {
    this.acpSessionPool.disposeAll();
    this.sessionActorOverride = undefined;
    const acpNarrator = this.config.narrator.enabled ? this.resolveAcpEndpoint("narrator") : null;
    const now = new Date().toISOString();
    const { subagentRuns, ...sessionOptions } = options;
    const session: TourSession = {
      ...sessionOptions,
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
    this.syncSubagentRuns(session, subagentRuns);
    this.syncSessionTurns(session, options.turns);
    if (options.forkOrigin) {
      this.pendingTurnAnchor = steps.length > 0;
      session.activeStepIndex = steps.length ? steps.length - 1 : -1;
    }
    if (session.steps.length > 0) {
      session.dossier = this.narrator.analyzeSessionInstant(this.dossierInput(session));
    }
    this.broadcast(this.sessionEvent());
    this.windowHooks?.onSummaryChanged();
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
    const language = this.config.narrator.language === "en" ? "en" : "zh";
    if (dossier.source === "llm" &&
      auditDossierQuality(dossier, session.steps, language).some((issue) => issue.severity === "high")) {
      dossier = this.narrator.analyzeSessionInstant(this.dossierInput(session));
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

  resolveStepReasoningEffort(step?: TourStep): ReasoningEffort | undefined {
    const configured = this.config.narrator;
    const rank: Record<ReasoningEffort, number> = {
      off: 0,
      low: 1,
      medium: 2,
      high: 3,
      xhigh: 4,
      max: 5
    };
    const capEffort = (a: ReasoningEffort | undefined, b: ReasoningEffort | undefined): ReasoningEffort | undefined => {
      if (!a) return b;
      if (!b) return a;
      return rank[a] <= rank[b] ? a : b;
    };

    const autoTier = configured.autoEffortByStep !== false;
    // Smart default cap: keep step cards at `medium` when main effort is high/xhigh/max unless user explicitly sets stepReasoningEffort.
    const defaultCap: ReasoningEffort | undefined = configured.stepReasoningEffort
      ?? (autoTier && configured.reasoningEffort && rank[configured.reasoningEffort] > rank.medium
        ? "medium"
        : configured.reasoningEffort);

    if (!autoTier || !step) return defaultCap;

    // Tier by step complexity: glob & simple small-hit find_symbol use `low`; dense reads/edits/summaries use up to `defaultCap`.
    const isSimpleScan =
      step.actionKind === "glob" ||
      (step.actionKind === "grep" &&
        step.toolName === "find_symbol" &&
        (step.searchHits?.length ?? 0) <= 3);
    if (isSimpleScan) {
      return capEffort("low", defaultCap);
    }

    const lineSpan = step.focusRange
      ? Math.max(0, step.focusRange.endLine - step.focusRange.startLine + 1)
      : 0;
    const isModerateStep =
      step.actionKind === "grep" ||
      (step.actionKind === "read" && lineSpan > 0 && lineSpan <= 60);
    if (isModerateStep) {
      return capEffort("medium", defaultCap);
    }
    return defaultCap;
  }

  async narratorConfig(
    session?: TourSession,
    outerSignal?: AbortSignal,
    mode?: "step" | "chat" | "dossier",
    stepHint?: TourStep
  ): Promise<NarratorLlmConfig> {
    const configured = this.config.narrator;
    const reasoningEffort =
      mode === "step"
        ? this.resolveStepReasoningEffort(stepHint)
        : configured.reasoningEffort;
    const stepModelOverride = mode === "step" ? configured.stepModel?.trim() || undefined : undefined;
    const acp = configured.enabled ? this.resolveAcpEndpoint("narrator") : null;
    const targetSession = session ?? this.session;
    if (acp) {
      const effectiveAcpModel = stepModelOverride || acp.model;
      const poolKey =
        mode === "step"
          ? "narrator-step"
          : mode === "chat"
            ? "narrator-chat"
            : "narrator-dossier";
      return {
        ...configured,
        reasoningEffort,
        model: effectiveAcpModel || `${acp.agentId ?? "acp"}-cli`,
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
          if (combined?.aborted) {
            return Promise.reject(combined.reason ?? new Error("Aborted"));
          }
          return runAcpTextPrompt({
            agentId: acp.agentId,
            command: acp.command,
            args: acp.args,
            transport: acp.transport,
            model: effectiveAcpModel,
            reasoningEffort,
            poolKey,
            freshSession: mode !== "step",
            cwd: this.graph?.repoRoot ?? process.cwd(),
            permissionMode: acp.permissionMode,
            timeoutMs: 180_000,
            messages,
            signal: combined,
            redact: this.redact,
            onDelta
          });
        }
      };
    }

    const endpoint = configured.enabled ? await this.endpoint("narrator").catch(() => null) : null;
    return {
      ...configured,
      ...endpoint,
      ...(stepModelOverride ? { model: stepModelOverride } : {}),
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
      this.windowHooks?.onSummaryChanged();
    });
  }

  setStatus(session: TourSession, status: TourSession["status"], error?: string): void {
    if (this.session !== session) return;
    session.status = status;
    session.error = error;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.status", status, error });
    this.windowHooks?.onSummaryChanged();
    if (status === "completed" && session.steps.length > 0 && this.graph?.repoRoot === session.repoRoot) {
      void this.distillActiveSessionMemory(session).catch(() => undefined);
    }
  }

  private appendFilteredNoise(session: TourSession, records: readonly FilteredNoiseStepRecord[]): void {
    if (!records.length) return;
    session.filteredNoiseSteps = [...(session.filteredNoiseSteps ?? []), ...records].slice(-80);
  }

  recordSeenRawStepIds(session: TourSession, ids: Iterable<string>): void {
    const existing = new Set(session.seenRawStepIds ?? []);
    let changed = false;
    for (const id of ids) {
      if (id && !existing.has(id)) {
        existing.add(id);
        changed = true;
      }
    }
    if (changed) {
      session.seenRawStepIds = [...existing].slice(-4000);
    }
  }

  collectSeenRawStepIds(session: TourSession): Set<string> {
    const seen = new Set<string>(session.seenRawStepIds ?? []);
    for (const step of session.steps) {
      if (step.id) seen.add(step.id);
    }
    for (const filtered of session.filteredNoiseSteps ?? []) {
      if (filtered.originalStepId) seen.add(filtered.originalStepId);
    }
    return seen;
  }

  nextTurnIndex(session: TourSession): number {
    let maxTurn = 0;
    for (const step of session.steps) {
      if (typeof step.turnIndex === "number" && step.turnIndex > maxTurn) {
        maxTurn = step.turnIndex;
      }
    }
    for (const turn of session.turns ?? []) {
      if (turn.turnIndex > maxTurn) maxTurn = turn.turnIndex;
    }
    if (maxTurn === 0 && session.steps.length > 0) maxTurn = 1;
    return maxTurn + 1;
  }

  syncSessionTurns(
    session: TourSession,
    externalTurns?: readonly ConversationTurnSummary[]
  ): boolean {
    const byIndex = new Map<number, ConversationTurnSummary>();
    for (const t of session.turns ?? []) {
      if (t.turnIndex > 0) byIndex.set(t.turnIndex, { ...t });
    }
    for (const t of externalTurns ?? []) {
      if (t.turnIndex > 0) {
        const prev = byIndex.get(t.turnIndex);
        byIndex.set(t.turnIndex, {
          turnIndex: t.turnIndex,
          prompt: t.prompt || prev?.prompt || "",
          startedAt: t.startedAt ?? prev?.startedAt,
          startStep: prev?.startStep,
          endStep: prev?.endStep
        });
      }
    }
    for (const step of session.steps) {
      const tIdx = typeof step.turnIndex === "number" && step.turnIndex > 0 ? step.turnIndex : 1;
      const existing = byIndex.get(tIdx);
      const fallbackPrompt =
        step.turnPrompt ||
        existing?.prompt ||
        (tIdx === 1 ? compactTurnPrompt(session.task, 240) : `第 ${tIdx} 轮对话`);
      if (!existing) {
        byIndex.set(tIdx, {
          turnIndex: tIdx,
          prompt: fallbackPrompt,
          startedAt: step.timestamp,
          startStep: step.index,
          endStep: step.index
        });
      } else {
        existing.prompt ||= fallbackPrompt;
        existing.startedAt ||= step.timestamp;
        existing.startStep = existing.startStep === undefined ? step.index : Math.min(existing.startStep, step.index);
        existing.endStep = existing.endStep === undefined ? step.index : Math.max(existing.endStep, step.index);
      }
    }
    const sorted = [...byIndex.values()].sort((a, b) => a.turnIndex - b.turnIndex);
    if (!sorted.length || JSON.stringify(sorted) === JSON.stringify(session.turns)) return false;
    session.turns = sorted;
    return true;
  }

  syncExternalActorMessages(
    session: TourSession,
    stepsToSync: readonly TourStep[],
    externalTurns?: DshSessionWatchUpdateMeta["turns"]
  ): void {
    if (this.session !== session || (!stepsToSync.length && !externalTurns?.length)) return;
    const summarizeTurn = (turnSteps: readonly TourStep[], reply?: string) => {
      const latest = [...turnSteps].reverse();
      const summary = latest.find((step) => step.actionKind === "summary" && step.assistantText)?.assistantText;
      const plan = latest.find((step) => step.toolName === "propose_edit")?.toolOutputPreview;
      const evidence = turnSteps.slice(-5).map((step) => step.toolSummary).join("\n");
      return {
        content: this.redact(reply || summary || plan || evidence).slice(0, 8_000),
        reasoning: latest.find((step) => step.rawReasoning)?.rawReasoning.slice(0, 4_000),
        stepRange: turnSteps.length
          ? { from: turnSteps[0].index, to: turnSteps[turnSteps.length - 1].index }
          : undefined,
        model: session.actorModel,
        status: "ready" as const
      };
    };

    const turnByIndex = new Map((session.turns ?? []).map((turn) => [turn.turnIndex, turn]));
    const externalByIndex = new Map((externalTurns ?? []).map((turn) => [turn.turnIndex, turn]));
    const touchedTurns = [...new Set([
      ...stepsToSync.map((s) => (typeof s.turnIndex === "number" && s.turnIndex > 0 ? s.turnIndex : 1)),
      ...externalByIndex.keys()
    ])].filter((index) => index > 0).sort((a, b) => a - b);

    for (const turnIdx of touchedTurns) {
      const allTurnSteps = session.steps.filter(
        (s) => (typeof s.turnIndex === "number" && s.turnIndex > 0 ? s.turnIndex : 1) === turnIdx
      );
      const summary = summarizeTurn(allTurnSteps, externalByIndex.get(turnIdx)?.assistantText);
      const messages = session.actorMessages ?? [];
      const assistantIndex = messages.findIndex((message) =>
        message.role === "assistant" && (message.turnIndex === turnIdx ||
          (message.turnIndex === undefined && message.stepRange && summary.stepRange &&
            message.stepRange.from <= summary.stepRange.to && message.stepRange.to >= summary.stepRange.from))
      );
      const existingAssistant = messages[assistantIndex];
      const preceding = messages[assistantIndex - 1];
      const existingUser = messages.find((message) => message.role === "user" && message.turnIndex === turnIdx)
        ?? (preceding?.role === "user" ? preceding : undefined);
      const externalPrompt = externalByIndex.get(turnIdx)?.prompt;
      const prompt = this.redact(turnIdx === 1 && session.task ? session.task :
        externalPrompt || turnByIndex.get(turnIdx)?.prompt || allTurnSteps[0]?.turnPrompt || `第 ${turnIdx} 轮对话`);
      if (!existingUser) {
        this.appendChatMessage(session, { channel: "actor", role: "user", content: prompt, turnIndex: turnIdx });
      } else if (existingUser.turnIndex === turnIdx && externalPrompt && existingUser.content !== prompt) {
        this.updateChatMessage(session, "actor", existingUser.id, { content: prompt });
      }
      if (!summary.content) continue;
      if (!existingAssistant) {
        this.appendChatMessage(session, { channel: "actor", role: "assistant", turnIndex: turnIdx, ...summary });
      } else if (existingAssistant.content !== summary.content || existingAssistant.reasoning !== summary.reasoning ||
        existingAssistant.stepRange?.from !== summary.stepRange?.from ||
        existingAssistant.stepRange?.to !== summary.stepRange?.to) {
        this.updateChatMessage(session, "actor", existingAssistant.id, summary);
      }
    }
  }

  private syncSubagentRuns(session: TourSession, runs?: SubagentRunSummary[]): boolean {
    const compact = compactSubagentRuns(runs);
    if (!compact?.length) return false;
    const parentIndices = new Map(session.steps.map((step) => [step.id, step.index]));
    const next = compact.map((run) => {
      const index = run.depth === 1 && run.parentStepId ? parentIndices.get(run.parentStepId) : undefined;
      return index === undefined ? run : { ...run, parentStepIndex: index };
    });
    if (JSON.stringify(session.subagentRuns) === JSON.stringify(next)) return false;
    session.subagentRuns = next;
    const byId = new Map(next.map((run) => [run.id, run]));
    for (const step of session.steps) {
      const run = step.delegation && byId.get(step.delegation.runId);
      if (!run) continue;
      step.delegation = {
        runId: run.id, label: run.label, agentType: run.agentType, agentModel: run.agentModel,
        status: run.status, childStepCount: run.stepCount, editedFiles: run.editedFiles
      };
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast(this.sessionEvent());
    return true;
  }

  attachExternalWatcher(
    session: TourSession,
    logPath: string,
    agent: AgentSourceId,
    graph: CodeGraph | null,
    initialParsedSteps: readonly TourStep[]
  ): AgentSessionWatcher {
    this.watcher?.stop();
    this.watcher = undefined;
    let publishPending = Promise.resolve();
    const watcher = new AgentSessionWatcher(logPath, {
      agent,
      graph,
      initialSteps: [...initialParsedSteps],
      initialSeenIds: this.collectSeenRawStepIds(session),
      onSteps: (added, meta) => {
        publishPending = publishPending.then(async () => {
          if (this.session !== session || this.watcher !== watcher) return;
          await this.refreshProviders();
          if (this.session !== session || this.watcher !== watcher) return;
          this.recordSeenRawStepIds(session, added.map((s) => s.id));
          if (meta?.userPrompts?.length) {
            this.importedPrompts = [...new Set([...this.importedPrompts, ...meta.userPrompts])].slice(-20);
          }
          const cleanAdded: TourStep[] = [];
          const rollingHistory = [...session.steps];
          for (const item of added) {
            const noise = classifyStepNoise(item, rollingHistory);
            if (noise) {
              this.recordFilteredNoise(session, item, noise);
              continue;
            }
            rollingHistory.push(item);
            cleanAdded.push(item);
          }
          const turnsChanged = this.syncSessionTurns(session, meta?.turns);
          this.addStepsBatch(session, cleanAdded);
          this.syncExternalActorMessages(session, cleanAdded, meta?.turns);
          if (turnsChanged) {
            session.updatedAt = new Date().toISOString();
            this.scheduleSessionSave();
            this.broadcast(this.sessionEvent());
          }
          this.syncSubagentRuns(session, meta?.subagentRuns);
        }).catch(() => undefined);
      }
    });
    this.watcher = watcher;
    if (session.sourceKind === "dsh-replay") session.sourceKind = "dsh-live";
    else if (session.sourceKind === "agent-replay") session.sourceKind = "agent-live";
    this.setStatus(session, "watching");
    watcher.start();
    return watcher;
  }

  async syncExternalSessionLog(
    session: TourSession,
    options: { startWatch?: boolean } = {}
  ): Promise<{ syncedCount: number; filteredCount: number; watching: boolean }> {
    if (this.session !== session || !session.dshLogPath) {
      return { syncedCount: 0, filteredCount: 0, watching: Boolean(this.watcher) };
    }
    await this.refreshProviders();
    const resolved = await resolveAllowedAgentSessionPath(session.dshLogPath, this.agentHomes);
    if (!resolved || this.session !== session) {
      return { syncedCount: 0, filteredCount: 0, watching: Boolean(this.watcher) };
    }
    const agent = session.agentSource ?? resolved.agent;
    const parsed = await parseAgentSessionFile(resolved.canonical, this.graph, agent).catch(() => null);
    if (!parsed || this.session !== session) {
      return { syncedCount: 0, filteredCount: 0, watching: Boolean(this.watcher) };
    }

    // Refresh imported metadata on steps already saved before turn or subagent tracking.
    const parsedById = new Map(parsed.steps.map((s) => [s.id, s]));
    let metadataChanged = false;
    for (const existing of session.steps) {
      const match = parsedById.get(existing.id);
      if (match) {
        if (match.turnIndex && (!existing.turnIndex || (agent === "dsh" && match.turnIndex !== existing.turnIndex))) {
          existing.turnIndex = match.turnIndex;
          if (agent === "dsh") existing.turnPrompt = match.turnPrompt;
          metadataChanged = true;
        }
        if (!existing.turnPrompt && match.turnPrompt) {
          existing.turnPrompt = match.turnPrompt;
          metadataChanged = true;
        }
        if (match.actionKind === "delegate" && (existing.actionKind !== "delegate" || JSON.stringify(existing.delegation) !== JSON.stringify(match.delegation))) {
          existing.phase = match.phase;
          existing.actionKind = match.actionKind;
          existing.delegation = match.delegation;
          metadataChanged = true;
        }
      }
    }
    const externalTurns = parsed.turns;
    if (agent === "dsh" && externalTurns?.length && session.turns?.some((turn) => turn.prompt && isInjectedUserPrompt(turn.prompt))) {
      const prompts = new Set(externalTurns.map((turn) => turn.prompt));
      session.turns = session.turns.filter((turn) =>
        turn.turnIndex > externalTurns.length && !isInjectedUserPrompt(turn.prompt) && !prompts.has(turn.prompt))
        .map(({ turnIndex, prompt, startedAt }) => ({ turnIndex, prompt, startedAt }));
      metadataChanged = true;
    }
    if (parsed.userPrompts.length) {
      this.importedPrompts = [...new Set([...this.importedPrompts, ...parsed.userPrompts])].slice(-20);
    }

    const seenIds = this.collectSeenRawStepIds(session);
    const unseen = parsed.steps.filter((s) => !seenIds.has(s.id));
    this.recordSeenRawStepIds(session, parsed.steps.map((s) => s.id));

    const cleanAdded: TourStep[] = [];
    let filteredCount = 0;
    const rollingHistory = [...session.steps];
    for (const item of unseen) {
      const noise = classifyStepNoise(item, rollingHistory);
      if (noise) {
        this.recordFilteredNoise(session, item, noise);
        filteredCount += 1;
        continue;
      }
      rollingHistory.push(item);
      cleanAdded.push(item);
    }

    const turnsChanged = this.syncSessionTurns(session, parsed.turns);
    if (cleanAdded.length > 0) {
      this.addStepsBatch(session, cleanAdded);
      if (parsed.turns && parsed.turns.length > 1) {
        this.refreshDossier(session);
      }
    }
    this.syncExternalActorMessages(session, cleanAdded, parsed.turns);
    if (metadataChanged || turnsChanged || cleanAdded.length) {
      session.updatedAt = new Date().toISOString();
      this.scheduleSessionSave();
      this.broadcast(this.sessionEvent());
    }
    this.syncSubagentRuns(session, parsed.subagentRuns);

    if (options.startWatch !== false && !this.closing) {
      this.attachExternalWatcher(session, resolved.canonical, agent, this.graph, parsed.steps);
    } else if (options.startWatch === false) {
      this.watcher?.stop();
      this.watcher = undefined;
      if (session.status === "watching") {
        this.setStatus(session, "completed");
      }
    }

    return {
      syncedCount: cleanAdded.length,
      filteredCount,
      watching: Boolean(this.watcher)
    };
  }

  async reorderSessionForReading(session: TourSession): Promise<{
    changed: boolean;
    reorderedCount: number;
    affectedStepIndices: number[];
    session: TourSession;
  }> {
    if (this.session !== session) {
      throw new InputError("Session is no longer active", 409);
    }
    const result = reorderStepsForReading(session.steps, session.dossier?.phases);
    if (!result.changed) {
      return {
        changed: false,
        reorderedCount: 0,
        affectedStepIndices: [],
        session
      };
    }

    this.narrationScheduler.cancel();
    session.steps = result.steps;
    const remap = (idx: number) => result.oldToNewIndex.get(idx) ?? idx;

    if (session.activeStepIndex >= 0 && session.activeStepIndex < session.steps.length) {
      session.activeStepIndex = remap(session.activeStepIndex);
    }
    if (session.dossier) {
      if (session.dossier.structuredPivots?.length) {
        session.dossier.structuredPivots = session.dossier.structuredPivots.map((pivot) => ({
          ...pivot,
          stepIndex: remap(pivot.stepIndex)
        }));
      }
      if (session.dossier.phases?.length) {
        session.dossier.phases = session.dossier.phases.map((phase) => ({
          ...phase,
          ...(phase.pivotStepIndices?.length
            ? { pivotStepIndices: phase.pivotStepIndices.map((idx) => remap(idx)) }
            : {})
        }));
      }
    }
    if (session.subagentRuns?.length) {
      const idxByStepId = new Map(session.steps.map((step) => [step.id, step.index]));
      session.subagentRuns = session.subagentRuns.map((run) => ({
        ...run,
        ...(run.parentStepId && idxByStepId.has(run.parentStepId)
          ? { parentStepIndex: idxByStepId.get(run.parentStepId) }
          : typeof run.parentStepIndex === "number"
            ? { parentStepIndex: remap(run.parentStepIndex) }
            : {})
      }));
    }
    if (session.narratorMessages?.length) {
      session.narratorMessages = session.narratorMessages.map((msg) =>
        typeof msg.contextStepIndex === "number"
          ? { ...msg, contextStepIndex: remap(msg.contextStepIndex) }
          : msg
      );
    }

    this.syncSessionTurns(session);
    for (const idx of result.affectedNewIndices) {
      const step = session.steps[idx];
      if (!step) continue;
      step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
    }

    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    await this.flushSession();
    this.broadcast(this.sessionEvent());
    this.windowHooks?.onSummaryChanged();
    if (result.affectedNewIndices.length) {
      this.queueNarrationBatch(session, result.affectedNewIndices);
    }

    return {
      changed: true,
      reorderedCount: result.reorderedCount,
      affectedStepIndices: result.affectedNewIndices,
      session
    };
  }

  pauseExternalWatch(session: TourSession): void {
    if (this.session !== session) return;
    this.watcher?.stop();
    this.watcher = undefined;
    if (session.status === "watching") {
      this.setStatus(session, "stopped");
    }
  }

  recordFilteredNoise(session: TourSession, step: TourStep, noise: StepNoiseClassification): void {
    if (this.session !== session) return;
    this.recordSeenRawStepIds(session, [step.id]);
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
    const step = this.prepareStep(session, input);
    if (input.narrator?.source === "llm" && input.narrator.status === "ready") {
      step.narrator = structuredClone(input.narrator);
    } else {
      step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
    }
    session.steps.push(step);
    this.recordSeenRawStepIds(session, [step.id]);
    this.syncSessionTurns(session);
    if (session.activeStepIndex < 0 || this.pendingTurnAnchor || (publish && session.liveFollow)) {
      session.activeStepIndex = step.index;
      this.pendingTurnAnchor = false;
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    if (publish) {
      this.scheduleGraphRefreshForSteps([step]);
      this.broadcast({ type: "step.added", step, activeStepIndex: session.activeStepIndex });
      this.windowHooks?.onSummaryChanged();
      this.analyzeInstant(session);
      this.queueNarration(session, step.index);
      this.pumpNarrations(session);
      if (this.shouldRefreshLlmDossier(session)) {
        void this.analyzeSession(session).catch(() => undefined);
      }
    }
    return step;
  }

  private prepareStep(session: TourSession, input: TourStep): TourStep {
    return {
      ...input,
      index: session.steps.length,
      ...(input.editDiff ? { editDiff: this.safe(input.editDiff) } : {}),
      ...(input.commandVerification ? { commandVerification: this.safe(input.commandVerification) } : {})
    };
  }

  addStepsBatch(session: TourSession, inputs: readonly TourStep[]): void {
    if (this.session !== session || !inputs.length) return;
    const startIndex = session.steps.length;
    const addedSteps: TourStep[] = [];
    for (const input of inputs) {
      const step = this.prepareStep(session, input);
      step.narrator = this.narrator.narrateInstant(this.narratorInput(session, step));
      session.steps.push(step);
      addedSteps.push(step);
      this.recordSeenRawStepIds(session, [step.id]);
      if (session.activeStepIndex < 0 || this.pendingTurnAnchor || session.liveFollow) {
        session.activeStepIndex = step.index;
        this.pendingTurnAnchor = false;
      }
    }
    this.syncSessionTurns(session);
    this.scheduleGraphRefreshForSteps(addedSteps);
    if (addedSteps.length === 1) {
      this.broadcast({ type: "step.added", step: addedSteps[0], activeStepIndex: session.activeStepIndex });
    } else if (addedSteps.length > 1) {
      this.broadcast({ type: "steps.batch", steps: addedSteps, activeStepIndex: session.activeStepIndex });
    }
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.windowHooks?.onSummaryChanged();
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
    const content = this.redact(input.content.trim()).slice(0, 12_000);
    if (!content) throw new InputError("Invalid note content");
    if (input.question !== undefined && typeof input.question !== "string") {
      throw new InputError("Invalid note question");
    }
    if (input.sourceMessageId !== undefined && typeof input.sourceMessageId !== "string") {
      throw new InputError("Invalid source message ID");
    }
    const question = input.question ? this.redact(input.question.trim()).slice(0, 1_000) : undefined;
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

  addReviewAnnotation(
    session: TourSession,
    input: {
      file: string;
      startLine: number;
      endLine: number;
      kind: ReviewAnnotationKind;
      comment: string;
      codeSnippet?: string;
      stepIndex?: number;
      author?: string;
    }
  ): { annotation: ReviewAnnotation; reviewAnnotations: ReviewAnnotation[] } {
    if (this.session !== session) throw new InputError("No active session", 404);
    const comment = this.redact(input.comment.trim()).slice(0, 4_000).trim();
    if (!comment) throw new InputError("Invalid review comment");
    const codeSnippet = input.codeSnippet
      ? this.redact(input.codeSnippet.trim()).slice(0, 2_000)
      : undefined;
    const author = input.author ? this.redact(input.author.trim()).slice(0, 64).trim() : undefined;
    const now = new Date().toISOString();
    const annotation: ReviewAnnotation = {
      id: randomUUID(),
      file: input.file,
      startLine: input.startLine,
      endLine: Math.max(input.startLine, input.endLine),
      kind: input.kind,
      comment,
      ...(codeSnippet ? { codeSnippet } : {}),
      ...(input.stepIndex !== undefined ? { stepIndex: input.stepIndex } : {}),
      ...(author ? { author } : {}),
      resolved: false,
      createdAt: now
    };
    const reviewAnnotations = [...(session.reviewAnnotations ?? []), annotation].slice(-100);
    session.reviewAnnotations = reviewAnnotations;
    session.updatedAt = now;
    this.scheduleSessionSave();
    this.broadcast({ type: "session.reviews", reviewAnnotations });
    return { annotation, reviewAnnotations };
  }

  toggleReviewAnnotation(
    session: TourSession,
    annotationId: string,
    resolved?: boolean
  ): ReviewAnnotation[] {
    if (this.session !== session) throw new InputError("No active session", 404);
    const list = session.reviewAnnotations ?? [];
    const idx = list.findIndex((item) => item.id === annotationId);
    if (idx < 0) throw new InputError("Review annotation not found", 404);
    const next = list.map((item, i) =>
      i === idx ? { ...item, resolved: resolved ?? !item.resolved } : item
    );
    session.reviewAnnotations = next;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.reviews", reviewAnnotations: next });
    return next;
  }

  deleteReviewAnnotation(session: TourSession, annotationId: string): ReviewAnnotation[] {
    if (this.session !== session) throw new InputError("No active session", 404);
    const next = (session.reviewAnnotations ?? []).filter((item) => item.id !== annotationId);
    session.reviewAnnotations = next;
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
    this.broadcast({ type: "session.reviews", reviewAnnotations: next });
    return next;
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

  auditCurrentSession(session: TourSession) {
    const lang = this.config.narrator.language === "en" ? "en" : "zh";
    return auditSessionQuality(session, lang);
  }

  private normalizeGrepStepTarget(step: TourStep, graph: CodeGraph | null): boolean {
    if (step.actionKind !== "grep" || !step.primaryFile) return false;
    if (!isNoisePath(step.primaryFile)) return false;
    const coreHit = (step.searchHits ?? []).find((hit) => hit.file && !isNoisePath(hit.file));
    if (!coreHit) return false;

    step.primaryFile = coreHit.file;
    if (typeof coreHit.line === "number" && coreHit.line > 0) {
      step.focusRange = { startLine: coreHit.line, endLine: coreHit.line };
    }
    const coreFiles = step.targetFiles.filter((f) => f && !isNoisePath(f));
    const noiseFiles = step.targetFiles.filter((f) => f && isNoisePath(f));
    step.targetFiles = [...new Set([coreHit.file, ...coreFiles, ...noiseFiles])];
    if (step.discoveredFiles?.length) {
      const coreDisc = step.discoveredFiles.filter((d) => !isNoisePath(d.file));
      const noiseDisc = step.discoveredFiles.filter((d) => isNoisePath(d.file));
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
    const lang = this.config.narrator.language === "en" ? "en" : "zh";
    const qualityIssues = auditNarratorNote(note, step, nextStep, lang);
    if (qualityIssues.some((issue) => issue.severity === "high")) {
      return true;
    }
    if (note.discardedHypothesis && isMetaOnlyDiscardedHypothesis(note.discardedHypothesis, lang)) {
      return true;
    }
    if (timelinePruned && nextStep && /#\d+/.test(note.nextStepUsage ?? "")) {
      return true;
    }
    return false;
  }

  private isStaleHeuristicNote(step: TourStep, nextStep?: TourStep): boolean {
    const note = step.narrator;
    if (note.source !== "heuristic") return false;
    const lang = this.config.narrator.language === "en" ? "en" : "zh";
    const qualityIssues = auditNarratorNote(note, step, nextStep, lang);
    if (qualityIssues.some((issue) => issue.severity === "high")) {
      return true;
    }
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

  private isBatchEligibleStep(step: TourStep | undefined): boolean {
    if (!step || step.narrator.source !== "heuristic") return false;
    if (step.actionKind === "glob" || step.actionKind === "grep" || step.actionKind === "deps") {
      return true;
    }
    if (step.actionKind === "read") {
      const span = step.focusRange
        ? Math.max(0, step.focusRange.endLine - step.focusRange.startLine + 1)
        : 0;
      return span > 0 && span <= 60;
    }
    return false;
  }

  private narrationHost(session: TourSession) {
    return {
      isAlive: () => !this.closing && this.session === session,
      getSelectedIndex: () => session.activeStepIndex,
      canNarrateStep: (idx: number) => session.steps[idx]?.narrator.source === "heuristic",
      narrateStep: (idx: number, signal: AbortSignal) => this.narrate(session, idx, signal),
      canBatchStep: (idx: number) => this.isBatchEligibleStep(session.steps[idx]),
      narrateBatch: (indices: number[], signal: AbortSignal) => this.narrateBatchSteps(session, indices, signal)
    };
  }

  async narrateBatchSteps(
    session: TourSession,
    indices: number[],
    signal: AbortSignal = this.narrationScheduler.signal
  ): Promise<void> {
    if (this.session !== session || !indices.length) return;
    const steps = indices
      .map((idx) => session.steps[idx])
      .filter((step): step is TourStep => Boolean(step));
    if (steps.length <= 1) {
      if (steps[0]) await this.narrate(session, steps[0].index, signal);
      return;
    }
    // Use the highest complexity step in the batch as the effort hint.
    const complexityHint =
      steps.find((s) => s.actionKind === "read") ??
      steps.find((s) => s.actionKind === "grep") ??
      steps[0];
    const llmConfig = await this.narratorConfig(session, signal, "step", complexityHint);
    if (signal.aborted || this.session !== session) return;

    const inputs = steps.map((step) => this.safe(this.narratorInput(session, step)));
    const restoredStatuses = steps.map((step) =>
      step.narrator.status === "pending" ? "ready" : step.narrator.status
    );
    let markedPending = false;
    if (llmConfig.enabled) {
      markedPending = true;
      for (const step of steps) {
        step.narrator = { ...step.narrator, status: "pending" };
        this.broadcast({ type: "step.narration_status", stepIndex: step.index, status: "pending" });
      }
    }
    const resetPendingStatuses = () => {
      if (!markedPending) return;
      let anyReset = false;
      steps.forEach((step, idx) => {
        if (step.narrator.status !== "pending") return;
        const restored = restoredStatuses[idx];
        step.narrator = { ...step.narrator, status: restored };
        anyReset = true;
        if (this.session === session) {
          this.broadcast({ type: "step.narration_status", stepIndex: step.index, status: restored });
        }
      });
      if (anyReset && this.session === session) {
        this.scheduleSessionSave();
      }
    };

    let batchResults: Map<number, NarratorNote>;
    try {
      batchResults = llmConfig.enabled
        ? await this.narrator.narrateBatchWithLlm(inputs, llmConfig, signal)
        : new Map(steps.map((step, i) => [step.index, this.narrator.narrateInstant(inputs[i])]));
    } catch (error) {
      resetPendingStatuses();
      throw error;
    }
    if (signal.aborted || this.session !== session) {
      resetPendingStatuses();
      return;
    }

    for (const step of steps) {
      const narrator = batchResults.get(step.index);
      if (!narrator) continue;
      step.narrator = narrator;
      this.broadcast({ type: "step.narrated", stepIndex: step.index, narrator });
    }
    resetPendingStatuses();
    session.updatedAt = new Date().toISOString();
    this.scheduleSessionSave();
  }

  async narrate(
    session: TourSession,
    index: number,
    signal: AbortSignal = this.narrationScheduler.signal
  ): Promise<void> {
    if (this.session !== session || !session.steps[index]) throw new InputError("Step not found", 404);
    const step = session.steps[index];
    const llmConfig = await this.narratorConfig(session, signal, "step", step);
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
        ? await this.narrator.narrateWithLlm(this.safe(input), llmConfig, signal, (patch) => {
            if (signal.aborted || this.session !== session) return;
            this.broadcast({ type: "step.narration_partial", stepIndex: index, patch });
          })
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

  async close(options: { disposeGlobalPools?: boolean } = {}): Promise<void> {
    this.closing = true;
    this.unsubConfig();
    this.clearGraphRefresh();
    this.stopActiveFileWatch();
    this.cancel();
    this.narrationScheduler.dispose();
    this.acpSessionPool.disposeAll();
    if (options.disposeGlobalPools !== false) {
      disposeAcpTextPool();
    }
    this.sessionActorOverride = undefined;
    await this.sessionTransition;
    await this.graphRefreshRun;
    await this.flushSession();
  }
}
