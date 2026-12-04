import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Waypoints, X } from "lucide-react";
import type { ChatChannel } from "@thought-tour/shared";
import { useWorkbench } from "./hooks/useWorkbench.js";
import { TopBar } from "./components/TopBar.js";
import { CodeGraphView } from "./components/CodeGraphView.js";
import { GuideDock, type GuidePopover } from "./components/GuideDock.js";
import { CodeViewer, type FileDiscoveryState } from "./components/CodeViewer.js";
import { ChatPanel, type ChatLayoutMode } from "./components/ChatPanel.js";
import { DshDrawer } from "./components/DshDrawer.js";
import { ConfigDrawer } from "./components/ConfigDrawer.js";
import { buildExplorationGraph } from "./lib/explorationGraph.js";

export function App() {
  const embedParams = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const isVsCodeEmbed = params.get("embed") === "vscode";
    const initialTheme: "dark" | "light" =
      params.get("theme") === "light" ? "light" : "dark";
    return { isVsCodeEmbed, initialTheme };
  }, []);

  const wb = useWorkbench();
  const [theme, setTheme] = useState<"dark" | "light">(embedParams.initialTheme);
  const [runMode, setRunMode] = useState<"auto" | "open-cot-api" | "local-guided">("auto");
  const [split, setSplit] = useState(48);
  const [chatWidth, setChatWidth] = useState(360);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMode, setChatMode] = useState<ChatLayoutMode>("tabs");
  const [chatTab, setChatTab] = useState<ChatChannel>("actor");
  const [chatFocusTrigger, setChatFocusTrigger] = useState(0);
  const [dshOpen, setDshOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const codePane = useRef<HTMLDivElement>(null);

  const inspectRef = useRef(wb.inspectFile);
  inspectRef.current = wb.inspectFile;
  const sendNarratorRef = useRef(wb.sendNarratorMessage);
  sendNarratorRef.current = wb.sendNarratorMessage;
  const activeStepRef = useRef(wb.activeStep);
  activeStepRef.current = wb.activeStep;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (configOpen) {
        setConfigOpen(false);
      } else if (dshOpen) {
        setDshOpen(false);
      } else if (chatOpen) {
        setChatOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chatOpen, configOpen, dshOpen]);

  const askSelection = useCallback(
    (payload: {
      relPath: string;
      startLine: number;
      endLine: number;
      selectedText: string;
      customPrompt?: string;
    }) => {
      const { relPath, startLine, endLine, selectedText, customPrompt } = payload;
      setChatTab("narrator");
      setChatOpen(true);
      setChatFocusTrigger((n) => n + 1);
      if (relPath) {
        inspectRef.current(relPath, startLine);
      }

      const rangeLabel =
        startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}–${endLine} 行`;
      const question =
        customPrompt?.trim() ||
        `请结合当前探索路线，解释 \`${relPath || "当前文件"}\` ${rangeLabel}这段选区代码在架构中的作用与设计意图：\n\`\`\`\n${selectedText.slice(0, 1200)}\n\`\`\``;
      void sendNarratorRef.current(question, {
        stepIndex: activeStepRef.current?.index,
        relPath: relPath || undefined,
        focusLine: startLine
      });
    },
    []
  );

  // VS Code Webview iframe bridge (ready, theme sync, ask-selection)
  useEffect(() => {
    if (!embedParams.isVsCodeEmbed) return;
    function onMessage(event: MessageEvent) {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

      if (msg.type === "thought-tour:theme") {
        if (msg.theme === "light" || msg.theme === "dark") {
          setTheme(msg.theme);
        }
      } else if (msg.type === "thought-tour:ask-selection") {
        const relPath = typeof msg.relPath === "string" ? msg.relPath : "";
        const startLine = typeof msg.startLine === "number" ? msg.startLine : 1;
        const endLine = typeof msg.endLine === "number" ? msg.endLine : startLine;
        const selectedText = typeof msg.selectedText === "string" ? msg.selectedText : "";
        const customPrompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";

        askSelection({ relPath, startLine, endLine, selectedText, customPrompt });
      }
    }
    window.addEventListener("message", onMessage);
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "thought-tour:ready" }, "*");
    }
    return () => window.removeEventListener("message", onMessage);
  }, [askSelection, embedParams.isVsCodeEmbed]);

  const knownFiles = useMemo(() => {
    const set = new Set<string>();
    for (const f of wb.workspaceFiles) set.add(f.relPath);
    for (const node of wb.graph?.nodes ?? []) set.add(node.id);
    for (const step of wb.session?.steps ?? []) {
      if (step.primaryFile) set.add(step.primaryFile);
      for (const f of step.targetFiles) set.add(f);
    }
    return set;
  }, [wb.graph?.nodes, wb.session?.steps, wb.workspaceFiles]);

  const discoveredRoles = useMemo(() => {
    const map = new Map<string, FileDiscoveryState>();
    const { nodes } = buildExplorationGraph(wb.graph, wb.session, {
      showBlast: false,
      showCandidates: true
    });
    for (const node of nodes) {
      map.set(node.file, node.active ? "active" : node.kind);
    }
    return map;
  }, [wb.graph, wb.session]);

  const hasChatActivity = Boolean(
    (wb.session?.actorMessages?.length ?? 0) > 0 ||
      (wb.session?.narratorMessages?.length ?? 0) > 0 ||
      wb.runningTask ||
      wb.sendingActor ||
      wb.sendingNarrator
  );

  const handleInspectFile = useCallback(
    (relPath: string, line?: number, endLine?: number) => {
      wb.inspectFile(relPath, line);
      if (embedParams.isVsCodeEmbed && window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: "thought-tour:open-file", relPath, line, endLine },
          "*"
        );
      }
      if (embedParams.isVsCodeEmbed || wb.clients.vscode > 0) {
        wb.sendEditorFocus(relPath, line, endLine);
      }
      if (!embedParams.isVsCodeEmbed && window.matchMedia("(max-width: 760px)").matches) {
        codePane.current?.scrollIntoView({ block: "start" });
      }
    },
    [embedParams.isVsCodeEmbed, wb]
  );

  const handleSendActorFromOutside = async (prompt: string) => {
    setChatTab("actor");
    setChatOpen(true);
    await wb.sendActorMessage(prompt, runMode);
  };

  const handleSendNarrator = async (question: string, skillId?: string) => {
    setChatTab("narrator");
    setChatOpen(true);
    await wb.sendNarratorMessage(question, {
      skillId,
      stepIndex: wb.activeStep?.index,
      relPath: wb.activeFileToDisplay ?? undefined,
      focusLine:
        wb.inspectedLine ??
        (wb.activeFileToDisplay === wb.activeStep?.primaryFile
          ? wb.activeStep?.focusRange?.startLine
          : undefined)
    });
  };

  const handleAskStep = () => {
    setChatTab("narrator");
    setChatOpen(true);
    setChatFocusTrigger((n) => n + 1);
  };

  const splitStyle = {
    "--code-width": `${split}%`,
    "--code-ratio": `${(split / 100).toFixed(4)}`,
    "--chat-width": `${chatWidth}px`
  } as CSSProperties;

  return (
    <div className={`app-stage${embedParams.isVsCodeEmbed ? " is-vscode-embed" : ""}`}>
      <TopBar
        graph={wb.graph}
        workspaceFileCount={wb.workspaceFiles.length}
        session={wb.session}
        clients={wb.clients}
        scanning={wb.scanning}
        runningTask={wb.runningTask}
        chatOpen={chatOpen}
        hasChatActivity={hasChatActivity}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        onScanRepo={wb.scanRepo}
        onSendActor={handleSendActorFromOutside}
        onSendNarrator={(q) => handleSendNarrator(q)}
        onStopTask={wb.stopTask}
        onToggleChat={() => setChatOpen((v) => !v)}
        onOpenDshDrawer={() => setDshOpen(true)}
        onOpenConfigDrawer={() => setConfigOpen(true)}
      />

      {wb.error && (
        <div className="error-toast" role="alert">
          <span>{wb.error}</span>
          <button
            type="button"
            className="btn-icon"
            onClick={() => wb.setError(null)}
            aria-label="关闭错误提示"
          >
            <X size={13} />
          </button>
        </div>
      )}

      <main
        className={`workbench-split${chatOpen ? " has-chat" : ""}${
          embedParams.isVsCodeEmbed ? " is-embed" : ""
        }`}
        style={splitStyle}
      >
        {!embedParams.isVsCodeEmbed && (
          <>
            <div className="code-pane" ref={codePane}>
              <CodeViewer
                graph={wb.graph}
                workspaceFiles={wb.workspaceFiles}
                discoveredRoles={discoveredRoles}
                session={wb.session}
                activeStep={wb.activeStep}
                fileContent={wb.fileContent}
                loadingFile={wb.loadingFile}
                displayedFile={wb.activeFileToDisplay}
                inspectedLine={wb.inspectedLine}
                onSelectFile={handleInspectFile}
                onResetToStepFile={wb.resetInspectedFile}
                onSelectStep={(index) =>
                  void wb.selectStep(index, wb.activeFileToDisplay ?? undefined)
                }
                onAskSelection={askSelection}
              />
            </div>

            <div
              className="pane-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整代码窗宽度"
              aria-valuemin={28}
              aria-valuemax={68}
              aria-valuenow={Math.round(split)}
              tabIndex={0}
              onPointerDown={(event) => {
                if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
                if (!bounds) return;
                const availWidth = chatOpen
                  ? Math.max(400, bounds.width - chatWidth - 24)
                  : bounds.width;
                setSplit(
                  Math.min(68, Math.max(28, ((event.clientX - bounds.left) / availWidth) * 100))
                );
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                setSplit((width) =>
                  Math.min(68, Math.max(28, width + (event.key === "ArrowRight" ? 3 : -3)))
                );
              }}
              onDoubleClick={() => setSplit(48)}
            />
          </>
        )}

        <ExplorationPane
          key={wb.session?.id ?? "idle"}
          wb={wb}
          onInspectFile={handleInspectFile}
          onQuickTask={(task) => void handleSendActorFromOutside(task)}
          onClearSession={() => void wb.clearSession()}
          onAskStep={handleAskStep}
        />

        {chatOpen && (
          <>
            <div
              className="pane-splitter chat-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整对话面板宽度"
              aria-valuemin={280}
              aria-valuemax={540}
              aria-valuenow={Math.round(chatWidth)}
              tabIndex={0}
              onPointerDown={(event) => {
                if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
                if (!bounds) return;
                setChatWidth(
                  Math.min(540, Math.max(280, Math.round(bounds.right - event.clientX - 12)))
                );
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                setChatWidth((w) =>
                  Math.min(540, Math.max(280, w + (event.key === "ArrowLeft" ? 24 : -24)))
                );
              }}
              onDoubleClick={() => setChatWidth(360)}
            />

            <ChatPanel
              open={chatOpen}
              mode={chatMode}
              activeTab={chatTab}
              focusTrigger={chatFocusTrigger}
              session={wb.session}
              activeStep={wb.activeStep}
              displayedFile={wb.activeFileToDisplay}
              inspectedLine={wb.inspectedLine}
              knownFiles={knownFiles}
              hasGraph={!!wb.graph}
              actorModelName={wb.config?.actor.model}
              narratorModelName={
                wb.config?.narrator.enabled ? wb.config.narrator.model : "即时规则解说"
              }
              skills={wb.skills}
              runningTask={wb.runningTask}
              sendingActor={wb.sendingActor}
              sendingNarrator={wb.sendingNarrator}
              pendingNarratorQuestion={wb.pendingNarratorQuestion}
              analyzingDossier={wb.analyzingDossier}
              onChangeMode={setChatMode}
              onChangeTab={setChatTab}
              onClose={() => setChatOpen(false)}
              onSendActor={(msg, reset) => wb.sendActorMessage(msg, runMode, { reset })}
              onStopActor={wb.stopTask}
              onSendNarrator={(msg, skillId) => handleSendNarrator(msg, skillId)}
              onAnalyzeSession={(skillId, forceLlm) => wb.analyzeSession(skillId, forceLlm)}
              onSelectStep={(idx) => void wb.selectStep(idx)}
              onInspectFile={handleInspectFile}
              onResetSession={wb.clearSession}
            />
          </>
        )}
      </main>

      <DshDrawer
        open={dshOpen}
        currentSession={wb.session}
        sessions={wb.dshSessions}
        loading={wb.loadingDshSessions}
        savedSessions={wb.savedSessions}
        loadingSaved={wb.loadingSavedSessions}
        onClose={() => setDshOpen(false)}
        onRefresh={wb.fetchDshSessions}
        onImport={(logPath, liveWatch) => wb.importDsh(logPath, liveWatch)}
        onRefreshSaved={wb.fetchSavedSessions}
        onLoadSaved={wb.loadSavedSession}
        onDeleteSaved={wb.deleteSavedSession}
      />

      <ConfigDrawer
        open={configOpen}
        config={wb.config}
        dshProviders={wb.dshProviders}
        runMode={runMode}
        onChangeRunMode={setRunMode}
        onClose={() => setConfigOpen(false)}
        onSave={wb.updateConfig}
      />
    </div>
  );
}

