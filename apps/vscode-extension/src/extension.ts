import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ChatAttachment, ChatAttachmentSource, TourStep } from "@thought-tour/shared";
import { EditorSyncController, repositoryRelative } from "./editor-sync";
import { LocalServer, localEndpoint } from "./local-server";
import { GuideWebviewProvider } from "./sidebar-webview";
import {
  WorkbenchPanel,
  type AskSelection,
  type AttachFilesMessage,
  type CaptureLeftRequest,
  type HoverTarget,
  type OpenFile,
  type PickAttachmentsRequest,
  type WorkbenchInboundMessage
} from "./workbench";
import {
  DaemonWsClient,
  reduceSessionEvent,
  type SessionClientState
} from "./ws-client";

let deactivateExtension: (() => void) | undefined;

const MAX_EXTENSION_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_EXTENSION_TEXT_BYTES = 160 * 1024;
const MAX_EXTENSION_TEXT_CHARS = 60_000;
const SECRET_SEGMENT_RE =
  /^(?:\.(?:git|dsh|claude|codex|gemini|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;
const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};
const BINARY_EXT_RE =
  /\.(?:exe|dll|so|dylib|bin|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|avi|mkv|webm|sqlite3?|db|class|jar|pyc|pyo|o|obj|a|lib|ico|icns|bmp|tiff?)$/i;

function isSensitiveFsPath(fsPath: string): boolean {
  return fsPath.split(/[/\\]/).some((part) => Boolean(part) && SECRET_SEGMENT_RE.test(part));
}

export function activate(context: vscode.ExtensionContext): void {
  let disposed = false;
  let clientState: SessionClientState = { session: null };
  let workbenchOperation: Promise<void> = Promise.resolve();
  let lastLeftEditor: vscode.TextEditor | undefined =
    vscode.window.activeTextEditor?.document.uri.scheme === "file"
      ? vscode.window.activeTextEditor
      : undefined;
  let lastLeftUri: vscode.Uri | undefined = lastLeftEditor?.document.uri;

  const updateTrackedLeftTab = () => {
    const activeInput = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    if (activeInput instanceof vscode.TabInputText || activeInput instanceof vscode.TabInputCustom) {
      if (activeInput.uri.scheme === "file") {
        lastLeftUri = activeInput.uri;
      }
    }
  };
  updateTrackedLeftTab();

  const activeEditorTracker = vscode.window.onDidChangeActiveTextEditor((editor) => {
    if (editor?.document.uri.scheme === "file") {
      lastLeftEditor = editor;
      lastLeftUri = editor.document.uri;
    }
  });
  const tabTracker = vscode.window.tabGroups.onDidChangeTabs(() => {
    updateTrackedLeftTab();
  });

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
    },
    (request: CaptureLeftRequest) => {
      void sendToNarrator(request.target);
    },
    (request: PickAttachmentsRequest) => {
      void handlePickAttachments(request);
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
    else if (msg.type === "sendToNarrator") void sendToNarrator("narrator");
    else if (msg.type === "importLogs") void showWorkbench(vscode.window.activeTextEditor, false, "import");
    else if (msg.type === "openConfig") void showWorkbench(vscode.window.activeTextEditor, false, "config");
    else if (msg.type === "toggleLiveFollow") {
      wsClient.send({ type: "nav.liveFollow", liveFollow: !(session?.liveFollow ?? true) });
    }
  });

  function resolveActiveLeftTarget(): { uri: vscode.Uri; editor?: vscode.TextEditor } | null {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor?.document.uri.scheme === "file") {
      return { uri: activeEditor.document.uri, editor: activeEditor };
    }

    const activeInput = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    if (activeInput instanceof vscode.TabInputText || activeInput instanceof vscode.TabInputCustom) {
      if (activeInput.uri.scheme === "file") {
        const matched = vscode.window.visibleTextEditors.find(
          (ed) => ed.document.uri.toString() === activeInput.uri.toString()
        );
        return { uri: activeInput.uri, editor: matched };
      }
    }

    if (lastLeftEditor && !lastLeftEditor.document.isClosed && lastLeftEditor.document.uri.scheme === "file") {
      return { uri: lastLeftEditor.document.uri, editor: lastLeftEditor };
    }

    if (lastLeftUri?.scheme === "file") {
      const matched = vscode.window.visibleTextEditors.find(
        (ed) => ed.document.uri.toString() === lastLeftUri!.toString()
      );
      return { uri: lastLeftUri, editor: matched };
    }

    const visible = vscode.window.visibleTextEditors.find((ed) => ed.document.uri.scheme === "file");
    return visible ? { uri: visible.document.uri, editor: visible } : null;
  }

  async function readResourceAsAttachment(
    uri: vscode.Uri,
    root: string | undefined,
    source: ChatAttachmentSource,
    editor?: vscode.TextEditor
  ): Promise<ChatAttachment> {
    if (uri.scheme !== "file") {
      throw new Error("仅支持将本地文件或图片放入对话附件。");
    }
    const fsPath = uri.fsPath;
    const name = path.basename(fsPath);
    if (isSensitiveFsPath(fsPath)) {
      throw new Error(`出于安全策略，禁止附加敏感文件：${name}`);
    }

    const [canonicalRoot, canonicalFile] = await Promise.all([
      root ? realpath(root).catch(() => undefined) : Promise.resolve(undefined),
      realpath(fsPath).catch(() => undefined)
    ]);
    const relPath = canonicalRoot && canonicalFile ? repositoryRelative(canonicalRoot, canonicalFile) : undefined;
    const ext = path.extname(fsPath).toLowerCase();
    const imageMime = IMAGE_EXT_MIME[ext];

    if (imageMime) {
      const info = await stat(fsPath);
      if (info.size > MAX_EXTENSION_IMAGE_BYTES) {
        throw new Error(`图片过大（超过 4MB 限制）：${name}`);
      }
      const bytes = await readFile(fsPath);
      return {
        id: `att-${randomUUID().slice(0, 8)}`,
        kind: "image",
        name,
        mimeType: imageMime,
        size: info.size,
        dataUrl: `data:${imageMime};base64,${bytes.toString("base64")}`,
        ...(relPath ? { relPath } : {}),
        source
      };
    }

    if (BINARY_EXT_RE.test(ext)) {
      throw new Error(`暂不支持将二进制文件作为文本附件：${name}`);
    }

    let rawText = "";
    let startLine: number | undefined;
    let endLine: number | undefined;
    if (editor && editor.document.uri.toString() === uri.toString()) {
      if (!editor.selection.isEmpty) {
        startLine = editor.selection.start.line + 1;
        endLine = editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1);
        rawText = editor.document.getText(editor.selection);
      } else {
        rawText = editor.document.getText();
      }
    } else {
      const info = await stat(fsPath);
      const buf = await readFile(fsPath);
      rawText = buf.subarray(0, MAX_EXTENSION_TEXT_BYTES).toString("utf8");
      if (rawText.includes("\0")) {
        throw new Error(`已跳过二进制文件：${name}`);
      }
      if (info.size > MAX_EXTENSION_TEXT_BYTES) {
        rawText = rawText.slice(0, MAX_EXTENSION_TEXT_CHARS);
      }
    }

    const truncated = rawText.length > MAX_EXTENSION_TEXT_CHARS;
    const textContent = rawText.slice(0, MAX_EXTENSION_TEXT_CHARS);
    return {
      id: `att-${randomUUID().slice(0, 8)}`,
      kind: "file",
      name,
      mimeType: "text/plain",
      size: Buffer.byteLength(rawText, "utf8"),
      ...(relPath ? { relPath } : {}),
      ...(startLine !== undefined ? { startLine, endLine } : {}),
      textContent,
      ...(truncated ? { truncated: true } : {}),
      source
    };
  }

  function workspaceRootForUri(uri: vscode.Uri | undefined, fallbackEditor?: vscode.TextEditor): string | undefined {
    const uriFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
    if (uriFolder?.uri.scheme === "file") return uriFolder.uri.fsPath;
    return workspaceRootFor(fallbackEditor, false);
  }

  async function sendToNarrator(
    target: "narrator" | "actor",
    resourceUri?: vscode.Uri,
    selectedUris?: vscode.Uri[]
  ): Promise<void> {
    const uriList =
      Array.isArray(selectedUris) && selectedUris.length > 0
        ? selectedUris
        : resourceUri
          ? [resourceUri]
          : [];
    const tracked = uriList.length ? null : resolveActiveLeftTarget();
    const finalTargets: Array<{ uri: vscode.Uri; editor?: vscode.TextEditor }> = uriList.length
      ? uriList.map((uri) => ({
          uri,
          editor: vscode.window.visibleTextEditors.find((ed) => ed.document.uri.toString() === uri.toString())
        }))
      : tracked
        ? [tracked]
        : [];

    if (!finalTargets.length) {
      void vscode.window.showWarningMessage("请先在左侧打开或选中一个本地代码文件或图片。");
      return;
    }

    const rootHint = workspaceRootForUri(finalTargets[0].uri, finalTargets[0].editor);
    const warnings: string[] = [];
    const attachments: ChatAttachment[] = [];
    for (const item of finalTargets.slice(0, 8)) {
      try {
        attachments.push(await readResourceAsAttachment(item.uri, rootHint ?? currentRoot(), "vscode", item.editor));
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (!attachments.length) {
      void vscode.window.showWarningMessage(warnings[0] || "未能读取左侧选中的文件。");
      return;
    }
    if (warnings.length) {
      void vscode.window.showWarningMessage(warnings[0]);
    }

    const message: AttachFilesMessage = {
      type: "thought-tour:attach-files",
      target,
      attachments,
      openChat: true
    };
    await showWorkbench(finalTargets[0].editor, false, undefined, message, rootHint);
  }

  async function handlePickAttachments(request: PickAttachmentsRequest): Promise<void> {
    const rootHint = currentRoot() ?? workspaceRootFor(resolveActiveLeftTarget()?.editor, false);
    const defaultUri = rootHint ? vscode.Uri.file(rootHint) : undefined;
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      defaultUri,
      openLabel: request.kind === "image" ? "添加图片" : "添加到对话",
      ...(request.kind === "image"
        ? { filters: { 图片文件: ["png", "jpg", "jpeg", "webp", "gif"] } }
        : {})
    });
    if (!picked?.length || disposed) return;

    const warnings: string[] = [];
    const attachments: ChatAttachment[] = [];
    for (const uri of picked.slice(0, 8)) {
      try {
        attachments.push(await readResourceAsAttachment(uri, rootHint, "upload"));
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (warnings.length) {
      void vscode.window.showWarningMessage(warnings[0]);
    }
    if (attachments.length) {
      workbench.postMessage({
        type: "thought-tour:attach-files",
        target: request.target,
        attachments,
        openChat: false
      });
    }
  }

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
    drawer?: "import" | "config",
    outboundOverride?: WorkbenchInboundMessage,
    preferredRoot?: string
  ): Promise<void> {
    const activeRoot = preferredRoot ?? workspaceRootFor(editor, ask);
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

        let outbound: WorkbenchInboundMessage | undefined = outboundOverride;
        if (!outbound && selection) {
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
        } else if (!outbound && drawer) {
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
    activeEditorTracker,
    tabTracker,
    vscode.window.registerWebviewViewProvider("thoughtTour.guideView", provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand("thoughtTour.connect", () => wsClient.connect(localEndpoint().wsUrl, true)),
    vscode.commands.registerCommand("thoughtTour.disconnect", () => wsClient.disconnect(true)),
    vscode.commands.registerCommand("thoughtTour.openWorkbench", () => showWorkbench()),
    vscode.commands.registerCommand("thoughtTour.sendToNarrator", (uri?: vscode.Uri, uris?: vscode.Uri[]) =>
      sendToNarrator("narrator", uri, uris)
    ),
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
