import { lazy, Suspense } from "react";
import { Columns2, Terminal, X } from "lucide-react";
import type { ChatChannel, SessionPhase } from "@thought-tour/shared";
import type { ChatLayoutMode } from "../components/ChatPanel.js";
import { ToolResultPanel } from "../components/ToolResultPanel.js";
import { IntentPanel } from "../features/intent/IntentPanel.js";
import type { ActorRunMode, useWorkbench } from "../hooks/useWorkbench.js";
import type { WorkbenchPaneId } from "../lib/workbenchLayout.js";
import type { OverlayDrawerId } from "./overlayState.js";

const LazyChatPanel = lazy(() =>
  import("../components/ChatPanel.js").then((m) => ({ default: m.ChatPanel }))
);
const LazyDshDrawer = lazy(() =>
  import("../components/DshDrawer.js").then((m) => ({ default: m.DshDrawer }))
);
const LazyConfigDrawer = lazy(() =>
  import("../components/ConfigDrawer.js").then((m) => ({ default: m.ConfigDrawer }))
);
const LazyConversationHandoffDrawer = lazy(() =>
  import("../components/ConversationHandoffDrawer.js").then((m) => ({
    default: m.ConversationHandoffDrawer
  }))
);

export interface OverlayHostProps {
  activeDrawer: OverlayDrawerId;
  wb: ReturnType<typeof useWorkbench>;
  knownFiles: ReadonlySet<string>;
  chatMode: ChatLayoutMode;
  chatTab: ChatChannel;
  chatFocusTrigger: number;
  runMode: ActorRunMode;
  actorMaxSteps: number;
  isStreaming: boolean;
  onChangeChatMode: (mode: ChatLayoutMode) => void;
  onChangeChatTab: (tab: ChatChannel) => void;
  onChangeRunMode: (mode: ActorRunMode) => void;
  onChangeActorMaxSteps: (steps: number) => void;
  onInspectFile: (relPath: string, line?: number) => void;
  onSendNarrator: (question: string, skillId?: string) => Promise<void>;
  onContinueExplore: (area: string, suggestedFiles?: string[]) => void;
  onFocusStage: (phase: SessionPhase) => void;
  onAnalyzeStage: (phase: SessionPhase) => void;
  onForkStep: (stepIndex: number, defaultGuidance?: string) => void;
  onDockFromDrawer: (pane: WorkbenchPaneId) => void;
  onOpenHandoffDrawer: () => void;
  onAfterHandoff: () => void;
  onClose: () => void;
}

/**
 * Single centralized overlay host for all slide-over drawers (Intent & Stages,
 * Dual-Model Chat, Tool Output, DSH Import, and Model Config), enforcing
 * progressive disclosure with one-click docking into DockWorkspace.
 */
