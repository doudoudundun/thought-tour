import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useWorkbench } from "./hooks/useWorkbench.js";
import { TopBar } from "./components/TopBar.js";
import { StepBar } from "./components/StepBar.js";
import { CodeGraphView } from "./components/CodeGraphView.js";
import { CodeFocusView } from "./components/CodeFocusView.js";
import { NarratorPanel } from "./components/NarratorPanel.js";
import { DshDrawer } from "./components/DshDrawer.js";
import { ConfigDrawer } from "./components/ConfigDrawer.js";

export function App() {
  const wb = useWorkbench();
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [dshOpen, setDshOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  return (
    <div className="app-shell">
      <TopBar
        graph={wb.graph}
        session={wb.session}
        config={wb.config}
        clients={wb.clients}
        wsConnected={wb.wsConnected}
        scanning={wb.scanning}
        runningTask={wb.runningTask}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        onScanRepo={wb.scanRepo}
        onRunTask={wb.runTask}
        onStopTask={wb.stopTask}
        onOpenDshDrawer={() => setDshOpen(true)}
        onOpenConfigDrawer={() => setConfigOpen(true)}
      />

      {wb.error && (
        <div className="error-banner" role="alert">
          <span>{wb.error}</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => wb.setError(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      <StepBar
        session={wb.session}
        onPrev={wb.prevStep}
        onNext={wb.nextStep}
        onSelect={(idx) => void wb.selectStep(idx)}
        onToggleLiveFollow={wb.toggleLiveFollow}
      />

      <main className="workbench-grid">
        <CodeGraphView
          graph={wb.graph}
          session={wb.session}
          activeStep={wb.activeStep}
          inspectedFilePath={wb.inspectedFilePath}
          onSelectFile={(relPath) => wb.inspectFile(relPath)}
          onSelectStep={(idx) => void wb.selectStep(idx)}
        />

        <CodeFocusView
          activeStep={wb.activeStep}
          fileContent={wb.fileContent}
          loadingFile={wb.loadingFile}
          inspectedFilePath={wb.inspectedFilePath}
          inspectedLine={wb.inspectedLine}
          onResetToStepFile={() => {
            if (wb.activeStep?.primaryFile) {
              wb.inspectFile(wb.activeStep.primaryFile);
            }
          }}
        />

        <NarratorPanel
          session={wb.session}
          activeStep={wb.activeStep}
          onRenarrate={wb.renarrateStep}
          onInspectFile={wb.inspectFile}
        />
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
        onClose={() => setConfigOpen(false)}
        onSave={wb.updateConfig}
      />
    </div>
  );
}