function ExplorationPane({
  wb,
  onInspectFile,
  onQuickTask,
  onClearSession,
  onAskStep
}: {
  wb: ReturnType<typeof useWorkbench>;
  onInspectFile: (path: string, line?: number) => void;
  onQuickTask: (task: string) => void;
  onClearSession: () => void;
  onAskStep: () => void;
}) {
  const [popover, setPopover] = useState<GuidePopover>("none");
  const [pinBlast, setPinBlast] = useState(false);

  return (
    <section className="exploration-pane" aria-label="模型探索路径">
      <div className="pane-header exploration-header">
        <div className="exploration-title-group">
          <Waypoints size={16} />
          <h1>探索路径</h1>
        </div>
        {wb.session?.task && (
          <span className="exploration-session-task" title={wb.session.task}>
            {wb.session.task}
          </span>
        )}
      </div>
      <CodeGraphView
        graph={wb.graph}
        session={wb.session}
        displayedFile={wb.activeFileToDisplay}
        lastStepFile={wb.lastStepFile}
        showBlast={pinBlast || popover === "context"}
        onSelectFile={onInspectFile}
        onNextStep={wb.nextStep}
        onQuickTask={onQuickTask}
        onClearSession={onClearSession}
      />
      <GuideDock
        session={wb.session}
        activeStep={wb.activeStep}
        popover={popover}
        pinBlast={pinBlast}
        onPrev={wb.prevStep}
        onNext={wb.nextStep}
        onSelect={(index) => void wb.selectStep(index)}
        onToggleLiveFollow={wb.toggleLiveFollow}
        onSetPopover={setPopover}
        onTogglePin={() => setPinBlast((value) => !value)}
        onRenarrate={wb.renarrateStep}
        onInspectFile={onInspectFile}
        onAskStep={onAskStep}
      />
    </section>
  );
}
