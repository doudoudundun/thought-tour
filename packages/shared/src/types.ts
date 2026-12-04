export type LanguageKind =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "css"
  | "html"
  | "yaml"
  | "json"
  | "markdown"
  | "other";

export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "const"
  | "method";

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface CodeNode {
  id: string;
  label: string;
  moduleId: string;
  language: LanguageKind;
  lineCount: number;
  inDegree: number;
  outDegree: number;
  pageRank: number;
  isEntryPoint: boolean;
  symbols: SymbolInfo[];
  x: number;
  y: number;
}

export interface CodeEdge {
  id: string;
  source: string;
  target: string;
  kind: "import" | "export" | "require";
}

export interface CodeModule {
  id: string;
  name: string;
  color: string;
  fileCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CodeGraph {
  repoRoot: string;
  repoName: string;
  scannedAt: string;
  totalFiles: number;
  truncated: boolean;
  nodes: CodeNode[];
  edges: CodeEdge[];
  modules: CodeModule[];
  entryPoints: string[];
}

export interface BlastRadiusResult {
  target: string;
  upstream: string[];
  downstream: string[];
  directDownstream: string[];
}

export type StepPhase = "think" | "search" | "read" | "edit" | "command" | "plan";

export type StepActionKind =
  | "thought"
  | "grep"
  | "glob"
  | "read"
  | "edit"
  | "write"
  | "bash"
  | "deps"
  | "summary";

export interface FocusRange {
  startLine: number;
  endLine: number;
  symbolName?: string;
  snippetHash?: string;
}

export interface SearchHit {
  file: string;
  line?: number;
  preview?: string;
}

export type DiscoveredFileRole =
  | "focus"
  | "visited"
  | "candidate"
  | "dependency"
  | "edited";

export interface DiscoveredFileSignal {
  file: string;
  role: DiscoveredFileRole;
  reason?: string;
  line?: number;
}

export interface NarratorNote {
  source: "llm" | "heuristic";
  status: "pending" | "ready" | "error";
  model?: string;
  title: string;
  transitionLabel?: string;
  why: string;
  whatFound: string;
  focusHint?: string;
  architectureNote?: string;
  discardedHypothesis?: string;
  socraticQuestion?: string;
  socraticHint?: string;
}

export interface TourStep {
  id: string;
  index: number;
  timestamp: string;
  phase: StepPhase;
  actionKind: StepActionKind;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolSummary: string;
  toolOutputPreview?: string;
  rawReasoning: string;
  assistantText?: string;
  targetFiles: string[];
  primaryFile?: string;
  focusRange?: FocusRange;
  searchHits?: SearchHit[];
  discoveredFiles?: DiscoveredFileSignal[];
  transitionLabel?: string;
  blastRadiusFiles: string[];
  narrator: NarratorNote;
}

export type TourSourceKind =
  | "dsh-replay"
  | "dsh-live"
  | "open-cot-api"
  | "local-guided";

export type TourSessionStatus =
  | "idle"
  | "running"
  | "watching"
  | "completed"
  | "stopped"
  | "error";

export type ChatChannel = "actor" | "narrator";

export interface ChatMessage {
  id: string;
  channel: ChatChannel;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  model?: string;
  skillId?: string;
  stepRange?: { from: number; to: number };
  contextStepIndex?: number;
  contextFile?: string;
  reasoning?: string;
  status?: "pending" | "ready" | "error";
}

export interface DissectionSkillSummary {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "file";
  filePath?: string;
  suggestedQuestions: string[];
}

export interface SessionPhase {
  title: string;
  startStep: number;
  endStep: number;
  summary: string;
}

export interface SessionDossier {
  source: "llm" | "heuristic";
  status: "ready" | "pending" | "error";
  model?: string;
  skillId: string;
  generatedAt: string;
  stepCount: number;
  goal: string;
  summary: string;
  phases: SessionPhase[];
  pivots: string[];
  keyFiles: Array<{ file: string; role: string }>;
}

export interface TourSession {
  id: string;
  title: string;
  task: string;
  sourceKind: TourSourceKind;
  repoRoot: string;
  actorModel?: string;
  narratorModel?: string;
  status: TourSessionStatus;
  steps: TourStep[];
  activeStepIndex: number;
  liveFollow: boolean;
  createdAt: string;
  updatedAt: string;
  dshLogPath?: string;
  error?: string;
  activeSkillId?: string;
  dossier?: SessionDossier;
  actorMessages?: ChatMessage[];
  narratorMessages?: ChatMessage[];
}

export interface SavedSessionSummary {
  id: string;
  title: string;
  task: string;
  repoRoot: string;
  sourceKind: TourSourceKind;
  status: TourSessionStatus;
  actorModel?: string;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
}

export type ReasoningEffort =
  | "off"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface DshModelOption {
  id: string;
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  supportsReasoning?: boolean;
}

export interface DshProviderPreset {
  providerId: string;
  displayName: string;
  apiStyle: "openai-completions" | "openai-responses";
  baseUrl: string;
  apiKeyEnv: string;
  hasCredential: boolean;
  hasCustomHeaders: boolean;
  models: DshModelOption[];
}

export interface ModelEndpointConfig {
  source: "dsh" | "manual";
  dshProviderId?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  reasoningEffort?: ReasoningEffort;
}

export interface DualModelConfig {
  actor: ModelEndpointConfig;
  narrator: ModelEndpointConfig & {
    enabled: boolean;
    language: "zh" | "en";
  };
}

export interface ModelEndpointConfigSummary {
  source: "dsh" | "manual";
  dshProviderId?: string;
  dshProviderName?: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  reasoningEffort?: ReasoningEffort;
}

export interface DualModelConfigSummary {
  actor: ModelEndpointConfigSummary;
  narrator: ModelEndpointConfigSummary & {
    enabled: boolean;
    language: "zh" | "en";
  };
}

export interface DshSessionSummary {
  sessionId: string;
  logPath: string;
  title: string;
  cwd: string;
  model?: string;
  fileSize: number;
  updatedAt: string;
  stepCountHint?: number;
}

export interface ClientsStatus {
  web: number;
  vscode: number;
}

export interface WorkbenchStateResponse {
  graph: CodeGraph | null;
  session: TourSession | null;
  config: DualModelConfigSummary;
  dshProviders: DshProviderPreset[];
  clients: ClientsStatus;
  skills?: DissectionSkillSummary[];
}

export interface FileContentResponse {
  relPath: string;
  absPath: string;
  language: LanguageKind;
  totalLines: number;
  content: string;
}

export interface WorkspaceFileEntry {
  relPath: string;
  name: string;
  dir: string;
  language: LanguageKind;
  size: number;
  inGraph: boolean;
  lineCount?: number;
  isEntryPoint?: boolean;
}

export interface WorkspaceFilesResponse {
  repoRoot: string;
  files: WorkspaceFileEntry[];
  truncated: boolean;
}

export type ServerWsEvent =
  | {
      type: "session.state";
      graph: CodeGraph | null;
      session: TourSession | null;
      clients: ClientsStatus;
    }
  | {
      type: "graph.ready";
      graph: CodeGraph;
    }
  | {
      type: "step.added";
      step: TourStep;
      activeStepIndex: number;
    }
  | {
      type: "step.narrated";
      stepIndex: number;
      narrator: NarratorNote;
    }
  | {
      type: "step.active";
      activeStepIndex: number;
      liveFollow: boolean;
    }
  | {
      type: "session.status";
      status: TourSessionStatus;
      error?: string;
    }
  | {
      type: "clients.status";
      clients: ClientsStatus;
    }
  | {
      type: "chat.message";
      channel: ChatChannel;
      message: ChatMessage;
    }
  | {
      type: "chat.delta";
      channel: ChatChannel;
      messageId: string;
      contentDelta?: string;
      reasoningDelta?: string;
    }
  | {
      type: "session.dossier";
      dossier: SessionDossier;
    }
  | {
      type: "editor.focus";
      relPath: string;
      startLine?: number;
      endLine?: number;
    };

export type ClientWsCommand =
  | {
      type: "client.hello";
      role: "web" | "vscode";
    }
  | {
      type: "nav.select";
      stepIndex: number;
    }
  | {
      type: "nav.next";
    }
  | {
      type: "nav.prev";
    }
  | {
      type: "nav.liveFollow";
      liveFollow: boolean;
    }
  | {
      type: "editor.focus";
      relPath: string;
      startLine?: number;
      endLine?: number;
    };
