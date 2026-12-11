export type LanguageKind =
  | "typescript"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "kotlin"
  | "java"
  | "c"
  | "cpp"
  | "csharp"
  | "swift"
  | "dart"
  | "php"
  | "ruby"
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
  signature?: string;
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
  symbols?: string[];
}

export interface SymbolReferenceEdge {
  id: string;
  sourceFile: string;
  sourceSymbol?: string;
  targetFile: string;
  targetSymbol: string;
  kind: "call" | "type" | "reference";
  line: number;
}

export interface SymbolCallNode {
  file: string;
  symbol: string;
  symbolKind?: SymbolKind;
  line: number;
  endLine?: number;
  signature?: string;
  edgeKind?: SymbolReferenceEdge["kind"];
  children?: SymbolCallNode[];
}

export interface SymbolCallHierarchy {
  target: {
    file: string;
    symbol: string;
    symbolKind?: SymbolKind;
    startLine?: number;
    endLine?: number;
    signature?: string;
  };
  incoming: SymbolCallNode[];
  outgoing: SymbolCallNode[];
  totalIncoming: number;
  totalOutgoing: number;
  truncated?: boolean;
}

export type ArchitectureLayerId =
  | "entry"
  | "ui"
  | "orchestration"
  | "domain"
  | "shared"
  | "infra";

export interface RepoModuleSummary {
  id: string;
  name: string;
  layer: ArchitectureLayerId;
  role: string;
  fileCount: number;
  entryFiles: string[];
  hubFiles: string[];
  keyExports: string[];
  dependsOn: string[];
  dependedBy: string[];
}

export interface RepoFlowStep {
  fromModule: string;
  toModule: string;
  edgeCount: number;
  sampleSymbols: string[];
}

export interface RepoBlueprint {
  overview: string;
  layers: Array<{
    id: ArchitectureLayerId;
    label: string;
    moduleIds: string[];
  }>;
  modules: RepoModuleSummary[];
  coreHubs: Array<{
    file: string;
    moduleId: string;
    inDegree: number;
    outDegree: number;
    topSymbols: string[];
  }>;
  moduleFlows: RepoFlowStep[];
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

export interface CodeGraphCacheStats {
  mode: "cold" | "warm-hit" | "warm-partial" | "disabled";
  totalParsedFiles: number;
  reusedFiles: number;
  reparsedFiles: number;
  removedFiles: number;
  scanDurationMs: number;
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
  symbolEdges?: SymbolReferenceEdge[];
  blueprint?: RepoBlueprint;
  cacheStats?: CodeGraphCacheStats;
}

export interface BlastRadiusResult {
  target: string;
  upstream: string[];
  downstream: string[];
  directDownstream: string[];
}

export type StepPhase = "think" | "search" | "read" | "edit" | "command" | "plan" | "delegate";

export type StepActionKind =
  | "thought"
  | "grep"
  | "glob"
  | "read"
  | "edit"
  | "write"
  | "bash"
  | "deps"
  | "summary"
  | "delegate";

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

export interface GroundingIssue {
  kind: GroundingIssueKind;
  severity: GroundingSeverity;
  token: string;
  detail: string;
  suggestedFix?: string;
}

export type GroundingIssueKind =
  | "invalid_path"
  | "invalid_symbol"
  | "line_out_of_bounds"
  | "invalid_step_ref";

export type GroundingSeverity = "high" | "medium";

export interface GroundingReport {
  status: "verified" | "repaired" | "flagged";
  score: number;
  checkedClaims: number;
  verifiedClaims: number;
  repairAttempts: number;
  issues: GroundingIssue[];
}

export type TrajectoryAntiPatternKind =
  | "doom_loop"
  | "blind_paging"
  | "unverified_hub_edit"
  | "tool_error_streak";

export interface TrajectoryAntiPattern {
  kind: TrajectoryAntiPatternKind;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  stepIndices: number[];
  files: string[];
  recommendation: string;
}

export interface TrajectoryHealthReport {
  score: number;
  duplicateCallCount: number;
  duplicateCallRatio: number;
  blindPagingCount: number;
  unverifiedHubEdits: number;
  toolErrorCount: number;
  antiPatterns: TrajectoryAntiPattern[];
}

export type LlmCallRole =
  | "actor"
  | "narrator_step"
  | "narrator_dossier"
  | "narrator_chat";

export type ModelApiStyle = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface LlmCallTelemetry {
  id: string;
  role: LlmCallRole;
  model: string;
  apiStyle?: ModelApiStyle | "acp";
  timestamp: string;
  latencyMs: number;
  ttftMs?: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  retries: number;
  repairAttempts: number;
  fallbackUsed: boolean;
  groundingScore?: number;
  toolCallCount?: number;
  cacheHits?: number;
  loopGuardsTriggered?: number;
  estimatedCostUsd?: number;
  cacheSavingsUsd?: number;
  status: "ok" | "fallback" | "error";
}

export interface SessionTelemetrySummary {
  totalCalls: number;
  callsByRole: Record<LlmCallRole, number>;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  promptCacheHitRatio: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  avgTtftMs?: number;
  fallbackCount: number;
  repairCount: number;
  avgGroundingScore?: number;
  toolCacheHits: number;
  loopGuardsTriggered: number;
  estimatedCostUsd?: number;
  cacheSavingsUsd?: number;
  recentCalls: LlmCallTelemetry[];
}

export type RepoMemoryKind =
  | "invariant"
  | "pitfall"
  | "hub_role"
  | "refuted_hypothesis";

export interface RepoMemoryAnchor {
  file: string;
  sha256: string;
  symbols?: string[];
}

export interface RepoMemoryEntry {
  id: string;
  kind: RepoMemoryKind;
  moduleId?: string;
  claim: string;
  detail?: string;
  anchors: RepoMemoryAnchor[];
  confidence: number;
  hitCount: number;
  sourceSessionId?: string;
  sourceStepIndex?: number;
  createdAt: string;
  updatedAt: string;
}

export interface RepoMemorySnapshot {
  version: 1;
  repoRoot: string;
  updatedAt: string;
  entries: RepoMemoryEntry[];
}

export type RepoMemoryStaleReason = "deleted" | "modified" | "missing_symbol";

export interface RepoMemoryValidationResult {
  active: RepoMemoryEntry[];
  stale: Array<{
    entry: RepoMemoryEntry;
    reason: RepoMemoryStaleReason;
    anchorFile: string;
    detail: string;
  }>;
  checkedAt: string;
}

export type OtelAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: OtelAttributeValue[] } };