export function OverlayHost({
  activeDrawer,
  wb,
  knownFiles,
  chatMode,
  chatTab,
  chatFocusTrigger,
  runMode,
  actorMaxSteps,
  isStreaming,
  onChangeChatMode,
  onChangeChatTab,
  onChangeRunMode,
  onChangeActorMaxSteps,
  onInspectFile,
  onSendNarrator,
  onContinueExplore,
  onFocusStage,
  onAnalyzeStage,
  onForkStep,
  onDockFromDrawer,
  onOpenHandoffDrawer,
  onAfterHandoff,
  onClose
}: OverlayHostProps) {
  if (activeDrawer === "none") return null;

  if (activeDrawer === "handoff") {
    return (
      <Suspense fallback={null}>
        <LazyConversationHandoffDrawer
          open
          hasGraph={Boolean(wb.graph)}
          repoRoot={wb.graph?.repoRoot}
          config={wb.config}
          acpAgents={wb.acpAgents}
          actorMaxSteps={actorMaxSteps}
          distilling={wb.distillingConversation}
          handingOff={wb.handingOffConversation}
          onClose={onClose}
          onDistill={wb.distillConversation}
          onHandoff={wb.handoffConversation}
          onFetchProviderModels={wb.fetchProviderModels}
          onAfterHandoff={onAfterHandoff}
        />
      </Suspense>
    );
  }

  if (activeDrawer === "dsh") {
    return (
      <Suspense fallback={null}>
        <LazyDshDrawer
          open
          currentSession={wb.session}
          currentRepoRoot={wb.graph?.repoRoot}
          sessions={wb.dshSessions}
          loading={wb.loadingDshSessions}
          savedSessions={wb.savedSessions}
          loadingSaved={wb.loadingSavedSessions}
          onClose={onClose}
          onRefresh={wb.fetchDshSessions}
          onImport={(logPath, liveWatch) => wb.importDsh(logPath, liveWatch)}
          onRefreshSaved={wb.fetchSavedSessions}
          onLoadSaved={wb.loadSavedSession}
          onDeleteSaved={wb.deleteSavedSession}
          onOpenHandoffDrawer={onOpenHandoffDrawer}
        />
      </Suspense>
    );
  }

  if (activeDrawer === "config") {
    return (
      <Suspense fallback={null}>
        <LazyConfigDrawer
          open
          config={wb.config}
          dshProviders={wb.dshProviders}
          acpAgents={wb.acpAgents}
          runMode={runMode}
          actorMaxSteps={actorMaxSteps}
          refreshingConfig={wb.refreshingConfig}
          onRefreshConfig={wb.refreshConfig}
          onFetchProviderModels={wb.fetchProviderModels}
          onChangeRunMode={onChangeRunMode}
          onChangeActorMaxSteps={onChangeActorMaxSteps}
          onClose={onClose}
          onSave={wb.updateConfig}
        />
      </Suspense>
    );
  }

  return (
    <div
      className="drawer-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {activeDrawer === "intent" && (
        <div
          className="drawer-panel is-overlay-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="阶段与意图总览"
        >
          <IntentPanel
            mode="overlay"
            session={wb.session}
            analyzingDossier={wb.analyzingDossier}
            trajectoryDiff={wb.trajectoryDiff}
            loadingDiff={wb.loadingDiff}
            savedSessions={wb.savedSessions}
            onClose={onClose}
            onSelectStep={(index) => void wb.selectStep(index)}
            onInspectFile={onInspectFile}
            onAnalyzeSession={(forceLlm) =>
              void wb.analyzeSession(wb.session?.activeSkillId, forceLlm)
            }
            onContinueExplore={onContinueExplore}
            onDockAsPane={() => onDockFromDrawer("intent")}
            onFocusStage={onFocusStage}
            onAnalyzeStage={onAnalyzeStage}
            onForkStep={onForkStep}
            onCompareSession={(compareToId) => {
              if (wb.session?.id) {
                void wb.fetchTrajectoryDiff(wb.session.id, compareToId);
              }
            }}
            onLoadSavedSession={(sessionId) => {
              void wb.loadSavedSession(sessionId);
            }}
          />
        </div>
      )}

      {activeDrawer === "chat" && (
        <div
          className="drawer-panel is-chat-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="双模型工作台对话"
        >
          <Suspense fallback={<div className="dock-empty-pane">正在加载对话模块…</div>}>
            <LazyChatPanel
              open
              docked={false}
              mode={chatMode}
              activeTab={chatTab}
              focusTrigger={chatFocusTrigger}
              session={wb.session}
              activeStep={wb.activeStep}
              displayedFile={wb.activeFileToDisplay}
              inspectedLine={wb.inspectedLine}
              knownFiles={knownFiles}
              hasGraph={!!wb.graph}
              actorModelName={wb.config?.actor.effectiveModel || wb.config?.actor.model}
              narratorModelName={
                wb.config?.narrator.enabled
                  ? wb.config.narrator.effectiveModel || wb.config.narrator.model
                  : "即时规则解说"
              }
              skills={wb.skills}
              runningTask={wb.runningTask}
              sendingActor={wb.sendingActor}
              sendingNarrator={wb.sendingNarrator}
              pendingNarratorQuestion={wb.pendingNarratorQuestion}
              analyzingDossier={wb.analyzingDossier}
              onChangeMode={onChangeChatMode}
              onChangeTab={onChangeChatTab}
              onDockAsPane={() => onDockFromDrawer("chat")}
              onClose={onClose}
              onSendActor={(msg, reset) =>
                wb.sendActorMessage(msg, runMode, { reset, maxSteps: actorMaxSteps })
              }
              onStopActor={wb.stopTask}
              onSendNarrator={(msg, skillId) => onSendNarrator(msg, skillId)}
              onAnalyzeSession={(skillId, forceLlm) => wb.analyzeSession(skillId, forceLlm)}
              onSelectStep={(idx) => void wb.selectStep(idx)}
              onInspectFile={onInspectFile}
              onResetSession={wb.clearSession}
              onOpenHandoffDrawer={onOpenHandoffDrawer}
            />
          </Suspense>
        </div>
      )}

      {activeDrawer === "tool" && (
        <div
          className="drawer-panel is-overlay-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="工具执行结果"
        >
          <div className="overlay-sheet-head">
            <span className="overlay-sheet-title">
              <Terminal size={14} />
              <span>工具输出</span>
              {wb.activeStep && (
                <span className="tool-count-pill input-mono">#{wb.activeStep.index + 1}</span>
              )}
            </span>
            <div className="overlay-sheet-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onDockFromDrawer("tool")}
                title="将工具输出停靠为可拖拽分屏面板"
              >
                <Columns2 size={11} />
                <span>停靠分屏</span>
              </button>
              <button
                type="button"
                className="btn-icon"
                onClick={onClose}
                aria-label="关闭工具输出"
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="drawer-body-flush">
            {wb.activeStep ? (
              <ToolResultPanel
                graph={wb.graph}
                session={wb.session}
                activeStep={wb.activeStep}
                displayedFile={wb.activeFileToDisplay}
                inspectedLine={wb.inspectedLine}
                layout="expanded"
                hideNextBar
                isStreaming={isStreaming}
                onInspectFile={(relPath, line) => {
                  onInspectFile(relPath, line);
                  onClose();
                }}
                onSelectStep={(index) => {
                  void wb.selectStep(index);
                  onClose();
                }}
                onChangeLayout={(next) => {
                  if (next === "collapsed") onClose();
                }}
              />
            ) : (
              <div className="dock-empty-pane">
                选择任意探索步骤后可在此查看工具调用原始输出与检索命中列表。
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
