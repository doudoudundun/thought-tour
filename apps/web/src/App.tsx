import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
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
  const wb = useWorkbench();
  const [theme, setTheme] = useState<"dark" | "light">("dark");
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

  const discoveredRoles = useMemo(() => {
    const map = new Map<string, FileDiscoveryState>();
    const { nodes } = buildExplorationGraph(wb.graph, wb.session, false);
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

  const handleInspectFile = (relPath: string, line?: number) => {
    wb.inspectFile(relPath, line);
    if (window.matchMedia("(max-width: 760px)").matches) {
      codePane.current?.scrollIntoView({ block: "start" });
    }
  };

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
    <div className="app-stage">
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
        className={`workbench-split${chatOpen ? " has-chat" : ""}`}
        style={splitStyle}
      >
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
            onSelectFile={wb.inspectFile}
            onResetToStepFile={wb.resetInspectedFile}
            onSelectStep={(index) =>
              void wb.selectStep(index, wb.activeFileToDisplay ?? undefined)
            }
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
        sessions={wb.dshSessions}
        loading={wb.loadingDshSessions}
        onClose={() => setDshOpen(false)}
        onRefresh={wb.fetchDshSessions}
        onImport={(logPath, liveWatch) => wb.importDsh(logPath, liveWatch)}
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
