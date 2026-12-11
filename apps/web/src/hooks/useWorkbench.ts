import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_WINDOW_ID, extractStepEditDiff } from "@thought-tour/shared";
import type {
  AcpAgentPreset,
  AcpPermissionMode,
  ActorExecutionOverride,
  ChatAttachment,
  ChatChannel,
  ChatMessage,
  ClientsStatus,
  CodeGraph,
  ConversationTaskPlan,
  CreateWindowResponse,
  DissectionSkillSummary,
  DshProviderPreset,
  DshSessionSummary,
  DualModelConfigSummary,
  FileContentResponse,
  ImportedConversationMessage,
  ModelApiStyle,
  ReasoningEffort,
  ReleaseCheckResponse,
  RemoteModelListResponse,
  ReviewAnnotation,
  ReviewAnnotationKind,
  SavedSessionSummary,
  ServerWsEvent,
  SessionDossier,
  StepPinnedNote,
  TourSession,
  TourStep,
  TrajectoryDiffReport,
  WorkbenchStateResponse,
  WorkspaceBrowseResponse,
  WorkspaceFileEntry,
  WorkspaceFilesResponse,
  WorkspaceGitDiffScope,
  WorkspacePickResponse,
  WorkspaceWindowSummary
} from "@thought-tour/shared";
import { ApiError, apiFetch } from "../lib/apiFetch.js";
import { downloadInteractiveTourHtml } from "../lib/exportInteractiveHtml.js";
import { buildFileCacheKey, FileContentCache } from "../lib/fileCache.js";
import { captureSessionRequest } from "../lib/sessionRequest.js";
import { isStepNavigationKey } from "../lib/workbenchNavigation.js";
import { tokenizeDocumentCached } from "../lib/syntaxHighlight.js";
import {
  buildReadingOrder,
  getAdjacentStepIndex,
  loadSavedStepOrderMode,
  saveStepOrderMode,
  type StepOrderMode
} from "../lib/readingOrder.js";
import { parseGlobFiles, pickPreferredStepFile } from "../lib/stepPresentation.js";
import {
  focusOrSwitchToWindow,
  getActiveWindowId,
  getInitialWindowId,
  normalizeClientWindowId,
  openBrowserWindow,
  setActiveWindowId,
  subscribeWindowChannel,
  WINDOW_ID_HEADER
} from "../lib/windowContext.js";

export type ActorRunMode = "auto" | "acp-agent" | "open-cot-api" | "local-guided";

export interface PickRepoResult {
  path: string | null;
  fallbackRequired?: boolean;
  reason?: string;
}

export interface ConfigUpdatePayload {
  actor?: {
    source: "dsh" | "manual" | "acp";
    dshProviderId?: string;
    acpAgentId?: string;
    acpCommand?: string;
    acpArgs?: string[];
    acpPermissionMode?: AcpPermissionMode;
    apiStyle?: ModelApiStyle;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  narrator?: {
    enabled?: boolean;
    language?: "zh" | "en";
    source?: "dsh" | "manual" | "acp";
    dshProviderId?: string;
    acpAgentId?: string;
    acpCommand?: string;
    acpArgs?: string[];
    acpPermissionMode?: AcpPermissionMode;
    apiStyle?: ModelApiStyle;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    stepReasoningEffort?: ReasoningEffort | "";
    stepModel?: string;
    autoEffortByStep?: boolean;
  };
}

export interface FetchProviderModelsPayload {
  source: "dsh" | "manual" | "acp";
  dshProviderId?: string;
  acpAgentId?: string;
  acpCommand?: string;
  acpArgs?: string[];
  baseUrl?: string;
  apiKey?: string;
  apiStyle?: ModelApiStyle;
  role?: "actor" | "narrator";
}

const DEFAULT_SKILLS: DissectionSkillSummary[] = [
  {
    id: "intent-dissector",
    name: "意图拆解",
    description: "解析先前模型想干什么、阶段脉络与思维转折",
    source: "builtin",
    suggestedQuestions: [
      "之前的模型整体想解决什么问题？",
      "为什么当前这一步要看这个文件？",
      "模型在探索过程中走过哪些弯路或换过几次思路？"
    ]
  }
];

function upsertChatMessage(
  existing: ChatMessage[] | undefined,
  incoming: ChatMessage
): ChatMessage[] {
  const base = (existing ?? []).filter((m) => !m.id.startsWith("optimistic:"));
  const idx = base.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    return base.map((m, i) => (i === idx ? incoming : m));
  }
  return [...base, incoming];
}

function mergeMessageLists(
  prevList?: ChatMessage[],
  incList?: ChatMessage[]
): ChatMessage[] | undefined {
  if (!incList) return prevList;
  if (!prevList) return incList;
  if (prevList.length > incList.length) return prevList;
  const prevById = new Map(prevList.map((m) => [m.id, m]));
  return incList.map((inc) => {
    const old = prevById.get(inc.id);
    if (!old) return inc;
    if (inc.status === "pending" && old.status === "pending") {
      return {
        ...inc,
        content: old.content.length > inc.content.length ? old.content : inc.content,
        reasoning:
          (old.reasoning?.length ?? 0) > (inc.reasoning?.length ?? 0)
            ? old.reasoning
            : inc.reasoning,
        toolTraces:
          (old.toolTraces?.length ?? 0) >= (inc.toolTraces?.length ?? 0)
            ? old.toolTraces
            : inc.toolTraces
      };
    }
    return old.status !== "pending" && inc.status === "pending" ? old : inc;
  });
}

function mergeIncomingSteps(prevSteps: TourStep[], incoming: readonly TourStep[]): TourStep[] {
  if (!incoming.length) return prevSteps;
  const nextSteps = [...prevSteps];
  const indexById = new Map(nextSteps.map((s, idx) => [s.id, idx]));
  for (const step of incoming) {
    const existingIdx = indexById.get(step.id);
    if (existingIdx !== undefined) {
      nextSteps[existingIdx] = step;
    } else {
      indexById.set(step.id, nextSteps.length);
      nextSteps.push(step);
    }
  }
  return nextSteps;
}

function mergeSessionFromHttp(
  prev: TourSession | null,
  incoming: TourSession
): TourSession {
  if (!prev || prev.id !== incoming.id) return incoming;
  return {
    ...incoming,
    steps: incoming.steps.length >= prev.steps.length ? incoming.steps : prev.steps,
    actorMessages: mergeMessageLists(prev.actorMessages, incoming.actorMessages),
    narratorMessages: mergeMessageLists(prev.narratorMessages, incoming.narratorMessages),
    dossier: incoming.dossier ?? prev.dossier,
    telemetry: incoming.telemetry ?? prev.telemetry,
    forkOrigin: incoming.forkOrigin ?? prev.forkOrigin
  };
}