export interface OtelKeyValue {
  key: string;
  value: OtelAttributeValue;
}

export interface OtelSpanEvent {
  name: string;
  timeUnixNano: string;
  attributes?: OtelKeyValue[];
}

export interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtelKeyValue[];
  events?: OtelSpanEvent[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtelExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: {
      attributes: OtelKeyValue[];
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OtelSpan[];
    }>;
  }>;
}

export interface JudgeRubricScore {
  factuality: number;
  architecturalDepth: number;
  actionability: number;
  overall: number;
  source: "llm" | "deterministic";
  model?: string;
  rationale: string;
  factualityCappedByAst?: boolean;
}

export interface ChatToolTrace {
  id: string;
  toolName: string;
  summary: string;
  argsPreview?: string;
  durationMs: number;
  resultPreview?: string;
  status: "running" | "ok" | "error";
}

export interface PackedContextFile {
  file: string;
  moduleId: string;
  score: number;
  reason: string;
  tokenEstimate: number;
  symbols: Array<{
    name: string;
    kind: SymbolKind;
    startLine: number;
    endLine: number;
    signature?: string;
  }>;
}

export interface PackedGraphContext {
  query: string;
  budgetTokens: number;
  usedTokens: number;
  seedFiles: string[];
  files: PackedContextFile[];
  rendered: string;
}

export interface NarratorNote {
  source: "llm" | "heuristic";
  status: "ready" | "pending" | "error";
  /** Monotonic narrative-rule version; bumps automatically invalidate older cached notes. */
  ruleVersion?: number;
  model?: string;
  title: string;
  transitionLabel?: string;
  why: string;
  whatFound: string;
  /** Plain-language block-by-block walkthrough of the code excerpt read in this step (jargon-free). */
  codeExplanation?: string[];
  nextStepUsage?: string;
  pitfalls?: string[];
  focusHint?: string;
  architectureNote?: string;
  discardedHypothesis?: string;
  socraticQuestion?: string;
  socraticHint?: string;
  grounding?: GroundingReport;
}

