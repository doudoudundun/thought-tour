import { realpath } from "node:fs/promises";
import * as vscode from "vscode";
import type { TourStep } from "@thought-tour/shared";
import { EditorSyncController, repositoryRelative } from "./editor-sync";
import { LocalServer, localEndpoint } from "./local-server";
import { GuideWebviewProvider } from "./sidebar-webview";
import {
  WorkbenchPanel,
  type AskSelection,
  type HoverTarget,
  type OpenFile,
  type WorkbenchInboundMessage
} from "./workbench";
import {
  DaemonWsClient,
  reduceSessionEvent,
  type SessionClientState
} from "./ws-client";

let deactivateExtension: (() => void) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  let disposed = false;
  let clientState: SessionClientState = { session: null };
  let workbenchOperation: Promise<void> = Promise.resolve();

  const output = vscode.window.createOutputChannel("ThoughtTour");
  const localServer = new LocalServer(output);

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "thoughtTour.nextStep";
  statusBar.show();

  const getActiveStep = (): TourStep | null => {
    const session = clientState.session;
    if (!session || session.steps.length === 0) return null;
    const idx = Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1));
    return session.steps[idx] ?? null;
  };

  let workbench!: WorkbenchPanel;
  const currentRoot = () =>
    clientState.graphRoot ?? clientState.session?.repoRoot ?? workbench.workspaceRoot;

  const editorSync = new EditorSyncController({
    isDisposed: () => disposed,
    isWorkbenchOpen: () => workbench.isOpen,
    getSessionRoot: () => clientState.session?.repoRoot,
    getCurrentRoot: currentRoot
  });

  workbench = new WorkbenchPanel(
    ({ relPath, line, endLine, term }: OpenFile) => {
      void editorSync.revealFile(relPath, line, endLine, undefined, term);
    },
    (target: HoverTarget) => {
      void editorSync.handleHoverTarget(target);
    },
    () => {
      updateUi(false);
    }
  );

  let provider!: GuideWebviewProvider;
  const wsClient = new DaemonWsClient({
    onStatusChange: () => {
      updateUi(false);
    },
    onEvent: (evt) => {
      const reduced = reduceSessionEvent(clientState, evt);
      clientState = reduced.state;
      if (reduced.focusTarget) {
        const { relPath, startLine, endLine } = reduced.focusTarget;
        void editorSync.revealFile(relPath, startLine, endLine);
        return;
      }
      updateUi(reduced.shouldRevealEditor);
    },
    onConnectError: (error) => {
      if (error instanceof Error) {
        void vscode.window.showErrorMessage(error.message);
      }
    }
  });

  const updateUi = (shouldRevealEditor: boolean) => {
    const step = getActiveStep();
    const session = clientState.session;
    if (!wsClient.isConnected) {
      statusBar.text = "$(compass) ThoughtTour: 未连接";
      statusBar.tooltip = "点击尝试连接 ThoughtTour 工作台";
      statusBar.command = "thoughtTour.connect";
    } else if (session && session.steps.length > 0 && step) {
      statusBar.text = `$(compass) ThoughtTour: 步骤 ${step.index + 1}/${session.steps.length}`;
      statusBar.tooltip = `${step.narrator.title}（点击跳转下一步）`;
      statusBar.command = "thoughtTour.nextStep";
    } else {
      statusBar.text = "$(compass) ThoughtTour: 已连接";
      statusBar.tooltip = "等待工作台生成思考步骤";
      statusBar.command = "thoughtTour.connect";
    }
    provider.render(wsClient.isConnected, session, workbench.isOpen);
    if (shouldRevealEditor && step) {
      editorSync.revealStep(step);
    }
  };

  provider = new GuideWebviewProvider((msg) => {
    const session = clientState.session;
    if (msg.type === "prev") wsClient.send({ type: "nav.prev" });
    else if (msg.type === "next") wsClient.send({ type: "nav.next" });
    else if (msg.type === "selectStep") {
      if (typeof msg.index === "number" && Number.isSafeInteger(msg.index)) {
        wsClient.send({ type: "nav.select", stepIndex: msg.index });
      }
    } else if (msg.type === "setTab") {
      if (msg.tab === "outline" || msg.tab === "detail") {
        provider.setTabOverride(msg.tab);
        provider.render(wsClient.isConnected, session, workbench.isOpen);
      }
    } else if (msg.type === "connect") wsClient.connect(localEndpoint().wsUrl, true);
    else if (msg.type === "openFile") editorSync.revealStep(getActiveStep());
    else if (msg.type === "inspectFile" && msg.file) void editorSync.revealFile(msg.file, msg.line);
    else if (msg.type === "openTerm") {
      const step = getActiveStep();
      if (step?.primaryFile) {
        const line = msg.line ?? step.focusRange?.startLine;
        const endLine = msg.line ?? step.focusRange?.endLine;
        void editorSync.revealFile(step.primaryFile, line, endLine, undefined, msg.term);
      }
    } else if (msg.type === "openWorkbench") void showWorkbench();
    else if (msg.type === "importLogs") void showWorkbench(vscode.window.activeTextEditor, false, "import");
    else if (msg.type === "openConfig") void showWorkbench(vscode.window.activeTextEditor, false, "config");
    else if (msg.type === "toggleLiveFollow") {
      wsClient.send({ type: "nav.liveFollow", liveFollow: !(session?.liveFollow ?? true) });
    }
  });

  function workspaceRootFor(editor: vscode.TextEditor | undefined, ask: boolean): string | undefined {
    const activeFolder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (activeFolder?.uri.scheme === "file") return activeFolder.uri.fsPath;
    const root = currentRoot();
    if (ask && root && editor?.document.uri.scheme === "file" && repositoryRelative(root, editor.document.uri.fsPath)) {
      return root;
    }
    return workbench.workspaceRoot ?? vscode.workspace.workspaceFolders?.find(({ uri }) => uri.scheme === "file")?.uri.fsPath;
  }

  function showWorkbench(
    editor = vscode.window.activeTextEditor,
    ask = false,
    drawer?: "import" | "config"
  ): Promise<void> {
    const activeRoot = workspaceRootFor(editor, ask);
    const selection =
      ask && editor?.document.uri.scheme === "file" && !editor.selection.isEmpty
        ? {
            file: editor.document.uri.fsPath,
            startLine: editor.selection.start.line + 1,
            endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
            selectedText: editor.document.getText(editor.selection).slice(0, 2000)
          }
        : undefined;
    if (ask && !selection) {
      void vscode.window.showWarningMessage("请先在本地代码文件中选择要提问的代码。");
      return Promise.resolve();
    }

    workbenchOperation = workbenchOperation
      .then(async () => {
        if (disposed) return;
        const endpoint = localEndpoint();
        const root = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "ThoughtTour", cancellable: false },
          async (progress) => {
            progress.report({ message: "正在连接本地服务并同步工作区…" });
            return localServer.attach(endpoint, activeRoot);
          }
        );
        if (disposed) return;

        let outbound: WorkbenchInboundMessage | undefined;
        if (selection) {
          const [canonicalRoot, canonicalFile] = await Promise.all([
            root && realpath(root).catch(() => undefined),
            realpath(selection.file).catch(() => undefined)
          ]);
          const relPath = canonicalRoot && canonicalFile && repositoryRelative(canonicalRoot, canonicalFile);
          if (!relPath) throw new Error("选中的代码需要位于 ThoughtTour 当前工作区内的文件中。");
          const askPayload: AskSelection = {
            type: "thought-tour:ask-selection",
            relPath,
            startLine: selection.startLine,
            endLine: selection.endLine,
            selectedText: selection.selectedText
          };
          outbound = askPayload;
        } else if (drawer) {
          outbound = { type: "thought-tour:open-drawer", drawer };
        }

        if (disposed) return;
        wsClient.connect(localEndpoint().wsUrl);
        clientState = { ...clientState, graphRoot: root };
        workbench.show(endpoint, root, outbound);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          const msg = error instanceof Error ? error.message : "无法打开 ThoughtTour 工作台。";
          output.appendLine(`[ThoughtTour] ${msg}`);
          void vscode.window.showErrorMessage(msg);
        }
      });
    return workbenchOperation;
  }

  function restartServer(): Promise<void> {
    const activeRoot = workspaceRootFor(vscode.window.activeTextEditor, false);
    workbenchOperation = workbenchOperation
      .then(async () => {
        if (disposed) return;
        const endpoint = localEndpoint();
        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "ThoughtTour", cancellable: false },
          async (progress) => {
            progress.report({ message: "正在重启本地服务…" });
            return localServer.restart(endpoint, activeRoot);
          }
        );
        if (disposed) return;
        clientState = { ...clientState, graphRoot: result.root };
        wsClient.connect(localEndpoint().wsUrl, true);
        void vscode.window.showInformationMessage(
          result.restartedProcess
            ? "ThoughtTour 本地服务已重启并重新连接。"
            : "ThoughtTour 已重新连接当前工作区。"
        );
      })
      .catch((error: unknown) => {
        if (!disposed) {
          const msg = error instanceof Error ? error.message : "无法重启 ThoughtTour 服务。";
          output.appendLine(`[ThoughtTour] ${msg}`);
          void vscode.window.showErrorMessage(msg);
        }
      });
    return workbenchOperation;
  }

  const shutdown = () => {
    if (disposed) return;
    disposed = true;
    wsClient.dispose();
    localServer.dispose();
    workbench.dispose();
    editorSync.dispose();
  };
  deactivateExtension = shutdown;

  context.subscriptions.push(
    output,
    editorSync,
    statusBar,
    vscode.window.registerWebviewViewProvider("thoughtTour.guideView", provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand("thoughtTour.connect", () => wsClient.connect(localEndpoint().wsUrl, true)),
    vscode.commands.registerCommand("thoughtTour.disconnect", () => wsClient.disconnect(true)),
    vscode.commands.registerCommand("thoughtTour.openWorkbench", () => showWorkbench()),
    vscode.commands.registerCommand("thoughtTour.importLogs", () =>
      showWorkbench(vscode.window.activeTextEditor, false, "import")
    ),
    vscode.commands.registerCommand("thoughtTour.openConfig", () =>
      showWorkbench(vscode.window.activeTextEditor, false, "config")
    ),
    vscode.commands.registerCommand("thoughtTour.restartServer", () => restartServer()),
    vscode.commands.registerCommand("thoughtTour.askSelection", () =>
      showWorkbench(vscode.window.activeTextEditor, true)
    ),
    vscode.commands.registerCommand("thoughtTour.nextStep", () => wsClient.send({ type: "nav.next" })),
    vscode.commands.registerCommand("thoughtTour.prevStep", () => wsClient.send({ type: "nav.prev" })),
    vscode.commands.registerCommand("thoughtTour.toggleLiveFollow", () =>
      wsClient.send({ type: "nav.liveFollow", liveFollow: !(clientState.session?.liveFollow ?? true) })
    ),
    { dispose: shutdown }
  );

  updateUi(false);
  wsClient.connect(localEndpoint().wsUrl);
}

export function deactivate(): void {
  deactivateExtension?.();
  deactivateExtension = undefined;
}