function synthesizeWorkspaceFiles(graph: CodeGraph | null): WorkspaceFileEntry[] {
  if (!graph) return [];
  return [...graph.nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((node) => {
      const slash = node.id.lastIndexOf("/");
      return {
        relPath: node.id,
        name: slash >= 0 ? node.id.slice(slash + 1) : node.id,
        dir: slash >= 0 ? node.id.slice(0, slash) : ".",
        language: node.language,
        size: node.lineCount * 32,
        inGraph: true,
        lineCount: node.lineCount,
        isEntryPoint: node.isEntryPoint
      };
    });
}

export function useWorkbench(options: { isVsCodeEmbed?: boolean } = {}) {
  const isVsCodeEmbed = Boolean(options.isVsCodeEmbed);
  const [windowId, setWindowId] = useState<string>(() => {
    const initial = getInitialWindowId();
    setActiveWindowId(initial, { syncUrl: false, isVsCodeEmbed });
    return initial;
  });
  const [windows, setWindows] = useState<WorkspaceWindowSummary[]>([]);
  const [windowNotice, setWindowNotice] = useState<string | null>(null);
  const [graph, setGraph] = useState<CodeGraph | null>(null);
  const [session, setSession] = useState<TourSession | null>(null);
  const [stepOrderMode, setStepOrderModeState] = useState<StepOrderMode>(() => loadSavedStepOrderMode());
  const [reorderingReading, setReorderingReading] = useState(false);
  const setStepOrderMode = useCallback((next: StepOrderMode) => {
    setStepOrderModeState(next);
    saveStepOrderMode(next);
  }, []);
  const readingOrder = useMemo(
    () => buildReadingOrder(session, stepOrderMode, graph),
    [graph, session, stepOrderMode]
  );
  const [config, setConfig] = useState<DualModelConfigSummary | null>(null);
  const [dshProviders, setDshProviders] = useState<DshProviderPreset[]>([]);
  const [acpAgents, setAcpAgents] = useState<AcpAgentPreset[]>([]);
  const [clients, setClients] = useState<ClientsStatus>({ web: 0, vscode: 0 });
  const [skills, setSkills] = useState<DissectionSkillSummary[]>(DEFAULT_SKILLS);
  const [wsConnected, setWsConnected] = useState(false);

  const [inspection, setInspection] = useState<{ scope: string; path: string; line?: number } | null>(null);
  const [fileResult, setFileResult] = useState<{
    request: string;
    repoRoot: string;
    relPath: string;
    content: FileContentResponse | null;
  } | null>(null);
  const fileCacheRef = useRef<FileContentCache | null>(null);
  if (!fileCacheRef.current) {
    fileCacheRef.current = new FileContentCache(36);
  }
  const fileCache = fileCacheRef.current;
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);

  const [scanning, setScanning] = useState(false);
  const [pickingRepo, setPickingRepo] = useState(false);
  const [runningTask, setRunningTask] = useState(false);
  const [sendingActor, setSendingActor] = useState(false);
  const [sendingNarrator, setSendingNarrator] = useState(false);
  const [pendingNarratorQuestion, setPendingNarratorQuestion] = useState<string | null>(null);
  const [analyzingDossier, setAnalyzingDossier] = useState(false);
  const [dshSessions, setDshSessions] = useState<DshSessionSummary[]>([]);
  const [loadingDshSessions, setLoadingDshSessions] = useState(false);
  const [savedSessions, setSavedSessions] = useState<SavedSessionSummary[]>([]);
  const [loadingSavedSessions, setLoadingSavedSessions] = useState(false);
  const [forking, setForking] = useState(false);
  const [refreshingConfig, setRefreshingConfig] = useState(false);
  const [distillingConversation, setDistillingConversation] = useState(false);
  const [handingOffConversation, setHandingOffConversation] = useState(false);
  const [trajectoryDiff, setTrajectoryDiff] = useState<TrajectoryDiffReport | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creatingGitWalkthrough, setCreatingGitWalkthrough] = useState(false);
  const [creatingOnboardingTour, setCreatingOnboardingTour] = useState(false);
  const [fileChangeVersions, setFileChangeVersions] = useState<Record<string, number>>({});
  const [releaseUpdate, setReleaseUpdate] = useState<ReleaseCheckResponse | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const receivedWsState = useRef(false);
  const inspectionScopeRef = useRef("");
  const windowIdRef = useRef(windowId);
  const windowEpochRef = useRef(0);
  const sessionIdRef = useRef(session?.id);
  windowIdRef.current = windowId;
  sessionIdRef.current = session?.id;

  const replaceSession = useCallback((next: TourSession | null, merge?: (prev: TourSession | null) => TourSession | null) => {
    if (sessionIdRef.current !== next?.id) {
      setHandingOffConversation(false);
      setAnalyzingDossier(false);
    }
    sessionIdRef.current = next?.id;
    setSession(merge ?? next);
  }, []);

  useEffect(() => {
    setActiveWindowId(windowId, { syncUrl: true, isVsCodeEmbed });
  }, [windowId, isVsCodeEmbed]);

  useEffect(() => {
    return subscribeWindowChannel((_targetId, message) => {
      setWindowNotice(message || "已定位到当前项目窗口");
    });
  }, []);

  useEffect(() => {
    if (!windowNotice) return;
    const timer = window.setTimeout(() => setWindowNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [windowNotice]);

  const switchWindow = useCallback(
    (targetWindowId: string, notice?: string) => {
      const normalized = normalizeClientWindowId(targetWindowId);
      if (normalized === windowIdRef.current) {
        if (notice) setWindowNotice(notice);
        return;
      }
      setActiveWindowId(normalized, { syncUrl: true, isVsCodeEmbed });
      windowIdRef.current = normalized;
      windowEpochRef.current += 1;
      receivedWsState.current = false;
      setGraph(null);
      replaceSession(null);
      setInspection(null);
      setFileResult(null);
      fileCacheRef.current?.clear();
      setWorkspaceFiles([]);
      setTrajectoryDiff(null);
      setScanning(false);
      setRunningTask(false);
      setSendingActor(false);
      setSendingNarrator(false);
      setPendingNarratorQuestion(null);
      setAnalyzingDossier(false);
      setHandingOffConversation(false);
      setForking(false);
      setLoadingDiff(false);
      setError(null);
      setWindowId(normalized);
      if (notice) setWindowNotice(notice);
    },
    [isVsCodeEmbed, replaceSession]
  );

  const focusOrSwitchWindow = useCallback(
    (targetWindowId: string, notice?: string) => {
      const outcome = focusOrSwitchToWindow(
        targetWindowId,
        (nextId) => switchWindow(nextId, notice),
        notice
      );
      if (outcome === "focused-popup" && notice) {
        setWindowNotice(notice);
      } else if (outcome === "already-here" && notice) {
        setWindowNotice(notice);
      }
      return outcome;
    },
    [switchWindow]
  );

  const openWindowPopup = useCallback(
    (targetWindowId: string) => {
      const opened = openBrowserWindow(targetWindowId);
      if (!opened) {
        switchWindow(targetWindowId, "浏览器拦截了弹窗，已直接在当前标签切换过去");
      }
    },
    [switchWindow]
  );

  const refreshState = useCallback(async () => {
    const reqEpoch = windowEpochRef.current;
    try {
      const state = await apiFetch<WorkbenchStateResponse>("/api/state");
      if (windowEpochRef.current !== reqEpoch) return;
      if (!receivedWsState.current) {
        setGraph(state.graph);
        replaceSession(state.session);
        setClients(state.clients);
      }
      if (state.windows) {
        setWindows(state.windows);
      }
      setConfig(state.config);
      setDshProviders(state.dshProviders ?? []);
      setAcpAgents(state.acpAgents ?? []);
      if (state.skills?.length) {
        setSkills(state.skills);
      }
    } catch (err) {
      if (windowEpochRef.current !== reqEpoch) return;
      if (err instanceof ApiError && err.code === "WINDOW_CLOSED") {
        switchWindow(DEFAULT_WINDOW_ID, "原项目窗口已关闭，已切换回主窗口");
        return;
      }
      setError(err instanceof Error ? err.message : "加载工作台状态失败");
    }
  }, [replaceSession, switchWindow]);

  useEffect(() => {
    void refreshState();
  }, [refreshState, windowId]);

  // WebSocket live connection + auto-reconnect (scoped to active windowId)
  useEffect(() => {
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const currentWinId = windowId;

    function connect() {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const query = currentWinId === DEFAULT_WINDOW_ID ? "" : `?win=${encodeURIComponent(currentWinId)}`;
      const ws = new WebSocket(`${proto}//${window.location.host}/ws${query}`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed || wsRef.current !== ws || windowIdRef.current !== currentWinId) return;
        attempt = 0;
        setWsConnected(true);
        ws.send(JSON.stringify({ type: "client.hello", role: "web" }));
      };

      ws.onmessage = (evt) => {
        if (closed || wsRef.current !== ws || windowIdRef.current !== currentWinId) return;
        let parsed: ServerWsEvent;
        try {
          parsed = JSON.parse(String(evt.data)) as ServerWsEvent;
        } catch {
          return;
        }

        switch (parsed.type) {
          case "session.state":
            receivedWsState.current = true;
            setGraph(parsed.graph);
            replaceSession(parsed.session);
            setClients(parsed.clients);
            break;
          case "graph.ready":
            setGraph(parsed.graph);
            break;
          case "step.added":
            if (parsed.step.actionKind === "edit" || parsed.step.actionKind === "write") {
              if (parsed.step.primaryFile) fileCacheRef.current?.invalidatePath(parsed.step.primaryFile);
              for (const f of parsed.step.targetFiles) fileCacheRef.current?.invalidatePath(f);
            }
            setSession((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                steps: mergeIncomingSteps(prev.steps, [parsed.step]),
                activeStepIndex: parsed.activeStepIndex,
                updatedAt: parsed.step.timestamp
              };
            });
            break;
          case "steps.batch":
            for (const step of parsed.steps) {
              if (step.actionKind === "edit" || step.actionKind === "write") {
                if (step.primaryFile) fileCacheRef.current?.invalidatePath(step.primaryFile);
                for (const f of step.targetFiles) fileCacheRef.current?.invalidatePath(f);
              }
            }
            setSession((prev) => {
              if (!prev || !parsed.steps.length) return prev;
              const last = parsed.steps[parsed.steps.length - 1];
              return {
                ...prev,
                steps: mergeIncomingSteps(prev.steps, parsed.steps),
                activeStepIndex: parsed.activeStepIndex,
                updatedAt: last?.timestamp ?? prev.updatedAt
              };
            });
            break;
          case "step.narrated":
            setSession((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                steps: prev.steps.map((s, idx) =>
                  idx === parsed.stepIndex ? { ...s, narrator: parsed.narrator } : s
                )
              };
            });
            break;
          case "step.narration_status":
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((step, index) =>
                      index === parsed.stepIndex
                        ? { ...step, narrator: { ...step.narrator, status: parsed.status } }
                        : step
                    )
                  }
                : prev
            );
            break;
          case "step.narration_partial":
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((step, index) =>
                      index === parsed.stepIndex
                        ? {
                            ...step,
                            narrator: {
                              ...step.narrator,
                              ...parsed.patch,
                              status: "pending"
                            }
                          }
                        : step
                    )
                  }
                : prev
            );
            break;
          case "step.notes":
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    steps: prev.steps.map((step, index) =>
                      index === parsed.stepIndex
                        ? { ...step, pinnedNotes: parsed.pinnedNotes }
                        : step
                    )
                  }
                : prev
            );
            break;
          case "step.active":
            setSession((prev) => {
              if (!prev) return prev;
              if (
                prev.activeStepIndex === parsed.activeStepIndex &&
                prev.liveFollow === parsed.liveFollow
              ) {
                return prev;
              }
              return {
                ...prev,
                activeStepIndex: parsed.activeStepIndex,
                liveFollow: parsed.liveFollow
              };
            });
            break;
          case "session.status":
            setSession((prev) =>
              prev
                ? { ...prev, status: parsed.status, error: parsed.error }
                : prev
            );
            if (parsed.error) {
              setError(parsed.error);
            }
            if (parsed.status !== "running" && parsed.status !== "watching") {
              setRunningTask(false);
            }
            break;
          case "clients.status":
            setClients(parsed.clients);
            break;
          case "chat.message":
            setSession((prev) => {
              if (!prev) return prev;
              const field =
                parsed.channel === "actor" ? "actorMessages" : "narratorMessages";
              return {
                ...prev,
                [field]: upsertChatMessage(prev[field], parsed.message),
                updatedAt: parsed.message.timestamp
              };
            });
            break;
          case "chat.delta":
            setSession((prev) => {
              if (!prev) return prev;
              const field =
                parsed.channel === "actor" ? "actorMessages" : "narratorMessages";
              const list = prev[field];
              if (!list?.length) return prev;
              let touched = false;
              const next = list.map((msg) => {
                if (msg.id !== parsed.messageId || msg.status !== "pending") return msg;
                touched = true;
                return {
                  ...msg,
                  content: parsed.contentDelta ? msg.content + parsed.contentDelta : msg.content,
                  reasoning: parsed.reasoningDelta
                    ? (msg.reasoning ?? "") + parsed.reasoningDelta
                    : msg.reasoning
                };
              });
              return touched ? { ...prev, [field]: next } : prev;
            });
            break;
          case "session.dossier":
            setSession((prev) =>
              prev ? { ...prev, dossier: parsed.dossier } : prev
            );
            break;
          case "session.telemetry":
            setSession((prev) =>
              prev ? { ...prev, telemetry: parsed.telemetry } : prev
            );
            break;
          case "session.noise":
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    filteredNoiseCount: parsed.filteredNoiseCount,
                    filteredNoiseBreakdown: parsed.filteredNoiseBreakdown,
                    filteredNoiseSteps: parsed.filteredNoiseSteps
                  }
                : prev
            );
            break;
          case "session.reviews":
            setSession((prev) =>
              prev ? { ...prev, reviewAnnotations: parsed.reviewAnnotations } : prev
            );
            break;
          case "file.changed":
            setFileChangeVersions((prev) => ({
              ...prev,
              [parsed.relPath]: (prev[parsed.relPath] ?? 0) + 1
            }));
            break;
          case "chat.tool":
            setSession((prev) => {
              if (!prev) return prev;
              const field =
                parsed.channel === "actor" ? "actorMessages" : "narratorMessages";
              const list = prev[field];
              if (!list?.length) return prev;
              let touched = false;
              const next = list.map((msg) => {
                if (msg.id !== parsed.messageId) return msg;
                touched = true;
                const traces = [...(msg.toolTraces ?? [])];
                const idx = traces.findIndex((t) => t.id === parsed.trace.id);
                if (idx >= 0) traces[idx] = parsed.trace;
                else traces.push(parsed.trace);
                return { ...msg, toolTraces: traces };
              });
              return touched ? { ...prev, [field]: next } : prev;
            });
            break;
          case "editor.focus":
            setInspection({
              scope: inspectionScopeRef.current,
              path: parsed.relPath,
              line: parsed.startLine
            });
            break;
          case "windows.updated":
            setWindows(parsed.windows);
            break;
          case "config.updated":
            setConfig(parsed.config);
            setDshProviders(parsed.dshProviders ?? []);
            setAcpAgents(parsed.acpAgents ?? []);
            break;
          case "window.closed":
            closed = true;
            if (retryTimer) clearTimeout(retryTimer);
            switchWindow(
              parsed.fallbackWindowId || DEFAULT_WINDOW_ID,
              "当前项目窗口已关闭，已切换回主窗口"
            );
            break;
        }
      };

      ws.onclose = (event) => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (closed || windowIdRef.current !== currentWinId) return;
        setWsConnected(false);
        if (event.code === 4100) {
          closed = true;
          if (currentWinId !== DEFAULT_WINDOW_ID) {
            switchWindow(DEFAULT_WINDOW_ID, "当前项目窗口已关闭，已切换回主窗口");
          }
          return;
        }
        if (!closed) {
          const delay = Math.min(5000, 600 * Math.pow(1.6, attempt++));
          retryTimer = setTimeout(connect, delay);
        }
      };
    }

    connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      const active = wsRef.current;
      wsRef.current = null;
      active?.close();
    };
  }, [replaceSession, windowId, switchWindow]);

  const activeStep: TourStep | null = useMemo(() => {
    if (!session || session.activeStepIndex < 0 || (graph && session.repoRoot !== graph.repoRoot)) return null;
    const idx = Math.min(session.activeStepIndex, session.steps.length - 1);
    return session.steps[idx] ?? null;
  }, [session, graph?.repoRoot]);

  const inspectionScope = JSON.stringify([graph?.repoRoot, session?.id, session?.activeStepIndex]);
  inspectionScopeRef.current = inspectionScope;
  const currentInspection = inspection?.scope === inspectionScope ? inspection : null;
  const lastStepFile = useMemo(() => {
    if (!session || !activeStep) return null;
    for (let index = Math.min(session.activeStepIndex, session.steps.length - 1); index >= 0; index--) {
      const file = session.steps[index].primaryFile;
      if (file) return file;
    }
    return null;
  }, [session, activeStep]);
  const preferredStepFile = useMemo(() => {
    if (!activeStep || activeStep.primaryFile || lastStepFile) return null;
    const candidateFiles = [
      ...workspaceFiles.map((f) => f.relPath),
      ...(graph?.nodes ?? []).map((n) => n.id),
      ...(activeStep.actionKind === "glob" ? parseGlobFiles(activeStep.toolOutputPreview, activeStep.toolName) : []),
      ...activeStep.targetFiles
    ];
    return pickPreferredStepFile(session, activeStep, graph, candidateFiles);
  }, [activeStep, graph, lastStepFile, session, workspaceFiles]);

  const isEditStep = activeStep?.actionKind === "edit" || activeStep?.actionKind === "write";
  const stepDiffFiles = useMemo(
    () => activeStep ? extractStepEditDiff(activeStep)?.files : undefined,
    [activeStep]
  );
  const preferredEditFile = stepDiffFiles?.find((file) =>
    file.filePath === activeStep?.primaryFile || file.oldFilePath === activeStep?.primaryFile
  )?.filePath ?? stepDiffFiles?.[0]?.filePath;

  const activeFileToDisplay =
    currentInspection?.path ??
    preferredEditFile ??
    lastStepFile ??
    preferredStepFile ??
    graph?.entryPoints[0] ??
    graph?.nodes[0]?.id ??
    workspaceFiles[0]?.relPath ??
    null;
  const refreshAfterEdit = isEditStep && (activeFileToDisplay === activeStep.primaryFile ||
    stepDiffFiles?.some((file) => file.filePath === activeFileToDisplay)) ? JSON.stringify([session?.id, activeStep.id]) : null;
  const liveFileVersion = activeFileToDisplay ? (fileChangeVersions[activeFileToDisplay] ?? 0) : 0;
  const combinedRefreshToken =
    refreshAfterEdit || liveFileVersion > 0
      ? `${refreshAfterEdit ?? ""}:v${liveFileVersion}`
      : null;
  const canFetchSnapshot = Boolean(session?.sourceKind === "html-import");
  const fileKeyParts = activeFileToDisplay && (graph || canFetchSnapshot)
    ? {
        repoRoot: graph?.repoRoot ?? `html-import:${session?.id ?? "active"}`,
        scannedAt: graph?.scannedAt ?? "snapshot",
        relPath: activeFileToDisplay,
        refreshToken: combinedRefreshToken
      }
    : null;
  const fileRequest = fileKeyParts ? buildFileCacheKey(fileKeyParts) : null;
  const cachedFileContent = fileRequest ? fileCache.get(fileRequest) : undefined;
  const sameFileHotReloadFallback =
    fileKeyParts &&
    fileResult?.content &&
    fileResult.repoRoot === fileKeyParts.repoRoot &&
    fileResult.relPath === fileKeyParts.relPath
      ? fileResult.content
      : null;
  const fileContent =
    cachedFileContent ??
    (fileRequest && fileResult?.request === fileRequest ? fileResult.content : sameFileHotReloadFallback);
  const loadingFile =
    !!fileRequest &&
    !cachedFileContent &&
    fileResult?.request !== fileRequest &&
    !sameFileHotReloadFallback;

  useEffect(() => {
    if (!graph) {
      fileCache.clear();
      return;
    }
    fileCache.pruneStaleRepo(graph.repoRoot, graph.scannedAt);
  }, [fileCache, graph]);

  useEffect(() => {
    setInspection((current) => current?.scope === inspectionScope ? current : null);
  }, [inspectionScope]);

  useEffect(() => {
    if (!graph) {
      setWorkspaceFiles([]);
      return;
    }
    const controller = new AbortController();
    setWorkspaceFiles(synthesizeWorkspaceFiles(graph));
    apiFetch<WorkspaceFilesResponse>("/api/files", { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted && res.repoRoot === graph.repoRoot) {
          setWorkspaceFiles(res.files);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setWorkspaceFiles(synthesizeWorkspaceFiles(graph));
        }
      });
    return () => controller.abort();
  }, [graph]);

  useEffect(() => {
    if (!activeFileToDisplay || !fileRequest || !fileKeyParts) return;
    const hit = fileCache.get(fileRequest);
    if (hit) {
      setFileResult((prev) =>
        prev?.request === fileRequest && prev.content === hit
          ? prev
          : { request: fileRequest, repoRoot: fileKeyParts.repoRoot, relPath: fileKeyParts.relPath, content: hit }
      );
      if (graph) {
        void apiFetch<Record<string, never>>(
          `/api/file?relPath=${encodeURIComponent(activeFileToDisplay)}&watchOnly=1`
        ).catch(() => undefined);
      }
      return;
    }
    let cancelled = false;
    fileCache
      .fetchOrGet(fileRequest, fileKeyParts, () =>
        apiFetch<FileContentResponse>(
          `/api/file?relPath=${encodeURIComponent(activeFileToDisplay)}`
        )
      )
      .then((res) => {
        if (!cancelled) {
          setFileResult({
            request: fileRequest,
            repoRoot: fileKeyParts.repoRoot,
            relPath: fileKeyParts.relPath,
            content: res
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFileResult({
            request: fileRequest,
            repoRoot: fileKeyParts.repoRoot,
            relPath: fileKeyParts.relPath,
            content: null
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeFileToDisplay, fileCache, fileRequest, graph]);

  // Idle-prefetch adjacent steps' primary files and pre-warm syntax tokenization for 0ms cross-file step switches.
  useEffect(() => {
    if (!graph || !session || session.activeStepIndex < 0) return;
    const neighborIndices = [
      getAdjacentStepIndex(readingOrder, session.activeStepIndex, 1),
      getAdjacentStepIndex(readingOrder, session.activeStepIndex, -1)
    ].filter((idx): idx is number => idx !== null);

    const targets: Array<{ relPath: string; parts: { repoRoot: string; scannedAt: string; relPath: string; refreshToken: string | null }; key: string }> = [];
    const seen = new Set<string>();
    if (activeFileToDisplay) seen.add(activeFileToDisplay);
    for (const idx of neighborIndices) {
      const step = session.steps[idx];
      const relPath = step?.primaryFile;
      if (!relPath || seen.has(relPath)) continue;
      seen.add(relPath);
      const isEdit = step.actionKind === "edit" || step.actionKind === "write";
      const fileVer = fileChangeVersions[relPath] ?? 0;
      const editToken = isEdit ? JSON.stringify([session.id, step.id]) : null;
      const parts = {
        repoRoot: graph.repoRoot,
        scannedAt: graph.scannedAt,
        relPath,
        refreshToken: editToken || fileVer > 0 ? `${editToken ?? ""}:v${fileVer}` : null
      };
      const key = buildFileCacheKey(parts);
      if (fileCache.has(key)) continue;
      targets.push({ relPath, parts, key });
    }
    if (targets.length === 0) return;

    let cancelled = false;
    const runPrefetch = () => {
      if (cancelled) return;
      for (const target of targets) {
        void fileCache
          .fetchOrGet(target.key, target.parts, () =>
            apiFetch<FileContentResponse>(
              `/api/file?relPath=${encodeURIComponent(target.relPath)}&prefetch=1`
            )
          )
          .then((res) => {
            if (!cancelled && res.content.length <= 200_000) {
              tokenizeDocumentCached(res.content, res.language);
            }
          })
          .catch(() => {});
      }
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const idleId = win.requestIdleCallback(runPrefetch, { timeout: 350 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(idleId);
      };
    }
    const timer = window.setTimeout(runPrefetch, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeFileToDisplay, fileCache, fileChangeVersions, graph, readingOrder, session]);

  const selectStep = useCallback(
    async (stepIndex: number, fileToKeep?: string) => {
      if (!session?.steps.length) return;
      const clamped = Math.max(0, Math.min(stepIndex, session.steps.length - 1));
      setInspection(fileToKeep && fileToKeep !== session.steps[clamped].primaryFile ? {
        path: fileToKeep, scope: JSON.stringify([graph?.repoRoot, session.id, clamped])
      } : null);
      setSession((prev) =>
        prev
          ? {
              ...prev,
              activeStepIndex: clamped,
              liveFollow: false
            }
          : prev
      );
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "nav.select", stepIndex: clamped }));
      } else {
        await apiFetch(`/api/steps/${clamped}/select`, { method: "POST" }).catch(() => {});
      }
    },
    [session, graph?.repoRoot]
  );

  const nextStep = useCallback(() => {
    if (!session) return;
    const nextIdx = getAdjacentStepIndex(readingOrder, session.activeStepIndex, 1);
    if (nextIdx === null) return;
    void selectStep(nextIdx);
  }, [readingOrder, selectStep, session]);

  const prevStep = useCallback(() => {
    if (!session) return;
    const prevIdx = getAdjacentStepIndex(readingOrder, session.activeStepIndex, -1);
    if (prevIdx === null) return;
    void selectStep(prevIdx);
  }, [readingOrder, selectStep, session]);

  const toggleLiveFollow = useCallback((liveFollow: boolean) => {
    setSession((prev) => (prev ? { ...prev, liveFollow } : prev));
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "nav.liveFollow", liveFollow }));
    }
  }, []);

  // Global Left / Right keyboard navigation
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || !isStepNavigationKey(e)) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        prevStep();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        nextStep();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [nextStep, prevStep]);

  const scanRepo = useCallback(async (repoRoot: string) => {
    const reqEpoch = windowEpochRef.current;
    setScanning(true);
    setError(null);
    try {
      const res = await apiFetch<{ graph: CodeGraph }>("/api/workspace/scan", {
        method: "POST",
        body: JSON.stringify({ repoRoot })
      });
      if (windowEpochRef.current !== reqEpoch) return;
      setGraph(res.graph);
      setSession((current) => current?.repoRoot === res.graph.repoRoot ? current : null);
    } catch (err) {
      if (windowEpochRef.current !== reqEpoch) return;
      setError(err instanceof Error ? err.message : "扫描仓库失败");
    } finally {
      if (windowEpochRef.current === reqEpoch) setScanning(false);
    }
  }, []);

  const pickRepo = useCallback(async (initialDir?: string): Promise<PickRepoResult> => {
    setPickingRepo(true);
    setError(null);
    try {
      const resp = await fetch("/api/workspace/pick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [WINDOW_ID_HEADER]: getActiveWindowId()
        },
        body: JSON.stringify(initialDir ? { initialDir } : {})
      });
      const data = (await resp.json().catch(() => ({}))) as Partial<WorkspacePickResponse> & {
        error?: string;
        code?: string;
      };
      if (resp.status === 501) {
        return {
          path: null,
          fallbackRequired: true,
          reason: data.error
        };
      }
      if (!resp.ok) {
        setError(data.error || "打开文件夹选择窗口失败");
        return { path: null };
      }
      if (data.canceled || !data.path) {
        return { path: null };
      }
      return { path: data.path };
    } catch (err) {
      setError(err instanceof Error ? err.message : "打开文件夹选择窗口失败");
      return { path: null };
    } finally {
      setPickingRepo(false);
    }
  }, []);

  const browseDirectory = useCallback(
    async (dir?: string, showHidden = false): Promise<WorkspaceBrowseResponse> => {
      const params = new URLSearchParams();
      if (dir) params.set("dir", dir);
      if (showHidden) params.set("showHidden", "true");
      const query = params.toString();
      return apiFetch<WorkspaceBrowseResponse>(`/api/workspace/browse${query ? `?${query}` : ""}`);
    },
    []
  );

  const runTask = useCallback(
    async (task: string, mode: ActorRunMode, maxSteps?: number) => {
      const reqEpoch = windowEpochRef.current;
      setRunningTask(true);
      setError(null);
      try {
        const res = await apiFetch<{ session: TourSession }>("/api/tasks/run", {
          method: "POST",
          body: JSON.stringify({ task, mode, ...(maxSteps !== undefined ? { maxSteps } : {}) })
        });
        if (windowEpochRef.current !== reqEpoch) return;
        replaceSession(res.session, (current) => current?.id === res.session.id ? current : res.session);
      } catch (err) {
        if (windowEpochRef.current !== reqEpoch) return;
        setError(err instanceof Error ? err.message : "执行任务失败");
      } finally {
        if (windowEpochRef.current === reqEpoch) setRunningTask(false);
      }
    },
    [replaceSession]
  );

  const stopTask = useCallback(async () => {
    try {
      const { session: stopped } = await apiFetch<{ session: TourSession | null }>("/api/tasks/stop", { method: "POST" });
      setSession((current) => current && stopped && current.id === stopped.id
        ? { ...current, status: stopped.status, error: stopped.error }
        : current);
    } catch (err) {
      setError(err instanceof Error ? err.message : "停止执行失败");
    } finally {
      setRunningTask(false);
    }
  }, []);

  const clearSession = useCallback(async () => {
    setError(null);
    setRunningTask(false);
    setSendingActor(false);
    setSendingNarrator(false);
    try {
      await apiFetch<{ ok: boolean; session: null }>("/api/session/clear", { method: "POST" });
    } catch {
      // Allow local clearing if endpoint is temporarily unavailable
    }
    replaceSession(null);
    setInspection(null);
    setTrajectoryDiff(null);
  }, [replaceSession]);

  const sendActorMessage = useCallback(
    async (
      message: string,
      mode: ActorRunMode,
      options?: { reset?: boolean; maxSteps?: number; attachments?: ChatAttachment[] }
    ) => {
      const trimmed = message.trim();
      const attachments = options?.attachments;
      if (!trimmed && !attachments?.length) return;
      setSendingActor(true);
      setRunningTask(true);
      setError(null);
      try {
        const res = await apiFetch<{
          session: TourSession;
          userMessage: ChatMessage;
          assistantMessage: ChatMessage;
        }>("/api/chat/actor", {
          method: "POST",
          body: JSON.stringify({
            message: trimmed,
            mode,
            reset: options?.reset,
            ...(options?.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
            ...(attachments?.length ? { attachments } : {})
          })
        });
        replaceSession(res.session, (prev) => mergeSessionFromHttp(prev, res.session));
      } catch (err) {
        setError(err instanceof Error ? err.message : "发送干活消息失败");
        setRunningTask(false);
      } finally {
        setSendingActor(false);
      }
    },
    [replaceSession]
  );

  const sendNarratorMessage = useCallback(
    async (
      message: string,
      context?: {
        skillId?: string;
        stepIndex?: number;
        relPath?: string;
        focusLine?: number;
        attachments?: ChatAttachment[];
      }
    ) => {
      const trimmed = message.trim();
      const attachments = context?.attachments;
      if (!trimmed && !attachments?.length) return;
      const now = new Date().toISOString();
      const optimisticId = `optimistic:user:${Date.now()}`;
      setSendingNarrator(true);
      setPendingNarratorQuestion(
        trimmed || (attachments?.length ? `[已附带 ${attachments.length} 个附件]` : "")
      );
      setError(null);
      setSession((prev) => {
        if (!prev) return prev;
        const optimistic: ChatMessage = {
          id: optimisticId,
          channel: "narrator" as ChatChannel,
          role: "user",
          content: trimmed,
          timestamp: now,
          skillId: context?.skillId ?? prev.activeSkillId,
          contextStepIndex: context?.stepIndex,
          contextFile: context?.relPath,
          ...(attachments?.length ? { attachments } : {}),
          status: "ready"
        };
        return {
          ...prev,
          narratorMessages: [...(prev.narratorMessages ?? []), optimistic]
        };
      });

      try {
        const res = await apiFetch<{
          session: TourSession;
          userMessage: ChatMessage;
          assistantMessage: ChatMessage;
        }>("/api/chat/narrator", {
          method: "POST",
          body: JSON.stringify({
            message: trimmed,
            skillId: context?.skillId,
            stepIndex: context?.stepIndex,
            relPath: context?.relPath,
            focusLine: context?.focusLine,
            ...(attachments?.length ? { attachments } : {})
          })
        });
        replaceSession(res.session, (prev) => {
          const base = res.session;
          if (!prev || prev.id !== base.id) return base;
          const clean = (prev.narratorMessages ?? []).filter((m) => m.id !== optimisticId);
          let nextMsgs = clean;
          nextMsgs = upsertChatMessage(nextMsgs, res.userMessage);
          nextMsgs = upsertChatMessage(nextMsgs, res.assistantMessage);
          return {
            ...mergeSessionFromHttp(prev, base),
            narratorMessages: nextMsgs
          };
        });
      } catch (err) {
        setSession((prev) =>
          prev
            ? {
                ...prev,
                narratorMessages: (prev.narratorMessages ?? []).filter(
                  (m) => m.id !== optimisticId
                )
              }
            : prev
        );
        setError(err instanceof Error ? err.message : "向拆解助手提问失败");
      } finally {
        setSendingNarrator(false);
        setPendingNarratorQuestion(null);
      }
    },
    [replaceSession]
  );

  const analyzeSession = useCallback(async (skillId?: string, forceLlm = true) => {
    setAnalyzingDossier(true);
    setError(null);
    try {
      const res = await apiFetch<{ dossier: SessionDossier | null; activeSkillId: string }>(
        "/api/session/analyze",
        {
          method: "POST",
          body: JSON.stringify({ skillId, forceLlm })
        }
      );
      setSession((prev) =>
        prev
          ? {
              ...prev,
              activeSkillId: res.activeSkillId,
              dossier: res.dossier ?? prev.dossier
            }
          : prev
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "会话意图解析失败");
    } finally {
      setAnalyzingDossier(false);
    }
  }, []);

  const fetchDshSessions = useCallback(async () => {
    setLoadingDshSessions(true);
    try {
      const res = await apiFetch<{ sessions: DshSessionSummary[] }>("/api/agent/sessions");
      setDshSessions(res.sessions);
    } catch (err) {
      setError(err instanceof Error ? err.message : "扫描本机 Agent 会话失败");
    } finally {
      setLoadingDshSessions(false);
    }
  }, []);

  const fetchSavedSessions = useCallback(async () => {
    setLoadingSavedSessions(true);
    try {
      const res = await apiFetch<{ sessions: SavedSessionSummary[] }>("/api/sessions");
      setSavedSessions(res.sessions);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取历史导览失败");
    } finally {
      setLoadingSavedSessions(false);
    }
  }, []);

  const createWindow = useCallback(
    async (
      opts: {
        repoRoot?: string;
        sessionId?: string;
        openMode?: "popup" | "inplace";
      } = {}
    ): Promise<CreateWindowResponse | null> => {
      setError(null);
      try {
        const res = await apiFetch<CreateWindowResponse>("/api/windows", {
          method: "POST",
          body: JSON.stringify({
            ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
            ...(opts.sessionId ? { sessionId: opts.sessionId } : {})
          })
        });
        setWindows(res.windows);
        const label = res.window.repoName || res.window.sessionTitle || res.window.id;
        if (res.reusedExisting) {
          focusOrSwitchWindow(
            res.window.id,
            `该历史会话已在窗口「${label}」中打开，已自动定位过去`
          );
          return res;
        }
        if (opts.openMode === "inplace") {
          switchWindow(res.window.id);
        } else {
          const opened = openBrowserWindow(res.window.id);
          if (!opened) {
            switchWindow(res.window.id, "浏览器拦截了弹窗，已直接在当前标签打开新窗口");
          }
        }
        return res;
      } catch (err) {
        setError(err instanceof Error ? err.message : "新建项目窗口失败");
        return null;
      }
    },
    [focusOrSwitchWindow, switchWindow]
  );

  const closeWindow = useCallback(
    async (targetWindowId: string) => {
      setError(null);
      try {
        const res = await apiFetch<{ ok: boolean; windows: WorkspaceWindowSummary[] }>(
          `/api/windows/${encodeURIComponent(targetWindowId)}`,
          { method: "DELETE" }
        );
        setWindows(res.windows);
        if (targetWindowId === windowIdRef.current) {
          switchWindow(DEFAULT_WINDOW_ID, "已关闭该窗口并回到主窗口");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "关闭项目窗口失败");
      }
    },
    [switchWindow]
  );

  const loadSavedSession = useCallback(
    async (sessionId: string): Promise<{ redirectedWindowId?: string } | void> => {
      const reqEpoch = windowEpochRef.current;
      setError(null);
      try {
        const res = await apiFetch<{ session: TourSession; graph: CodeGraph | null }>(
          `/api/sessions/${encodeURIComponent(sessionId)}/load`,
          { method: "POST" }
        );
        if (windowEpochRef.current !== reqEpoch) return;
        setGraph(res.graph);
        replaceSession(res.session);
        setInspection(null);
      } catch (err) {
        if (windowEpochRef.current !== reqEpoch) return;
        if (err instanceof ApiError && err.code === "SESSION_ALREADY_OPEN" && err.windowId) {
          const label = err.window?.repoName || err.window?.sessionTitle || err.windowId;
          focusOrSwitchWindow(
            err.windowId,
            `该历史会话已在窗口「${label}」中打开，已自动切换到对应窗口`
          );
          return { redirectedWindowId: err.windowId };
        }
        setError(err instanceof Error ? err.message : "加载历史导览失败");
        throw err;
      }
    },
    [focusOrSwitchWindow, replaceSession]
  );

  const deleteSavedSession = useCallback(async (sessionId: string) => {
    setError(null);
    try {
      await apiFetch<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE"
      });
      setSavedSessions((prev) => prev.filter((item) => item.id !== sessionId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除历史导览失败");
    }
  }, []);

  const fetchTrajectoryDiff = useCallback(
    async (sessionId: string, compareTo?: string, silent = false) => {
      const reqEpoch = windowEpochRef.current;
      setLoadingDiff(true);
      try {
        const query = compareTo ? `?compareTo=${encodeURIComponent(compareTo)}` : "";
        const res = await apiFetch<{ diff: TrajectoryDiffReport }>(
          `/api/sessions/${encodeURIComponent(sessionId)}/diff${query}`
        );
        if (windowEpochRef.current !== reqEpoch) return;
        setTrajectoryDiff(res.diff);
      } catch (err) {
        if (windowEpochRef.current !== reqEpoch) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : "加载轨迹对比失败");
        }
      } finally {
        if (windowEpochRef.current === reqEpoch) setLoadingDiff(false);
      }
    },
    []
  );

  const forkSession = useCallback(
    async (options: {
      forkStepIndex: number;
      guidance?: string;
      mode?: ActorRunMode;
      maxSteps?: number;
      actorModel?: string;
      reasoningEffort?: ReasoningEffort;
    }) => {
      const reqEpoch = windowEpochRef.current;
      setForking(true);
      setRunningTask(true);
      setError(null);
      setTrajectoryDiff(null);
      try {
        const res = await apiFetch<{
          session: TourSession;
          parentSessionId: string;
        }>("/api/session/fork", {
          method: "POST",
          body: JSON.stringify({
            forkStepIndex: options.forkStepIndex,
            ...(options.guidance ? { guidance: options.guidance } : {}),
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
            ...(options.actorModel ? { actorModel: options.actorModel } : {}),
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {})
          })
        });
        if (windowEpochRef.current !== reqEpoch) return;
        replaceSession(res.session);
        setInspection(null);
        void fetchSavedSessions().catch(() => undefined);
      } catch (err) {
        if (windowEpochRef.current !== reqEpoch) return;
        setError(err instanceof Error ? err.message : "创建分叉探索失败");
        setRunningTask(false);
        throw err;
      } finally {
        if (windowEpochRef.current === reqEpoch) setForking(false);
      }
    },
    [fetchSavedSessions, replaceSession]
  );

  useEffect(() => {
    setTrajectoryDiff(null);
  }, [session?.id]);

  const forkParentId = session?.forkOrigin?.parentSessionId;
  const sessionStatus = session?.status;
  const sessionIdForDiff = session?.id;
  const sessionStepCount = session?.steps.length ?? 0;

  useEffect(() => {
    if (!sessionIdForDiff || !forkParentId || sessionStepCount === 0) return;
    if (sessionStatus !== "completed" && sessionStatus !== "stopped") return;
    void fetchTrajectoryDiff(sessionIdForDiff, forkParentId, true);
  }, [fetchTrajectoryDiff, forkParentId, sessionIdForDiff, sessionStatus, sessionStepCount]);

  const importDsh = useCallback(
    async (
      logPath: string,
      liveWatch: boolean,
      repoRootOverride?: string,
      opts: { openInNewWindow?: boolean } = {}
    ): Promise<{ redirectedWindowId?: string; windowId?: string } | void> => {
      const reqEpoch = windowEpochRef.current;
      setError(null);
      try {
        const res = await apiFetch<{
          session: TourSession;
          graph: CodeGraph | null;
          windowId?: string;
          windows?: WorkspaceWindowSummary[];
        }>("/api/agent/import", {
          method: "POST",
          body: JSON.stringify({
            logPath,
            liveWatch,
            repoRootOverride,
            ...(opts.openInNewWindow ? { openInNewWindow: true } : {})
          })
        });
        if (res.windows) {
          setWindows(res.windows);
        }
        if (opts.openInNewWindow && res.windowId && res.windowId !== windowIdRef.current) {
          const opened = openBrowserWindow(res.windowId);
          if (!opened) {
            switchWindow(res.windowId, "浏览器拦截了弹窗，已直接在当前标签打开导入会话");
          }
          return { windowId: res.windowId };
        }
        if (windowEpochRef.current !== reqEpoch) return;
        setGraph(res.graph);
        replaceSession(res.session, (current) => current?.id === res.session.id ? current : res.session);
      } catch (err) {
        if (windowEpochRef.current !== reqEpoch) return;
        if (err instanceof ApiError && err.code === "SESSION_ALREADY_OPEN" && err.windowId) {
          const label = err.window?.repoName || err.window?.sessionTitle || err.windowId;
          focusOrSwitchWindow(
            err.windowId,
            `该会话已在窗口「${label}」中打开，已自动切换到对应窗口`
          );
          return { redirectedWindowId: err.windowId };
        }
        throw err;
      }
    },
    [focusOrSwitchWindow, replaceSession, switchWindow]
  );

  const reorderSessionForReading = useCallback(async () => {
    const reqEpoch = windowEpochRef.current;
    setReorderingReading(true);
    setError(null);
    try {
      const res = await apiFetch<{
        changed: boolean;
        reorderedCount: number;
        affectedStepIndices: number[];
        session: TourSession;
      }>("/api/session/reorder-reading", {
        method: "POST",
        body: "{}"
      });
      if (windowEpochRef.current !== reqEpoch) return;
      if (res.session) replaceSession(res.session);
      setStepOrderMode("reading");
    } catch (err) {
      if (windowEpochRef.current !== reqEpoch) return;
      setError(err instanceof Error ? err.message : "按阅读序重编步骤失败");
    } finally {
      if (windowEpochRef.current === reqEpoch) setReorderingReading(false);
    }
  }, [replaceSession, setStepOrderMode]);

  const updateConfig = useCallback(async (payload: ConfigUpdatePayload) => {
    setError(null);
    const res = await apiFetch<{
      config: DualModelConfigSummary;
      dshProviders: DshProviderPreset[];
      acpAgents?: AcpAgentPreset[];
    }>("/api/config", {
      method: "POST",
      body: JSON.stringify(payload)
    });
    setConfig(res.config);
    setDshProviders(res.dshProviders);
    if (res.acpAgents) setAcpAgents(res.acpAgents);
  }, []);

  const refreshConfig = useCallback(async () => {
    setRefreshingConfig(true);
    try {
      const res = await apiFetch<{
        config: DualModelConfigSummary;
        dshProviders: DshProviderPreset[];
        acpAgents?: AcpAgentPreset[];
      }>("/api/config?refresh=1");
      setConfig(res.config);
      setDshProviders(res.dshProviders ?? []);
      setAcpAgents(res.acpAgents ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "刷新凭证配置失败");
    } finally {
      setRefreshingConfig(false);
    }
  }, []);

  const fetchProviderModels = useCallback(async (payload: FetchProviderModelsPayload) => {
    return apiFetch<RemoteModelListResponse>("/api/providers/models", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }, []);

  const distillConversation = useCallback(async (payload: {
    fileName: string;
    content: string;
    extraInstruction?: string;
    useLlm?: boolean;
  }) => {
    setDistillingConversation(true);
    setError(null);
    try {
      const res = await apiFetch<{ plan: ConversationTaskPlan }>("/api/conversations/distill", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      return res.plan;
    } catch (err) {
      setError(err instanceof Error ? err.message : "整理外部对话任务失败");
      throw err;
    } finally {
      setDistillingConversation(false);
    }
  }, []);

  const syncSession = useCallback(async (action: "sync" | "watch" | "pause" = "watch") => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{
        session: TourSession;
        syncedCount?: number;
        watching?: boolean;
      }>("/api/session/sync", {
        method: "POST",
        body: JSON.stringify({ action })
      });
      if (!request.isCurrent() || res.session.id !== request.sessionId) return;
      setSession((prev) => prev?.id === request.sessionId ? mergeSessionFromHttp(prev, res.session) : prev);
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "同步会话失败");
    }
  }, []);

  const handoffConversation = useCallback(async (payload: {
    title: string;
    summary?: string;
    prompt: string;
    recentMessages?: ImportedConversationMessage[];
    mode?: ActorRunMode;
    maxSteps?: number;
    actorOverride?: ActorExecutionOverride;
    persistAsDefault?: boolean;
    continueCurrentSession?: boolean;
  }) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    let transitionedSessionId: string | undefined;
    setHandingOffConversation(true);
    setRunningTask(true);
    setError(null);
    setInspection(null);
    setTrajectoryDiff(null);
    try {
      const res = await apiFetch<{
        session: TourSession;
        userMessage: ChatMessage;
        assistantMessage: ChatMessage;
      }>("/api/conversations/handoff", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      transitionedSessionId = res.session.id;
      if (!request.isCurrent(transitionedSessionId)) return;
      replaceSession(res.session, (prev) =>
        prev?.id === request.sessionId || prev?.id === res.session.id ? mergeSessionFromHttp(prev, res.session) : prev);
      if (payload.persistAsDefault) {
        const cfg = await apiFetch<{
          config: DualModelConfigSummary;
          dshProviders: DshProviderPreset[];
          acpAgents?: AcpAgentPreset[];
        }>("/api/config");
        if (!request.isCurrent(transitionedSessionId)) return;
        setConfig(cfg.config);
        setDshProviders(cfg.dshProviders ?? []);
        if (cfg.acpAgents) setAcpAgents(cfg.acpAgents);
      }
    } catch (err) {
      if (!request.isCurrent(transitionedSessionId)) return;
      setError(err instanceof Error ? err.message : "派发对话任务失败");
      setRunningTask(false);
      throw err;
    } finally {
      if (request.isCurrent(transitionedSessionId)) setHandingOffConversation(false);
    }
  }, [replaceSession]);

  const renarrateStep = useCallback(async (stepIndex: number) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{ stepIndex: number; narrator: TourStep["narrator"] }>(
        `/api/steps/${stepIndex}/narrate`, { method: "POST" }
      );
      if (!request.isCurrent()) return;
      setSession((prev) => prev && prev.id === request.sessionId ? {
        ...prev,
        steps: prev.steps.map((step, index) => index === res.stepIndex ? { ...step, narrator: res.narrator } : step)
      } : prev);
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "重新精讲失败");
    }
  }, []);

  const narrateBatch = useCallback(async (payload: {
    stepIndices?: number[];
    startStep?: number;
    endStep?: number;
    allMissing?: boolean;
  }) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{ queued: number[]; totalQueued: number }>(
        "/api/steps/narrate-batch",
        { method: "POST", body: JSON.stringify(payload) }
      );
      if (!request.isCurrent()) return;
      const queued = new Set(res.queued);
      setSession((prev) =>
        prev && prev.id === request.sessionId
          ? {
              ...prev,
              steps: prev.steps.map((step, index) =>
                queued.has(index)
                  ? { ...step, narrator: { ...step.narrator, status: "pending" } }
                  : step
              )
            }
          : prev
      );
      return res;
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "批量精讲失败");
      throw err;
    }
  }, []);

  const pinStepNote = useCallback(async (
    stepIndex: number,
    payload: { content: string; question?: string; sourceMessageId?: string }
  ) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{
        stepIndex: number;
        note: StepPinnedNote;
        pinnedNotes: StepPinnedNote[];
      }>(`/api/steps/${stepIndex}/notes`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      if (!request.isCurrent()) return;
      setSession((prev) =>
        prev && prev.id === request.sessionId
          ? {
              ...prev,
              steps: prev.steps.map((step, index) =>
                index === res.stepIndex ? { ...step, pinnedNotes: res.pinnedNotes } : step
              )
            }
          : prev
      );
      return res.note;
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "钉选笔记失败");
      throw err;
    }
  }, []);

  const unpinStepNote = useCallback(async (stepIndex: number, noteId: string) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{ stepIndex: number; pinnedNotes: StepPinnedNote[] }>(
        `/api/steps/${stepIndex}/notes/${encodeURIComponent(noteId)}`,
        { method: "DELETE" }
      );
      if (!request.isCurrent()) return;
      setSession((prev) =>
        prev && prev.id === request.sessionId
          ? {
              ...prev,
              steps: prev.steps.map((step, index) =>
                index === res.stepIndex ? { ...step, pinnedNotes: res.pinnedNotes } : step
              )
            }
          : prev
      );
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "取消钉选失败");
      throw err;
    }
  }, []);

  const refreshDossier = useCallback(async () => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setAnalyzingDossier(true);
    setError(null);
    try {
      const res = await apiFetch<{ dossier: SessionDossier }>("/api/dossier/refresh", {
        method: "POST"
      });
      if (!request.isCurrent()) return;
      setSession((prev) => prev && prev.id === request.sessionId ? { ...prev, dossier: res.dossier } : prev);
      return res.dossier;
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "AI 提炼阶段失败");
      throw err;
    } finally {
      if (request.isCurrent()) setAnalyzingDossier(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const dismissedVersion =
      typeof window !== "undefined"
        ? window.localStorage.getItem("thought-tour:dismissed-release") ?? ""
        : "";
    void apiFetch<ReleaseCheckResponse>("/api/meta/update")
      .then((res) => {
        if (!active) return;
        if (res.hasUpdate && res.latestVersion && res.latestVersion !== dismissedVersion) {
          setReleaseUpdate(res);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const dismissReleaseUpdate = useCallback(() => {
    setReleaseUpdate((prev) => {
      if (prev?.latestVersion && typeof window !== "undefined") {
        try {
          window.localStorage.setItem("thought-tour:dismissed-release", prev.latestVersion);
        } catch {
          // ignore storage errors
        }
      }
      return null;
    });
  }, []);

  const createGitWalkthrough = useCallback(
    async (payload: { scope: WorkspaceGitDiffScope; ref?: string; title?: string }) => {
      const reqEpoch = windowEpochRef.current;
      setCreatingGitWalkthrough(true);
      setError(null);
      try {
        const res = await apiFetch<{ session: TourSession }>("/api/tour/git-diff", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        if (windowEpochRef.current !== reqEpoch) return null;
        setSession(res.session);
        setInspection(null);
        setTrajectoryDiff(null);
        return res.session;
      } catch (err) {
        if (windowEpochRef.current === reqEpoch) {
          setError(err instanceof Error ? err.message : "生成变更拓扑导览失败");
        }
        throw err;
      } finally {
        if (windowEpochRef.current === reqEpoch) setCreatingGitWalkthrough(false);
      }
    },
    []
  );

  const createOnboardingTour = useCallback(
    async (options: { maxSteps?: number; title?: string } = {}) => {
      const reqEpoch = windowEpochRef.current;
      setCreatingOnboardingTour(true);
      setError(null);
      try {
        const res = await apiFetch<{ session: TourSession }>("/api/tour/onboarding", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(options)
        });
        if (windowEpochRef.current !== reqEpoch) return null;
        replaceSession(res.session);
        void fetchSavedSessions().catch(() => undefined);
        setWindowNotice(`已生成架构入门导览：${res.session.title}（${res.session.steps.length} 步）`);
        return res.session;
      } catch (err) {
        if (windowEpochRef.current === reqEpoch) {
          setError(err instanceof Error ? err.message : "生成仓库架构入门导览失败");
        }
        throw err;
      } finally {
        if (windowEpochRef.current === reqEpoch) setCreatingOnboardingTour(false);
      }
    },
    [fetchSavedSessions, replaceSession]
  );

  const addReviewAnnotation = useCallback(
    async (payload: {
      file: string;
      startLine: number;
      endLine: number;
      kind: ReviewAnnotationKind;
      comment: string;
      codeSnippet?: string;
      stepIndex?: number;
    }) => {
      const request = captureSessionRequest(windowEpochRef, sessionIdRef);
      setError(null);
      try {
        const res = await apiFetch<{
          annotation: ReviewAnnotation;
          reviewAnnotations: ReviewAnnotation[];
        }>("/api/session/reviews", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        if (!request.isCurrent()) return;
        setSession((prev) =>
          prev && prev.id === request.sessionId
            ? { ...prev, reviewAnnotations: res.reviewAnnotations }
            : prev
        );
        return res.annotation;
      } catch (err) {
        if (!request.isCurrent()) return;
        setError(err instanceof Error ? err.message : "保存 Review 批注失败");
        throw err;
      }
    },
    []
  );

  const toggleReviewAnnotation = useCallback(async (id: string, resolved?: boolean) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{ reviewAnnotations: ReviewAnnotation[] }>(
        `/api/session/reviews/${encodeURIComponent(id)}/toggle`,
        { method: "POST", body: JSON.stringify(resolved === undefined ? {} : { resolved }) }
      );
      if (!request.isCurrent()) return;
      setSession((prev) =>
        prev && prev.id === request.sessionId
          ? { ...prev, reviewAnnotations: res.reviewAnnotations }
          : prev
      );
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "更新批注状态失败");
      throw err;
    }
  }, []);

  const deleteReviewAnnotation = useCallback(async (id: string) => {
    const request = captureSessionRequest(windowEpochRef, sessionIdRef);
    setError(null);
    try {
      const res = await apiFetch<{ reviewAnnotations: ReviewAnnotation[] }>(
        `/api/session/reviews/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      );
      if (!request.isCurrent()) return;
      setSession((prev) =>
        prev && prev.id === request.sessionId
          ? { ...prev, reviewAnnotations: res.reviewAnnotations }
          : prev
      );
    } catch (err) {
      if (!request.isCurrent()) return;
      setError(err instanceof Error ? err.message : "删除批注失败");
      throw err;
    }
  }, []);

  const exportInteractiveHtml = useCallback(
    async (targetSession: TourSession | null = session, theme: "dark" | "light" = "dark") => {
      if (!targetSession) return;
      const snippets = new Map<string, FileContentResponse>();
      const uniqueFiles = [
        ...new Set(targetSession.steps.map((s) => s.primaryFile).filter((f): f is string => Boolean(f)))
      ].slice(0, 24);
      const repoRoot = graph?.repoRoot ?? targetSession.repoRoot;
      const scannedAt = graph?.scannedAt ?? "";

      await Promise.all(
        uniqueFiles.map(async (relPath) => {
          const cacheKey = buildFileCacheKey({ relPath, repoRoot, scannedAt });
          const cached = fileCacheRef.current?.get(cacheKey);
          if (cached) {
            snippets.set(relPath, cached);
            return;
          }
          try {
            const loaded = await apiFetch<FileContentResponse>(
              `/api/file?relPath=${encodeURIComponent(relPath)}`
            );
            fileCacheRef.current?.set(cacheKey, { relPath, repoRoot, scannedAt }, loaded);
            snippets.set(relPath, loaded);
          } catch {
            // Fall back to preview if file is unavailable or outside workspace
          }
        })
      );
      const result = await downloadInteractiveTourHtml(targetSession, {
        graph,
        fileSnippets: snippets,
        theme
      });
      if (result.savedPath) {
        setWindowNotice(`已导出离线交互式 HTML 至 ${result.savedPath}`);
      }
    },
    [graph, session]
  );

  const importInteractiveHtml = useCallback(
    async (html: string, filename?: string) => {
      const epoch = windowEpochRef.current;
      setError(null);
      try {
        const res = await apiFetch<{
          session: TourSession;
          mergeMode?: "imported" | "merged";
          addedReviewsCount?: number;
          updatedReviewsCount?: number;
          workspaceMatch: {
            repoRoot: string | null;
            repoName: string;
            matchedFiles: string[];
            missingFiles: string[];
            totalFiles: number;
          };
          skippedSecretFiles: string[];
        }>("/api/session/import-html", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ html, ...(filename ? { filename } : {}) })
        });
        if (windowEpochRef.current !== epoch) return null;
        replaceSession(res.session);
        void fetchSavedSessions().catch(() => undefined);
        if (res.mergeMode === "merged") {
          const added = res.addedReviewsCount ?? 0;
          const updated = res.updatedReviewsCount ?? 0;
          setWindowNotice(
            added > 0 || updated > 0
              ? `已从离线 HTML 增量合并 ${added} 条新批注${updated ? `、更新 ${updated} 条` : ""}到当前会话，可在顶栏「Review 清单」一键派发修复`
              : "已校验离线 HTML 批注，当前会话已是最新状态"
          );
          return res;
        }
        const { matchedFiles, missingFiles, totalFiles, repoName } = res.workspaceMatch;
        const matchSummary =
          totalFiles === 0
            ? `已回导为动态会话（${res.session.steps.length} 步）`
            : missingFiles.length === 0
              ? `已回导为动态会话（已关联本地 ${matchedFiles.length}/${totalFiles} 个源码文件）`
              : matchedFiles.length > 0
                ? `已回导为动态会话（已关联 ${matchedFiles.length}/${totalFiles} 个本地文件，其余 ${missingFiles.length} 个使用内嵌快照）`
                : `已回导为动态会话（使用内嵌源码快照；打开本地仓库「${repoName}」后可自动关联完整代码与调用链）`;
        setWindowNotice(matchSummary);
        return res;
      } catch (err) {
        if (windowEpochRef.current !== epoch) return null;
        const message = err instanceof Error ? err.message : "导入静态 HTML 导览失败";
        setError(message);
        throw err;
      }
    },
    [fetchSavedSessions, replaceSession]
  );

  const inspectFile = useCallback((relPath: string, line?: number) => {
    setInspection({ scope: inspectionScope, path: relPath, line });
  }, [inspectionScope]);

  const sendEditorFocus = useCallback((relPath: string, startLine?: number, endLine?: number) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: "editor.focus", relPath, startLine, endLine })
      );
    }
  }, []);

  const resetInspectedFile = () => setInspection(null);

  return {
    windowId,
    windows,
    windowNotice,
    setWindowNotice,
    switchWindow,
    focusOrSwitchWindow,
    openWindowPopup,
    createWindow,
    closeWindow,
    graph,
    workspaceFiles,
    session,
    activeStep,
    config,
    dshProviders,
    acpAgents,
    skills,
    clients,
    wsConnected,
    lastStepFile,
    activeFileToDisplay,
    isManualInspection: Boolean(currentInspection),
    inspectedLine: currentInspection?.line ?? null,
    fileContent,
    loadingFile,
    scanning,
    pickingRepo,
    runningTask,
    sendingActor,
    sendingNarrator,
    pendingNarratorQuestion,
    analyzingDossier,
    dshSessions,
    loadingDshSessions,
    savedSessions,
    loadingSavedSessions,
    forking,
    refreshingConfig,
    distillingConversation,
    handingOffConversation,
    trajectoryDiff,
    loadingDiff,
    error,
    setError,
    browseDirectory,
    pickRepo,
    scanRepo,
    runTask,
    stopTask,
    clearSession,
    sendActorMessage,
    sendNarratorMessage,
    analyzeSession,
    fetchDshSessions,
    fetchSavedSessions,
    loadSavedSession,
    deleteSavedSession,
    forkSession,
    fetchTrajectoryDiff,
    importDsh,
    syncSession,
    updateConfig,
    refreshConfig,
    fetchProviderModels,
    distillConversation,
    handoffConversation,
    renarrateStep,
    narrateBatch,
    pinStepNote,
    unpinStepNote,
    addReviewAnnotation,
    toggleReviewAnnotation,
    deleteReviewAnnotation,
    createGitWalkthrough,
    creatingGitWalkthrough,
    createOnboardingTour,
    creatingOnboardingTour,
    exportInteractiveHtml,
    importInteractiveHtml,
    releaseUpdate,
    dismissReleaseUpdate,
    refreshDossier,
    selectStep,
    nextStep,
    prevStep,
    stepOrderMode,
    setStepOrderMode,
    readingOrder,
    reorderingReading,
    reorderSessionForReading,
    toggleLiveFollow,
    inspectFile,
    sendEditorFocus,
    resetInspectedFile
  };
}
