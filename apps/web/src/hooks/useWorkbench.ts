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
  TourStep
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

  const [inspectedFilePath, setInspectedFilePath] = useState<string | null>(null);
  const [inspectedLine, setInspectedLine] = useState<number | null>(null);
  const [fileContent, setFileContent] = useState<FileContentResponse | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  const [scanning, setScanning] = useState(false);
  const [runningTask, setRunningTask] = useState(false);
  const [dshSessions, setDshSessions] = useState<DshSessionSummary[]>([]);
  const [loadingDshSessions, setLoadingDshSessions] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);

  const refreshState = useCallback(async () => {
    try {
      const state = await apiFetch<{
        graph: CodeGraph | null;
        session: TourSession | null;
        config: DualModelConfigSummary;
        dshProviders: DshProviderPreset[];
        clients: ClientsStatus;
      }>("/api/state");
      setGraph(state.graph);
      setSession(state.session);
      setConfig(state.config);
      setDshProviders(state.dshProviders ?? []);
      setClients(state.clients);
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
            setInspectedFilePath(null);
            setInspectedLine(null);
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
    if (!session || session.steps.length === 0) return null;
    const idx = Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1));
    return session.steps[idx] ?? null;
  }, [session]);

  const activeFileToDisplay = inspectedFilePath ?? activeStep?.primaryFile ?? graph?.entryPoints[0] ?? null;

  // Reset manual file override when step changes
  useEffect(() => {
    setInspectedFilePath(null);
    setInspectedLine(null);
  }, [session?.id, session?.activeStepIndex]);

  useEffect(() => {
    if (!activeFileToDisplay || !graph) {
      setFileContent(null);
      return;
    }
    let cancelled = false;
    setLoadingFile(true);
    apiFetch<FileContentResponse>(
      `/api/file?relPath=${encodeURIComponent(activeFileToDisplay)}`
    )
      .then((res) => {
        if (!cancelled) setFileContent(res);
      })
      .catch(() => {
        if (!cancelled) setFileContent(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingFile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeFileToDisplay, graph?.repoRoot, graph?.scannedAt]);

  const selectStep = useCallback(
    async (stepIndex: number) => {
      if (!session) return;
      const clamped = Math.max(0, Math.min(stepIndex, session.steps.length - 1));
      setSession((prev) =>
        prev
          ? {
              ...prev,
              activeStepIndex: clamped,
              liveFollow: clamped === prev.steps.length - 1 ? prev.liveFollow : false
            }
          : prev
      );
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "nav.select", stepIndex: clamped }));
      } else {
        await apiFetch(`/api/steps/${clamped}/select`, { method: "POST" }).catch(() => {});
      }
    },
    [session]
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
        setSession(res.session);
      } catch (err) {
        setError(err instanceof Error ? err.message : "执行任务失败");
        setRunningTask(false);
      }
    },
    []
  );

  const stopTask = useCallback(async () => {
    try {
      await apiFetch("/api/tasks/stop", { method: "POST" });
    } catch {
      // Ignore
    } finally {
      setRunningTask(false);
    }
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
      if (res.graph) setGraph(res.graph);
      setSession(res.session);
      setRunningTask(liveWatch);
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
    const res = await apiFetch<{ stepIndex: number; narrator: TourStep["narrator"] }>(
      `/api/steps/${stepIndex}/narrate`,
      { method: "POST" }
    );
    setSession((prev) =>
      prev
        ? {
            ...prev,
            steps: prev.steps.map((s, idx) =>
              idx === res.stepIndex ? { ...s, narrator: res.narrator } : s
            )
          }
        : prev
    );
  }, []);

  const inspectFile = useCallback((relPath: string, line?: number) => {
    setInspectedFilePath(relPath);
    setInspectedLine(line ?? null);
  }, []);

  return {
    graph,
    session,
    activeStep,
    config,
    dshProviders,
    clients,
    wsConnected,
    activeFileToDisplay,
    inspectedFilePath,
    inspectedLine,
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
    fetchDshSessions,
    importDsh,
    updateConfig,
    renarrateStep,
    selectStep,
    nextStep,
    prevStep,
    toggleLiveFollow,
    inspectFile
  };
}
