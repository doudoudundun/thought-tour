import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useWorkbench } from "./hooks/useWorkbench.js";
import { TopBar } from "./components/TopBar.js";
import { CodeGraphView } from "./components/CodeGraphView.js";
import { GuideDock } from "./components/GuideDock.js";
import { CodeDrawer } from "./components/CodeDrawer.js";
import { DshDrawer } from "./components/DshDrawer.js";
import { ConfigDrawer } from "./components/ConfigDrawer.js";

export function App() {
  const wb = useWorkbench();
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [runMode, setRunMode] = useState<"auto" | "open-cot-api" | "local-guided">("auto");
  const [codeDrawerOpen, setCodeDrawerOpen] = useState(false);
  const [showBlast, setShowBlast] = useState(false);
  const [dshOpen, setDshOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);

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
      } else if (codeDrawerOpen) {
        setCodeDrawerOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [codeDrawerOpen, configOpen, dshOpen]);

  const handleSelectFileFromGraph = (relPath: string) => {
    wb.inspectFile(relPath);
    setCodeDrawerOpen(true);
  };

  const handleInspectFile = (relPath: string, line?: number) => {
    wb.inspectFile(relPath, line);
    setCodeDrawerOpen(true);
  };

  return (
    <div className={`app-stage ${codeDrawerOpen ? "code-open" : ""}`}>
      <CodeGraphView
        graph={wb.graph}
        session={wb.session}
        activeStep={wb.activeStep}
        inspectedFilePath={wb.inspectedFilePath}
        showBlast={showBlast}
        codeDrawerOpen={codeDrawerOpen}
        scanning={wb.scanning}
        onSelectFile={handleSelectFileFromGraph}
        onScanRepo={wb.scanRepo}
      />

      <TopBar
        graph={wb.graph}
        session={wb.session}
        clients={wb.clients}
        scanning={wb.scanning}
        runningTask={wb.runningTask}
        runMode={runMode}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        onScanRepo={wb.scanRepo}
        onRunTask={wb.runTask}
        onStopTask={wb.stopTask}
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

      <GuideDock
        session={wb.session}
        activeStep={wb.activeStep}
        codeDrawerOpen={codeDrawerOpen}
        showBlast={showBlast}
        onPrev={wb.prevStep}
        onNext={wb.nextStep}
        onSelect={(idx) => void wb.selectStep(idx)}
        onToggleLiveFollow={wb.toggleLiveFollow}
        onToggleCodeDrawer={() => setCodeDrawerOpen((v) => !v)}
        onSetShowBlast={setShowBlast}
        onRenarrate={wb.renarrateStep}
        onInspectFile={handleInspectFile}
      />

      <CodeDrawer
        open={codeDrawerOpen}
        session={wb.session}
        activeStep={wb.activeStep}
        fileContent={wb.fileContent}
        loadingFile={wb.loadingFile}
        inspectedFilePath={wb.inspectedFilePath}
        inspectedLine={wb.inspectedLine}
        onClose={() => setCodeDrawerOpen(false)}
        onResetToStepFile={() => {
          if (wb.activeStep?.primaryFile) {
            wb.inspectFile(wb.activeStep.primaryFile);
          }
        }}
        onSelectStep={(idx) => void wb.selectStep(idx)}
      />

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