export type DiffLineKind = "context" | "add" | "del";

export interface StepDiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface StepDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header?: string;
  lines: StepDiffLine[];
}

export type FileChangeKind = "modify" | "create" | "delete" | "rename";

export interface StepFileEditDiff {
  filePath: string;
  changeKind: FileChangeKind;
  oldFilePath?: string;
  additions: number;
  deletions: number;
  hunks: StepDiffHunk[];
  truncated?: boolean;
}

export interface StepEditDiff {
  files: StepFileEditDiff[];
  totalAdditions: number;
  totalDeletions: number;
  unifiedDiff?: string;
}

export type CommandVerificationStatus = "passed" | "failed" | "neutral";
export type CommandVerificationKind = "test" | "build" | "typecheck" | "lint" | "git" | "command";

export interface CommandFailureLocation {
  file: string;
  line?: number;
  column?: number;
  message?: string;
}

export interface StepCommandVerification {
  status: CommandVerificationStatus;
  kind: CommandVerificationKind;
  command: string;
  exitCode?: number;
  summary: string;
  passedCount?: number;
  failedCount?: number;
  failureLocations?: CommandFailureLocation[];
}

export interface SessionFileChangeReason {
  stepIndex: number;
  title: string;
  summary: string;
  additions: number;
  deletions: number;
}

export interface SessionFileChangeSummary {
  filePath: string;
  changeKind: FileChangeKind;
  editCount: number;
  totalAdditions: number;
  totalDeletions: number;
  stepIndices: number[];
  reasons: SessionFileChangeReason[];
}

export interface SessionChangeSummary {
  totalFiles: number;
  totalEditSteps: number;
  totalAdditions: number;
  totalDeletions: number;
  files: SessionFileChangeSummary[];
}

export type SubagentRunStatus = "running" | "completed" | "failed" | "killed" | "unknown";
export type SubagentLogFormat = "claude-subagents" | "codex-rollout" | "dsh-session";

export interface SubagentRunSummary {
  id: string;
  parentStepId?: string;
  parentStepIndex?: number;
  depth: number;
  label: string;
  agentType?: string;
  agentModel?: string;
  mode?: "sync" | "async" | "continuable";
  status: SubagentRunStatus;
  startedAt?: string;
  endedAt?: string;
  stepCount: number;
  fileCount: number;
  editedFiles: string[];
  touchedFiles?: string[];
  totalAdditions?: number;
  totalDeletions?: number;
  summary?: string;
  error?: string;
  /** Child JSONL log path for on-demand lazy loading via GET /api/session/subagent/:runId. */
  logPath?: string;
  logFormat?: SubagentLogFormat;
  /** True only when child steps have been fetched lazily; never persisted in main session JSON. */
  loaded?: boolean;
}

export interface StepDelegation {
  runId: string;
  label?: string;
  agentType?: string;
  agentModel?: string;
  status?: SubagentRunStatus;
  childStepCount?: number;
  editedFiles?: string[];
}

export interface SubagentTrajectoryResponse {
  run: SubagentRunSummary;
  steps: TourStep[];
  truncated?: boolean;
}

export interface StepPinnedNote {
  id: string;
  content: string;
  question?: string;
  createdAt: string;
  sourceMessageId?: string;
}

export type ReviewAnnotationKind = "bug" | "risk" | "question" | "suggestion";

export interface ReviewAnnotation {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  kind: ReviewAnnotationKind;
  comment: string;
  codeSnippet?: string;
  stepIndex?: number;
  resolved?: boolean;
  /** Optional reviewer signature (e.g., from offline HTML async review). */
  author?: string;
  createdAt: string;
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
  /** Structured file/hunk diff captured for edit/write steps. */
  editDiff?: StepEditDiff;
  /** Structured pass/fail verification metadata captured for bash/command steps. */
  commandVerification?: StepCommandVerification;
  /** Subagent delegation metadata when this step spawns or checks a child agent run. */
  delegation?: StepDelegation;
  narrator: NarratorNote;
  pinnedNotes?: StepPinnedNote[];
  /** 1-based conversation turn number separating distinct user prompts/conversations. */
  turnIndex?: number;
  /** Concise user prompt that initiated this conversation turn. */
  turnPrompt?: string;
  /** Original 0-based chronological execution index when steps were physically reordered into reading order. */
  executionIndex?: number;
  /** Provenance tag recorded when reading-order compaction repositioned this step. */
  readingOrderRole?: "clustered-continuation" | "deferred-parallel";
}

