import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ClientsStatus,
  CodeGraph,
  DshProviderPreset,
  DshSessionSummary,
  DualModelConfigSummary,
  FileContentResponse,
  ReasoningEffort,
  ServerWsEvent,
  TourSession,
  TourStep,
  WorkspaceFileEntry,
  WorkspaceFilesResponse
} from "@thought-tour/shared";

export interface ConfigUpdatePayload {
  actor?: {
    source: "dsh" | "manual";
    dshProviderId?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  narrator?: {
    enabled?: boolean;
    language?: "zh" | "en";
    source?: "dsh" | "manual";
    dshProviderId?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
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

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    },
    ...init
  });
  const data = (await resp.json().catch(() => ({}))) as T & { error?: string };
  if (!resp.ok) {
    throw new Error(data.error || `请求失败 (${resp.status})`);
  }
  return data;
}

export function useWorkbench() {
  const [graph, setGraph] = useState<CodeGraph | null>(null);
  const [session, setSession] = useState<TourSession | null>(null);
  const [config, setConfig] = useState<DualModelConfigSummary | null>(null);
  const [dshProviders, setDshProviders] = useState<DshProviderPreset[]>([]);
  const [clients, setClients] = useState<ClientsStatus>({ web: 0, vscode: 0 });
  const [wsConnected, setWsConnected] = useState(false);

  const [inspection, setInspection] = useState<{ scope: string; path: string; line?: number } | null>(null);
  const [fileResult, setFileResult] = useState<{ request: string; content: FileContentResponse | null } | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);

  const [scanning, setScanning] = useState(false);
  const [runningTask, setRunningTask] = useState(false);
  const [dshSessions, setDshSessions] = useState<DshSessionSummary[]>([]);
  const [loadingDshSessions, setLoadingDshSessions] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const receivedWsState = useRef(false);

  const refreshState = useCallback(async () => {
    try {
      const state = await apiFetch<{
        graph: CodeGraph | null;
        session: TourSession | null;
        config: DualModelConfigSummary;
        dshProviders: DshProviderPreset[];
        clients: ClientsStatus;
      }>("/api/state");
      if (!receivedWsState.current) {
        setGraph(state.graph);
        setSession(state.session);
        setClients(state.clients);
      }
      setConfig(state.config);
      setDshProviders(state.dshProviders ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载工作台状态失败");
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // WebSocket live connection + auto-reconnect
  useEffect(() => {
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    function connect() {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        attempt = 0;
        setWsConnected(true);
        ws.send(JSON.stringify({ type: "client.hello", role: "web" }));
      };

      ws.onmessage = (evt) => {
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
            setSession(parsed.session);
            setClients(parsed.clients);
            break;
          case "graph.ready":
            setGraph(parsed.graph);
            break;
          case "step.added":
            setSession((prev) => {
              if (!prev) return prev;
              const existingIdx = prev.steps.findIndex((s) => s.id === parsed.step.id);
              const nextSteps =
                existingIdx >= 0
                  ? prev.steps.map((s, idx) => (idx === existingIdx ? parsed.step : s))
                  : [...prev.steps, parsed.step];
              return {
                ...prev,
                steps: nextSteps,
                activeStepIndex: parsed.activeStepIndex,
                updatedAt: parsed.step.timestamp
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
          case "step.active":
            setSession((prev) =>
              prev
                ? {
                    ...prev,
                    activeStepIndex: parsed.activeStepIndex,
                    liveFollow: parsed.liveFollow
                  }
                : prev
            );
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
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        wsRef.current = null;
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
      wsRef.current?.close();
    };
  }, []);

  const activeStep: TourStep | null = useMemo(() => {
    if (!session || session.activeStepIndex < 0 || (graph && session.repoRoot !== graph.repoRoot)) return null;
    const idx = Math.min(session.activeStepIndex, session.steps.length - 1);
    return session.steps[idx] ?? null;
  }, [session, graph?.repoRoot]);

  const inspectionScope = JSON.stringify([graph?.repoRoot, session?.id, session?.activeStepIndex]);
  const currentInspection = inspection?.scope === inspectionScope ? inspection : null;
  const lastStepFile = useMemo(() => {
    if (!session || !activeStep) return null;
    for (let index = Math.min(session.activeStepIndex, session.steps.length - 1); index >= 0; index--) {
      const file = session.steps[index].primaryFile;
      if (file) return file;
    }
    return null;
  }, [session, activeStep]);
  const activeFileToDisplay =
    currentInspection?.path ??
    lastStepFile ??
    graph?.entryPoints[0] ??
    graph?.nodes[0]?.id ??
    workspaceFiles[0]?.relPath ??
    null;
  const refreshAfterEdit = activeFileToDisplay === activeStep?.primaryFile &&
    (activeStep?.actionKind === "edit" || activeStep?.actionKind === "write") ? [session?.id, activeStep.id] : null;
  const fileRequest = activeFileToDisplay && graph
    ? JSON.stringify([graph.repoRoot, graph.scannedAt, activeFileToDisplay, refreshAfterEdit]) : null;
  const fileContent = fileRequest && fileResult?.request === fileRequest ? fileResult.content : null;
  const loadingFile = !!fileRequest && fileResult?.request !== fileRequest;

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
    if (!activeFileToDisplay || !fileRequest) return;
    const request = new AbortController();
    apiFetch<FileContentResponse>(
      `/api/file?relPath=${encodeURIComponent(activeFileToDisplay)}`, { signal: request.signal }
    )
      .then((res) => {
        if (!request.signal.aborted) setFileResult({ request: fileRequest, content: res });
      })
      .catch(() => {
        if (!request.signal.aborted) setFileResult({ request: fileRequest, content: null });
      });
    return () => request.abort();
  }, [activeFileToDisplay, fileRequest]);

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
    if (!session || session.activeStepIndex >= session.steps.length - 1) return;
    void selectStep(session.activeStepIndex + 1);
  }, [selectStep, session]);

  const prevStep = useCallback(() => {
    if (!session || session.activeStepIndex <= 0) return;
    void selectStep(session.activeStepIndex - 1);
  }, [selectStep, session]);

  const toggleLiveFollow = useCallback((liveFollow: boolean) => {
    setSession((prev) => (prev ? { ...prev, liveFollow } : prev));
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "nav.liveFollow", liveFollow }));
    }
  }, []);

  // Global Left / Right keyboard navigation
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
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
    setScanning(true);
    setError(null);
    try {
      const res = await apiFetch<{ graph: CodeGraph }>("/api/workspace/scan", {
        method: "POST",
        body: JSON.stringify({ repoRoot })
      });
      setGraph(res.graph);
      setSession((current) => current?.repoRoot === res.graph.repoRoot ? current : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "扫描仓库失败");
    } finally {
      setScanning(false);
    }
  }, []);

  const runTask = useCallback(
    async (task: string, mode: "auto" | "open-cot-api" | "local-guided") => {
      setRunningTask(true);
      setError(null);
      try {
        const res = await apiFetch<{ session: TourSession }>("/api/tasks/run", {
          method: "POST",
          body: JSON.stringify({ task, mode })
        });
        setSession((current) => current?.id === res.session.id ? current : res.session);
      } catch (err) {
        setError(err instanceof Error ? err.message : "执行任务失败");
      } finally {
        setRunningTask(false);
      }
    },
    []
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
    try {
      await apiFetch<{ ok: boolean; session: null }>("/api/session/clear", { method: "POST" });
    } catch {
      // Allow local clearing if endpoint is temporarily unavailable
    }
    setSession(null);
    setInspection(null);
  }, []);

  const fetchDshSessions = useCallback(async () => {
    setLoadingDshSessions(true);
    try {
      const res = await apiFetch<{ sessions: DshSessionSummary[] }>("/api/dsh/sessions");
      setDshSessions(res.sessions);
    } catch (err) {
      setError(err instanceof Error ? err.message : "扫描 DSH 会话失败");
    } finally {
      setLoadingDshSessions(false);
    }
  }, []);

  const importDsh = useCallback(
    async (logPath: string, liveWatch: boolean, repoRootOverride?: string) => {
      setError(null);
      const res = await apiFetch<{ session: TourSession; graph: CodeGraph | null }>(
        "/api/dsh/import",
        {
          method: "POST",
          body: JSON.stringify({ logPath, liveWatch, repoRootOverride })
        }
      );
      setGraph(res.graph);
      setSession((current) => current?.id === res.session.id ? current : res.session);
    },
    []
  );

  const updateConfig = useCallback(async (payload: ConfigUpdatePayload) => {
    setError(null);
    const res = await apiFetch<{
      config: DualModelConfigSummary;
      dshProviders: DshProviderPreset[];
    }>("/api/config", {
      method: "POST",
      body: JSON.stringify(payload)
    });
    setConfig(res.config);
    setDshProviders(res.dshProviders);
  }, []);

  const renarrateStep = useCallback(async (stepIndex: number) => {
    setError(null);
    try {
      const res = await apiFetch<{ stepIndex: number; narrator: TourStep["narrator"] }>(
        `/api/steps/${stepIndex}/narrate`, { method: "POST" }
      );
      setSession((prev) => prev && prev.id === session?.id ? {
        ...prev,
        steps: prev.steps.map((step, index) => index === res.stepIndex ? { ...step, narrator: res.narrator } : step)
      } : prev);
    } catch (err) {
      setError(err instanceof Error ? err.message : "重新精讲失败");
    }
  }, [session?.id]);

  const inspectFile = useCallback((relPath: string, line?: number) => {
    setInspection({ scope: inspectionScope, path: relPath, line });
  }, [inspectionScope]);

  const resetInspectedFile = () => setInspection(null);

  return {
    graph,
    workspaceFiles,
    session,
    activeStep,
    config,
    dshProviders,
    clients,
    wsConnected,
    lastStepFile,
    activeFileToDisplay,
    inspectedLine: currentInspection?.line ?? null,
    fileContent,
    loadingFile,
    scanning,
    runningTask,
    dshSessions,
    loadingDshSessions,
    error,
    setError,
    scanRepo,
    runTask,
    stopTask,
    clearSession,
    fetchDshSessions,
    importDsh,
    updateConfig,
    renarrateStep,
    selectStep,
    nextStep,
    prevStep,
    toggleLiveFollow,
    inspectFile,
    resetInspectedFile
  };
}
