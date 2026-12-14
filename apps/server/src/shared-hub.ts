import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultAgentHomes,
  discoverAcpAgents,
  discoverProviders,
  getDefaultDshConfig,
  getProviderRedactions,
  type AgentHomes
} from "@thought-tour/trace-ingest";
import type {
  AcpAgentPreset,
  CodeGraph,
  DshProviderPreset,
  DualModelConfig,
  DualModelConfigSummary
} from "@thought-tour/shared";
import { loadPersistedConfig, summarizeEndpoint, updateConfig, writeConfig } from "./config-store.js";
import { GlobalNarrationSlotPool } from "./narration-scheduler.js";
import { SecretVault } from "./secrets.js";
import { SessionHistory } from "./session-history.js";

/** Resolves the built-in skills directory across source/ESM and bundled CJS VSIX builds. */
export function resolveDefaultSkillsDir(): string {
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

export interface ConfigResponsePayload {
  config: DualModelConfigSummary;
  dshProviders: DshProviderPreset[];
  acpAgents: AcpAgentPreset[];
}

/**
 * Process-wide shared state for a ThoughtTour daemon serving multiple isolated
 * project windows: serialized config persistence, provider discovery cache,
 * secret redaction vault, saved session history, and shared LLM narration slots.
 */
export class SharedWorkbenchHub {
  readonly secrets = new SecretVault();
  readonly sessionHistory: SessionHistory;
  readonly narrationPool: GlobalNarrationSlotPool;
  config: DualModelConfig;
  providers: DshProviderPreset[] = [];
  acpAgents: AcpAgentPreset[] = [];

  private configQueue: Promise<unknown> = Promise.resolve();
  private providersRefreshedAt = -Infinity;
  private providerRefresh?: Promise<void>;
  private readonly configListeners = new Set<(payload: ConfigResponsePayload) => void>();
  private readonly graphCache = new Map<string, { graph: CodeGraph; cachedAt: number }>();
  private readonly inflightGraphScans = new Map<string, Promise<CodeGraph>>();
  private static readonly MAX_CACHED_GRAPHS = 8;

  private normalizeGraphKey(repoRoot: string): string {
    const resolved = resolve(repoRoot);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  getCachedGraph(repoRoot: string): { graph: CodeGraph; ageMs: number } | undefined {
    if (!repoRoot) return undefined;
    const key = this.normalizeGraphKey(repoRoot);
    const hit = this.graphCache.get(key);
    if (!hit) return undefined;
    // Touch LRU order
    this.graphCache.delete(key);
    this.graphCache.set(key, hit);
    return { graph: hit.graph, ageMs: Math.max(0, Date.now() - hit.cachedAt) };
  }

  putCachedGraph(graph: CodeGraph): void {
    if (!graph.repoRoot) return;
    const key = this.normalizeGraphKey(graph.repoRoot);
    this.graphCache.delete(key);
    this.graphCache.set(key, { graph, cachedAt: Date.now() });
    while (this.graphCache.size > SharedWorkbenchHub.MAX_CACHED_GRAPHS) {
      const oldestKey = this.graphCache.keys().next().value;
      if (!oldestKey) break;
      this.graphCache.delete(oldestKey);
    }
  }

  evictCachedGraph(repoRoot: string): void {
    if (!repoRoot) return;
    this.graphCache.delete(this.normalizeGraphKey(repoRoot));
  }

  getOrScanGraph(
    repoRoot: string,
    scanner: (root: string) => Promise<CodeGraph>
  ): Promise<CodeGraph> {
    const key = this.normalizeGraphKey(repoRoot);
    const existing = this.inflightGraphScans.get(key);
    if (existing) return existing;
    const scanPromise = scanner(repoRoot)
      .then((graph) => {
        this.putCachedGraph(graph);
        return graph;
      })
      .finally(() => {
        if (this.inflightGraphScans.get(key) === scanPromise) {
          this.inflightGraphScans.delete(key);
        }
      });
    this.inflightGraphScans.set(key, scanPromise);
    return scanPromise;
  }

  private constructor(
    readonly configPath: string,
    readonly agentHomes: AgentHomes,
    initialConfig: DualModelConfig,
    readonly skillsDir: string,
    sessionsDir: string,
    readonly narrationConcurrency: number
  ) {
    this.config = initialConfig;
    this.sessionHistory = new SessionHistory(sessionsDir);
    this.narrationPool = new GlobalNarrationSlotPool(narrationConcurrency);
  }

  static async create(options: StateOptions = {}): Promise<SharedWorkbenchHub> {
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
    const rawConcurrency = options.narrationConcurrency ?? 3;
    const concurrency = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.min(4, Math.trunc(rawConcurrency)))
      : 3;
    const hub = new SharedWorkbenchHub(
      path,
      agentHomes,
      initial,
      options.skillsDir ?? resolveDefaultSkillsDir(),
      options.sessionsDir ?? join(dirname(path), "sessions"),
      concurrency
    );
    await hub.refreshProviders(true);
    const config = await loadPersistedConfig(path, initial, hub.providers, hub.acpAgents);
    hub.config = config;
    hub.secrets.addConfig(config);
    return hub;
  }

  readonly redact = (value: string): string => this.secrets.redact(value);

  safe<T>(value: T): T {
    return this.secrets.safe(value);
  }

  onConfigUpdated(listener: (payload: ConfigResponsePayload) => void): () => void {
    this.configListeners.add(listener);
    return () => {
      this.configListeners.delete(listener);
    };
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

  configResponse(): ConfigResponsePayload {
    return {
      config: {
        actor: summarizeEndpoint(this.config.actor, this.providers, this.acpAgents),
        narrator: {
          ...summarizeEndpoint(this.config.narrator, this.providers, this.acpAgents),
          enabled: this.config.narrator.enabled,
          language: this.config.narrator.language,
          stepReasoningEffort: this.config.narrator.stepReasoningEffort,
          stepModel: this.config.narrator.stepModel,
          autoEffortByStep: this.config.narrator.autoEffortByStep
        }
      },
      dshProviders: this.providers,
      acpAgents: this.acpAgents
    };
  }

  updateConfig(raw: unknown): Promise<void> {
    const update = this.configQueue.then(async () => {
      await this.refreshProviders(true);
      const next = updateConfig(this.config, raw, this.providers, this.acpAgents);
      await writeConfig(this.configPath, next);
      this.secrets.addConfig(next);
      this.config = next;
      const payload = this.configResponse();
      for (const listener of [...this.configListeners]) {
        listener(payload);
      }
    });
    this.configQueue = update.catch(() => undefined);
    return update;
  }
}