export type AgentSourceId = "dsh" | "claude-code" | "codex" | "gemini-cli";

export type ProviderSourceKind = "dsh" | "claude-code" | "codex" | "gemini-cli" | "env" | "preset";

export type TourSourceKind =
  | "dsh-replay"
  | "dsh-live"
  | "agent-replay"
  | "agent-live"
  | "open-cot-api"
  | "local-guided"
  | "acp-agent"
  | "git-diff"
  | "html-import"
  | "onboarding-tour";

export type TourSessionStatus =
  | "idle"
  | "running"
  | "watching"
  | "completed"
  | "stopped"
  | "error";

export type ChatChannel = "actor" | "narrator";

export type ChatAttachmentKind = "image" | "file";
export type ChatAttachmentSource = "upload" | "paste" | "drop" | "workspace" | "left-pane" | "vscode";

export interface ChatAttachment {
  id: string;
  kind: ChatAttachmentKind;
  name: string;
  mimeType: string;
  size: number;
  dataUrl?: string;
  textContent?: string;
  relPath?: string;
  startLine?: number;
  endLine?: number;
  truncated?: boolean;
  source?: ChatAttachmentSource;
}

export interface ChatMessage {
  id: string;
  channel: ChatChannel;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  model?: string;
  skillId?: string;
  turnIndex?: number;
  stepRange?: { from: number; to: number };
  contextStepIndex?: number;
  contextFile?: string;
  reasoning?: string;
  status?: "pending" | "ready" | "error";
  toolTraces?: ChatToolTrace[];
  grounding?: GroundingReport;
  attachments?: ChatAttachment[];
}

export interface DissectionSkillSummary {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "file";
  filePath?: string;
  suggestedQuestions: string[];
}

export type SubGoalStatus = "verified" | "exploring" | "unvisited";

export interface SessionSubGoal {
  id: string;
  title: string;
  status: SubGoalStatus;
  summary?: string;
  stepIndices: number[];
  files: string[];
  moduleIds?: string[];
}

export type HypothesisStatus = "confirmed" | "refuted" | "open";

export interface SessionHypothesis {
  id: string;
  claim: string;
  status: HypothesisStatus;
  evidenceSteps: number[];
  pivotStep?: number;
  detail?: string;
}

export interface SessionCoverageGap {
  area: string;
  reason: string;
  suggestedFiles?: string[];
}

export interface SessionPivot {
  stepIndex: number;
  summary: string;
  fromHypothesis?: string;
  toDirection?: string;
}

export type SessionStageKind = "discover" | "implement" | "verify" | "plan";

export interface SessionPhase {
  title: string;
  startStep: number;
  endStep: number;
  summary: string;
  stageKind?: SessionStageKind;
  dominantModule?: string;
  editCount?: number;
  keyFiles?: string[];
  goalId?: string;
  pivotStepIndices?: number[];
  keyTakeaway?: string;
  /** 1-based conversation turn number this phase belongs to. */
  turnIndex?: number;
  /** Concise prompt of the conversation turn this phase belongs to. */
  turnPrompt?: string;
}

export interface SessionDossier {
  source: "llm" | "heuristic";
  status: "ready" | "pending" | "error";
  /** Monotonic dossier-rule version; bumps automatically invalidate older cached dossiers. */
  ruleVersion?: number;
  model?: string;
  skillId: string;
  generatedAt: string;
  stepCount: number;
  goal: string;
  summary: string;
  phases: SessionPhase[];
  pivots: string[];
  keyFiles: Array<{ file: string; role: string }>;
  subGoals?: SessionSubGoal[];
  hypotheses?: SessionHypothesis[];
  coverageGaps?: SessionCoverageGap[];
  structuredPivots?: SessionPivot[];
  coverageStats?: {
    visitedModules: string[];
    totalModules: number;
    visitedFiles: number;
  };
  diagnostics?: TrajectoryHealthReport;
  grounding?: GroundingReport;
}

export interface SessionForkOrigin {
  parentSessionId: string;
  parentTitle: string;
  forkedFromStepIndex: number;
  parentTotalSteps: number;
  guidance?: string;
  overrideModel?: string;
  overrideReasoningEffort?: ReasoningEffort;
  createdAt: string;
}

