import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ChatAttachment, ChatAttachmentSource, ReviewAnnotationKind, TourStep } from "@thought-tour/shared";
import {
  BINARY_EXT_RE,
  IMAGE_EXT_MIME,
  MAX_EXTENSION_IMAGE_BYTES,
  MAX_EXTENSION_TEXT_CHARS,
  readBoundedTextFile,
  resolveSafeAttachmentPath
} from "./attachment-utils";
import { TourCodeLensProvider } from "./code-lens";
import { EditorSyncController, repositoryRelative } from "./editor-sync";
import { LocalServer, localEndpoint, wsUrlWithWindow } from "./local-server";
import { cleanStepTitle, GuideWebviewProvider } from "./sidebar-webview";
import { DIFF_URI_SCHEME, StepDiffController } from "./step-diff";
import {
  WorkbenchPanel,
  type AskSelection,
  type AttachFilesMessage,
  type CaptureLeftRequest,
  type HoverTarget,
  type OpenDiffRequest,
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

export function activate(context: vscode.ExtensionContext): void {
  let activeWindowId = "default";
  const currentWsUrl = () => wsUrlWithWindow(localEndpoint(), activeWindowId);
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
      void editorSync.refreshVisibleEditors();
    }
  });
  const visibleEditorsTracker = vscode.window.onDidChangeVisibleTextEditors(() => {
    void editorSync.refreshVisibleEditors();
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
    getSession: () => clientState.session,
    getSessionRoot: () => clientState.session?.repoRoot,
    getCurrentRoot: currentRoot
  });

  const codeLensProvider = new TourCodeLensProvider({
    getSession: () => clientState.session,
    getRoot: currentRoot
  });

  const stepDiffController = new StepDiffController({
    isDisposed: () => disposed,
    isWorkbenchOpen: () => workbench.isOpen,
    getSession: () => clientState.session,
    getSessionRoot: () => clientState.session?.repoRoot,
    getCurrentRoot: currentRoot,
    resolveWorkspacePath: (root, relPath) => editorSync.resolveWorkspacePath(root, relPath)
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
    },
    (request: OpenDiffRequest) => {
      void stepDiffController.openStepDiff(request.stepIndex, request.relPath);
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
    onWindowClosed: (fallbackWindowId) => {
      activeWindowId = fallbackWindowId || "default";
      clientState = { session: null };
      updateUi(false);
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
    codeLensProvider.refresh();
    if (shouldRevealEditor && step) {
      editorSync.revealStep(step);
    }
    void editorSync.refreshVisibleEditors();
  };

  async function selectStepCommand(stepIndex?: number): Promise<void> {
    const session = clientState.session;
    if (!session || session.steps.length === 0) {
      void vscode.window.showInformationMessage("ThoughtTour 当前没有可跳转的会话步骤。");
      return;
    }
    if (typeof stepIndex === "number" && Number.isSafeInteger(stepIndex)) {
      const clamped = Math.max(0, Math.min(session.steps.length - 1, stepIndex));
      wsClient.send({ type: "nav.select", stepIndex: clamped });
      return;
    }
    const picked = await vscode.window.showQuickPick(
      session.steps.map((item) => ({
        label: `#${item.index + 1} ${cleanStepTitle(item)}`,
        description: item.primaryFile
          ? `${item.primaryFile}${item.focusRange ? `:L${item.focusRange.startLine}` : ""}`
          : item.toolSummary,
        detail: item.narrator.why,
        stepIndex: item.index
      })),
      { placeHolder: `选择要跳转的步骤（当前 #${session.activeStepIndex + 1}/${session.steps.length}）` }
    );
    if (picked) {
      wsClient.send({ type: "nav.select", stepIndex: picked.stepIndex });
    }
  }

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
    } else if (msg.type === "connect") wsClient.connect(currentWsUrl(), true);
    else if (msg.type === "openFile") editorSync.revealStep(getActiveStep());
    else if (msg.type === "openDiff") {
      void stepDiffController.openStepDiff(msg.index, msg.file);
    } else if (msg.type === "inspectFile" && msg.file) {
      void editorSync.revealFile(msg.file, msg.line, msg.endLine);
    } else if (msg.type === "openTerm") {
      const step = getActiveStep();
      if (step?.primaryFile) {
        const line = msg.line ?? step.focusRange?.startLine;
        const endLine = msg.endLine ?? msg.line ?? step.focusRange?.endLine;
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
    const [canonicalRoot, canonicalFile] = await Promise.all([
      root ? realpath(root).catch(() => undefined) : Promise.resolve(undefined),
      resolveSafeAttachmentPath(fsPath)
    ]);
    const relPath = canonicalRoot ? repositoryRelative(canonicalRoot, canonicalFile) : undefined;
    const ext = path.extname(canonicalFile).toLowerCase() || path.extname(fsPath).toLowerCase();
    const imageMime = IMAGE_EXT_MIME[ext];

    if (imageMime) {
      const info = await stat(canonicalFile);
      if (info.size > MAX_EXTENSION_IMAGE_BYTES) {
        throw new Error(`图片过大（超过 4MB 限制）：${name}`);
      }
      const bytes = await readFile(canonicalFile);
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

    let textContent = "";
    let size = 0;
    let truncated = false;
    let startLine: number | undefined;
    let endLine: number | undefined;
    if (editor && editor.document.uri.toString() === uri.toString()) {
      const rawText = editor.selection.isEmpty
        ? editor.document.getText()
        : editor.document.getText(editor.selection);
      if (!editor.selection.isEmpty) {
        startLine = editor.selection.start.line + 1;
        endLine = editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1);
      }
      if (rawText.includes("\0")) {
        throw new Error(`已跳过二进制文件：${name}`);
      }
      size = Buffer.byteLength(rawText, "utf8");
      truncated = rawText.length > MAX_EXTENSION_TEXT_CHARS;
      textContent = rawText.slice(0, MAX_EXTENSION_TEXT_CHARS);
    } else {
      const bounded = await readBoundedTextFile(canonicalFile, name);
      textContent = bounded.textContent;
      size = bounded.size;
      truncated = bounded.truncated;
    }

    return {
      id: `att-${randomUUID().slice(0, 8)}`,
      kind: "file",
      name,
      mimeType: "text/plain",
      size,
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

  async function addReviewAnnotationCommand(editor = vscode.window.activeTextEditor): Promise<void> {
    if (!editor || editor.document.uri.scheme !== "file" || editor.selection.isEmpty) {
      void vscode.window.showWarningMessage("请先在本地代码文件中选中需要批注的代码行。");
      return;
    }
    const kindPick = await vscode.window.showQuickPick<
      vscode.QuickPickItem & { value: ReviewAnnotationKind }
    >(
      [
        { label: "$(warning) 风险 (Risk)", description: "边界条件、并发、性能或安全隐患", value: "risk" },
        { label: "$(bug) 缺陷 (Bug)", description: "明确的逻辑错误或崩溃问题", value: "bug" },
        { label: "$(lightbulb) 建议 (Suggestion)", description: "架构解耦、命名或可读性改进", value: "suggestion" },
        { label: "$(question) 疑问 (Question)", description: "需要作者或 Agent 澄清的设计意图", value: "question" }
      ],
      { placeHolder: "选择 Review 批注类型" }
    );
    if (!kindPick) return;

    const comment = await vscode.window.showInputBox({
      prompt: "输入 Review 批注内容（将同步到 ThoughtTour Review 清单，可一键生成 Fix Prompt）",
      placeHolder: "例如：这里缺少空值校验，建议在入口提前返回 400",
      validateInput: (val) => (val.trim() ? undefined : "批注内容不能为空")
    });
    if (!comment?.trim()) return;

    try {
      const endpoint = localEndpoint();
      const activeRoot = workspaceRootFor(editor, true);
      const attached = await localServer.attach(endpoint, activeRoot);
      const root = attached.root;
      activeWindowId = attached.windowId;

      const [canonicalRoot, canonicalFile] = await Promise.all([
        root && realpath(root).catch(() => undefined),
        realpath(editor.document.uri.fsPath).catch(() => undefined)
      ]);
      const relPath = canonicalRoot && canonicalFile && repositoryRelative(canonicalRoot, canonicalFile);
      if (!relPath) {
        void vscode.window.showErrorMessage("选中的代码需要位于 ThoughtTour 当前工作区内的非敏感文件中。");
        return;
      }

      const startLine = editor.selection.start.line + 1;
      const endLine = Math.max(
        startLine,
        editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1)
      );
      const codeSnippet = editor.document.getText(editor.selection).slice(0, 1200);
      const query = activeWindowId && activeWindowId !== "default"
        ? `?win=${encodeURIComponent(activeWindowId)}`
        : "";
      const res = await fetch(`${endpoint.httpBase}/api/session/reviews${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file: relPath,
          startLine,
          endLine,
          kind: kindPick.value,
          comment: comment.trim(),
          codeSnippet,
          stepIndex: getActiveStep()?.index
        }),
        redirect: "error",
        signal: AbortSignal.timeout(8_000)
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `保存批注失败（HTTP ${res.status}），请先在工作台打开或导入会话。`);
      }
      wsClient.connect(wsUrlWithWindow(endpoint, activeWindowId));
      void vscode.window.showInformationMessage(
        `已添加 ThoughtTour Review 批注：${relPath}:L${startLine}${endLine > startLine ? `–${endLine}` : ""}`
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : "添加 Review 批注失败。";
      output.appendLine(`[ThoughtTour] ${msg}`);
      void vscode.window.showErrorMessage(msg);
    }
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
        const attached = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "ThoughtTour", cancellable: false },
          async (progress) => {
            progress.report({ message: "正在连接本地服务并同步工作区…" });
            return localServer.attach(endpoint, activeRoot);
          }
        );
        const root = attached.root;
        activeWindowId = attached.windowId;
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
        wsClient.connect(wsUrlWithWindow(endpoint, activeWindowId));
        clientState = { ...clientState, graphRoot: root };
        workbench.show(endpoint, root, outbound, activeWindowId);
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
        activeWindowId = result.windowId;
        clientState = { ...clientState, graphRoot: result.root };
        wsClient.connect(wsUrlWithWindow(endpoint, activeWindowId), true);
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
    codeLensProvider.dispose();
    stepDiffController.dispose();
  };
  deactivateExtension = shutdown;

  context.subscriptions.push(
    output,
    editorSync,
    codeLensProvider,
    stepDiffController,
    statusBar,
    activeEditorTracker,
    visibleEditorsTracker,
    tabTracker,
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, codeLensProvider),
    vscode.workspace.registerTextDocumentContentProvider(DIFF_URI_SCHEME, stepDiffController),
    vscode.window.registerWebviewViewProvider("thoughtTour.guideView", provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand("thoughtTour.connect", () => wsClient.connect(currentWsUrl(), true)),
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
    vscode.commands.registerCommand("thoughtTour.addReviewAnnotation", () =>
      addReviewAnnotationCommand(vscode.window.activeTextEditor)
    ),
    vscode.commands.registerCommand("thoughtTour.nextStep", () => wsClient.send({ type: "nav.next" })),
    vscode.commands.registerCommand("thoughtTour.prevStep", () => wsClient.send({ type: "nav.prev" })),
    vscode.commands.registerCommand("thoughtTour.selectStep", (stepIndex?: number) =>
      selectStepCommand(stepIndex)
    ),
    vscode.commands.registerCommand("thoughtTour.openStepDiff", (stepIndex?: number, relPath?: string) =>
      stepDiffController.openStepDiff(stepIndex, relPath)
    ),
    vscode.commands.registerCommand("thoughtTour.toggleLiveFollow", () =>
      wsClient.send({ type: "nav.liveFollow", liveFollow: !(clientState.session?.liveFollow ?? true) })
    ),
    { dispose: shutdown }
  );

  updateUi(false);
  wsClient.connect(currentWsUrl());
}

export function deactivate(): void {
  deactivateExtension?.();
  deactivateExtension = undefined;
}