export interface TrajectoryBranchMetrics {
  sessionId: string;
  title: string;
  actorModel?: string;
  totalSteps: number;
  postForkSteps: number;
  uniqueFiles: number;
  uniqueModules: number;
  healthScore: number;
  antiPatternCount: number;
  antiPatternKinds: TrajectoryAntiPatternKind[];
  duplicateCallCount: number;
  toolErrorCount: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  promptCacheHitRatio: number;
  avgGroundingScore?: number;
}

export interface TrajectoryDiffReport {
  baselineSessionId: string;
  candidateSessionId: string;
  divergenceStepIndex: number;
  sharedPrefixSteps: number;
  baseline: TrajectoryBranchMetrics;
  candidate: TrajectoryBranchMetrics;
  deltas: {
    stepsDelta: number;
    postForkStepsDelta: number;
    healthScoreDelta: number;
    antiPatternDelta: number;
    duplicateCallDelta: number;
    promptTokensDelta: number;
    completionTokensDelta: number;
    uniqueFilesDelta: number;
    uniqueModulesDelta: number;
  };
  onlyInBaselineFiles: string[];
  onlyInCandidateFiles: string[];
  sharedFiles: string[];
  onlyInBaselineModules: string[];
  onlyInCandidateModules: string[];
  resolvedAntiPatterns: TrajectoryAntiPatternKind[];
  introducedAntiPatterns: TrajectoryAntiPatternKind[];
  verdict: "improved" | "regressed" | "tradeoff" | "equivalent";
  summary: string;
}

export type StepNoiseReason = "loop-repeat" | "hallucination" | "empty-spin" | "history-context";

export interface FilteredNoiseStepRecord {
  originalIndex: number;
  /** Original raw step id so live-sync / history resume never re-processes already filtered steps. */
  originalStepId?: string;
  reason: StepNoiseReason;
  detail: string;
  actionKind: StepActionKind;
  toolName?: string;
  toolSummary: string;
  primaryFile?: string;
  timestamp?: string;
  rawReasoningPreview?: string;
}

export interface ConversationTurnSummary {
  turnIndex: number;
  prompt: string;
  startedAt?: string;
  startStep?: number;
  endStep?: number;
}

export interface TourSession {
  id: string;
  title: string;
  task: string;
  sourceKind: TourSourceKind;
  agentSource?: AgentSourceId;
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
  forkOrigin?: SessionForkOrigin;
  dossier?: SessionDossier;
  telemetry?: SessionTelemetrySummary;
  actorMessages?: ChatMessage[];
  narratorMessages?: ChatMessage[];
  /** Lightweight summaries of delegated child agent runs (child steps load lazily, never mixed into steps[]). */
  subagentRuns?: SubagentRunSummary[];
  /** Explicit conversation turn summaries so multi-turn updates stay clearly separated. */
  turns?: ConversationTurnSummary[];
  /** Bounded list of raw external step IDs already seen (kept or filtered) for idempotent resume sync. */
  seenRawStepIds?: string[];
  filteredNoiseCount?: number;
  filteredNoiseBreakdown?: Partial<Record<StepNoiseReason, number>>;
  filteredNoiseSteps?: FilteredNoiseStepRecord[];
  /** Inline code review annotations attached to file line ranges, ready to compile into a Fix Prompt. */
  reviewAnnotations?: ReviewAnnotation[];
}

export interface SessionSearchMatch {
  field: "title" | "task" | "file" | "symbol" | "note" | "review" | "turn" | "step";
  snippet: string;
  file?: string;
  stepIndex?: number;
}

export interface SessionSearchHit {
  session: SavedSessionSummary;
  score: number;
  matches: SessionSearchMatch[];
}

export interface SessionSearchResponse {
  query: string;
  total: number;
  hits: SessionSearchHit[];
}

export interface ReleaseCheckResponse {
  currentVersion: string;
  latestVersion?: string;
  hasUpdate: boolean;
  releaseUrl?: string;
  publishedAt?: string;
  checkedAt: string;
  error?: string;
}

export interface SavedSessionSummary {
  id: string;
  title: string;
  task: string;
  repoRoot: string;
  sourceKind: TourSourceKind;
  agentSource?: AgentSourceId;
  status: TourSessionStatus;
  actorModel?: string;
  stepCount: number;
  createdAt: string;
  updatedAt: string;
  dshLogPath?: string;
  turnCount?: number;
  subagentCount?: number;
  forkOrigin?: SessionForkOrigin;
  /** Transient runtime annotation indicating which workspace window currently holds this session open. */
  openInWindowId?: string;
}

export const DEFAULT_WINDOW_ID = "default";
export const WINDOW_ID_PATTERN = /^[a-zA-Z0-9_-]{1,48}$/;

export interface WorkspaceWindowSummary {
  id: string;
  repoRoot: string | null;
  repoName: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  sessionStatus: TourSessionStatus | null;
  dshLogPath?: string;
  stepCount: number;
  clients: ClientsStatus;
  updatedAt: string;
  isDefault?: boolean;
}

export interface CreateWindowResponse {
  window: WorkspaceWindowSummary;
  windows: WorkspaceWindowSummary[];
  reusedExisting: boolean;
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
  apiStyle: ModelApiStyle;
  baseUrl: string;
  apiKeyEnv: string;
  hasCredential: boolean;
  hasCustomHeaders: boolean;
  sourceKind?: ProviderSourceKind;
  sourceLabel?: string;
  models: DshModelOption[];
}

export type ModelProviderPreset = DshProviderPreset;

export type AcpTransportKind = "acp-stdio" | "claude-stream-json" | "codex-exec-jsonl";

export type AcpPermissionMode = "read-only" | "approve-reads" | "yolo";

export interface AcpAgentPreset {
  id: string;
  name: string;
  vendor: string;
  description: string;
  command: string;
  args: string[];
  resolvedCommand?: string;
  available: boolean;
  transport: AcpTransportKind;
  t3ProviderId?: string;
  supportsCot: boolean;
  cotNote?: string;
  models?: DshModelOption[];
}

export interface ModelEndpointConfig {
  source: "dsh" | "manual" | "acp";
  dshProviderId?: string;
  acpAgentId?: string;
  acpCommand?: string;
  acpArgs?: string[];
  acpPermissionMode?: AcpPermissionMode;
  apiStyle?: ModelApiStyle;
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
    /** Optional lower/independent reasoning effort for single-step cards (Chat & Dossier still use `reasoningEffort`). */
    stepReasoningEffort?: ReasoningEffort;
    /** Optional lighter/faster model specifically for step narration cards (leaves Chat & Dossier on `model`). */
    stepModel?: string;
    /** Automatically tier reasoning effort by step complexity (low for glob/simple grep, medium+ for dense reads). Default true. */
    autoEffortByStep?: boolean;
  };
}

export interface ModelEndpointConfigSummary {
  source: "dsh" | "manual" | "acp";
  dshProviderId?: string;
  dshProviderName?: string;
  acpAgentId?: string;
  acpAgentName?: string;
  acpCommand?: string;
  acpArgs?: string[];
  acpPermissionMode?: AcpPermissionMode;
  apiStyle?: ModelApiStyle;
  baseUrl: string;
  model: string;
  effectiveModel?: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  reasoningEffort?: ReasoningEffort;
}

export interface RemoteModelListResponse {
  ok: boolean;
  models: DshModelOption[];
  endpointUrl?: string;
  error?: string;
}

export interface DualModelConfigSummary {
  actor: ModelEndpointConfigSummary;
  narrator: ModelEndpointConfigSummary & {
    enabled: boolean;
    language: "zh" | "en";
    /** Optional lower/independent reasoning effort for single-step cards (Chat & Dossier still use `reasoningEffort`). */
    stepReasoningEffort?: ReasoningEffort;
    /** Optional lighter/faster model specifically for step narration cards (leaves Chat & Dossier on `model`). */
    stepModel?: string;
    /** Automatically tier reasoning effort by step complexity (low for glob/simple grep, medium+ for dense reads). Default true. */
    autoEffortByStep?: boolean;
  };
}

export interface DshSessionSummary {
  agent?: AgentSourceId;
  sessionId: string;
  logPath: string;
  title: string;
  cwd: string;
  model?: string;
  fileSize: number;
  updatedAt: string;
  stepCountHint?: number;
  subagentCount?: number;
  isSubagent?: boolean;
  parentSessionId?: string;
}

export type AgentSessionSummary = DshSessionSummary;

export interface ClientsStatus {
  web: number;
  vscode: number;
}

export interface WorkbenchStateResponse {
  windowId?: string;
  windows?: WorkspaceWindowSummary[];
  graph: CodeGraph | null;
  session: TourSession | null;
  config: DualModelConfigSummary;
  dshProviders: DshProviderPreset[];
  acpAgents?: AcpAgentPreset[];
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

export type WorkspaceGitDiffScope = "worktree" | "staged" | "unstaged" | "head" | "ref";

export interface WorkspaceGitDiffResponse {
  repoRoot: string;
  available: boolean;
  scope: WorkspaceGitDiffScope;
  ref?: string;
  branch?: string;
  reason?: string;
  diff: StepEditDiff | null;
  truncatedFiles?: number;
  omittedSecretCount?: number;
}

export interface WorkspacePickResponse {
  path: string | null;
  canceled: boolean;
}

export interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
  isGitRepo?: boolean;
  projectKind?: "node" | "python" | "go" | "rust" | "java";
}

export interface WorkspaceBrowseResponse {
  currentDir: string;
  parentDir: string | null;
  homeDir: string;
  roots: string[];
  entries: WorkspaceDirectoryEntry[];
  truncated: boolean;
}

export type NarratorPartialPatch = Partial<
  Pick<
    NarratorNote,
    "title" | "transitionLabel" | "why" | "whatFound" | "codeExplanation" | "nextStepUsage"
  >
>;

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
      type: "steps.batch";
      steps: TourStep[];
      activeStepIndex: number;
    }
  | {
      type: "step.narrated";
      stepIndex: number;
      narrator: NarratorNote;
    }
  | {
      type: "step.narration_status";
      stepIndex: number;
      status: NarratorNote["status"];
    }
  | {
      type: "step.narration_partial";
      stepIndex: number;
      patch: NarratorPartialPatch;
    }
  | {
      type: "step.notes";
      stepIndex: number;
      pinnedNotes: StepPinnedNote[];
    }
  | {
      type: "session.reviews";
      reviewAnnotations: ReviewAnnotation[];
    }
  | {
      type: "file.changed";
      relPath: string;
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
      type: "session.telemetry";
      telemetry: SessionTelemetrySummary;
    }
  | {
      type: "session.noise";
      filteredNoiseCount: number;
      filteredNoiseBreakdown: Partial<Record<StepNoiseReason, number>>;
      filteredNoiseSteps: FilteredNoiseStepRecord[];
    }
  | {
      type: "chat.tool";
      channel: ChatChannel;
      messageId: string;
      trace: ChatToolTrace;
    }
  | {
      type: "editor.focus";
      relPath: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      type: "windows.updated";
      windows: WorkspaceWindowSummary[];
    }
  | {
      type: "window.closed";
      windowId: string;
      fallbackWindowId: string;
    }
  | {
      type: "config.updated";
      config: DualModelConfigSummary;
      dshProviders: DshProviderPreset[];
      acpAgents?: AcpAgentPreset[];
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

export type ConversationFileFormat =
  | "markdown"
  | "jsonl-claude"
  | "jsonl-codex"
  | "jsonl-dsh"
  | "json-chat"
  | "plain-text";

export interface ImportedConversationMessage {
  role: "user" | "assistant" | "system";
  content: string;
  reasoning?: string;
  timestamp?: string;
}

export interface DistilledTaskItem {
  id: string;
  title: string;
  description: string;
  priority: "high" | "medium" | "low";
  targetFiles: string[];
  acceptanceCriteria?: string;
  selected: boolean;
}

export interface ConversationTaskPlan {
  id: string;
  fileName: string;
  format: ConversationFileFormat;
  source: "llm" | "heuristic";
  messageCount: number;
  title: string;
  summary: string;
  completedItems: string[];
  constraints: string[];
  referencedFiles: string[];
  tasks: DistilledTaskItem[];
  handoffPrompt: string;
  recentMessages: ImportedConversationMessage[];
}

export interface ActorExecutionOverride {
  source: "acp" | "dsh" | "manual";
  acpAgentId?: string;
  acpCommand?: string;
  acpArgs?: string[];
  acpPermissionMode?: AcpPermissionMode;
  dshProviderId?: string;
  model?: string;
}
