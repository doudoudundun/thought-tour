import { realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import WebSocket from "ws";
import type {
  ClientWsCommand,
  ServerWsEvent,
  TourSession,
  TourStep
} from "@thought-tour/shared";
import { LocalServer, localEndpoint } from "./local-server";
import { WorkbenchPanel, type AskSelection } from "./workbench";

let deactivateExtension: (() => void) | undefined;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

class GuideWebviewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private onCommand: (cmd: { type: string }) => void;
  private lastHtml = "";

  constructor(onCommand: (cmd: { type: string }) => void) {
    this.onCommand = onCommand;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg && typeof msg.type === "string") {
        this.onCommand(msg);
      }
    });
    if (this.lastHtml) {
      webviewView.webview.html = this.lastHtml;
    }
  }

  render(connected: boolean, session: TourSession | null): void {
    const steps = session?.steps ?? [];
    const idx = session ? Math.max(0, Math.min(session.activeStepIndex, steps.length - 1)) : 0;
    const step: TourStep | null = steps[idx] ?? null;
    const goal = session?.dossier?.goal;
    const summary = escapeHtml(goal || session?.task || session?.title || "");

    const whyHtml = step
      ? `
      <div class="card why">
        <div class="kicker">为什么要这么做 · ${escapeHtml(step.toolSummary)}</div>
        <div class="title">${escapeHtml(step.narrator.title)}</div>
        <div class="body">${escapeHtml(step.narrator.why)}</div>
      </div>
      ${
        step.narrator.focusHint
          ? `<div class="card hint"><strong>重点关注：</strong>${escapeHtml(
              step.narrator.focusHint
            )}</div>`
          : ""
      }
      <div class="card">
        <div class="kicker">这一步发现了什么</div>
        <div class="body">${escapeHtml(step.narrator.whatFound)}</div>
        ${
          step.primaryFile
            ? `<div class="file-row"><button class="link-btn" onclick="post('openFile')">📄 ${escapeHtml(
                step.primaryFile
              )}${
                step.focusRange
                  ? `:${step.focusRange.startLine}-${step.focusRange.endLine}`
                  : ""
              }</button></div>`
            : ""
        }
      </div>
      ${
        step.rawReasoning
          ? `<details class="card">
              <summary>展开原始开放思维链（Raw CoT · ${step.rawReasoning.length} 字符）</summary>
              <pre>${escapeHtml(step.rawReasoning)}</pre>
            </details>`
          : ""
      }
    `
      : `<div class="empty">连接工作台并在 Web 端运行任务或导入 DSH 会话后，这里会同步每一步思维解说与代码高亮。</div>`;

    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  body {
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    padding: 10px;
    font-size: 12px;
    line-height: 1.5;
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 8px; flex-wrap: wrap; }
  .pill {
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    border: 1px solid var(--vscode-panel-border);
  }
  .ok { color: #34d399; border-color: rgba(52,211,153,0.4); }
  .warn { color: #fbbf24; border-color: rgba(251,191,36,0.4); }
  button {
    border: 1px solid var(--vscode-button-border, transparent);
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    padding: 5px 10px;
    border-radius: 5px;
    cursor: pointer;
    font-size: 11.5px;
  }
  button.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    font-weight: 600;
  }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .workbench-btn { width: 100%; margin-bottom: 10px; padding: 8px 10px; }
  .link-btn {
    margin-top: 6px;
    width: 100%;
    text-align: left;
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
  }
  .card {
    border: 1px solid var(--vscode-panel-border);
    border-radius: 8px;
    padding: 9px 10px;
    margin-bottom: 8px;
    background: var(--vscode-editor-background);
  }
  .card.why {
    border-color: rgba(56, 189, 248, 0.45);
    background: rgba(56, 189, 248, 0.08);
  }
  .card.hint {
    border-color: rgba(251, 191, 36, 0.4);
    background: rgba(251, 191, 36, 0.08);
  }
  .kicker { font-size: 11px; opacity: 0.78; margin-bottom: 4px; }
  .title { font-size: 13px; font-weight: 700; margin-bottom: 5px; }
  .body { white-space: pre-wrap; }
  .goal { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
  pre {
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--vscode-editor-font-family);
    font-size: 11px;
    opacity: 0.85;
    max-height: 240px;
    overflow: auto;
  }
  .empty { opacity: 0.7; padding: 14px 4px; }
</style>
</head>
<body>
  <button class="primary workbench-btn" onclick="post('openWorkbench')">打开右侧分屏工作台</button>
  <div class="row">
    <span class="pill ${connected ? "ok" : "warn"}">${connected ? "● 已连接 ThoughtTour" : "○ 未连接"}</span>
    <button onclick="post('connect')">重连</button>
  </div>
  ${
    summary
      ? `<div class="card"><div class="kicker">${goal ? "任务目标" : "当前任务"}</div><div class="body goal" title="${summary}">${summary}</div></div>`
      : ""
  }
  <div class="row">
    <button ${!step || idx <= 0 ? "disabled" : ""} onclick="post('prev')">← 上一步</button>
    <span>${steps.length > 0 ? `${idx + 1} / ${steps.length}` : "0 / 0"}</span>
    <button class="primary" ${!step || idx >= steps.length - 1 ? "disabled" : ""} onclick="post('next')">下一步 →</button>
  </div>
  ${whyHtml}
<script>
  const vscode = acquireVsCodeApi();
  function post(type) { vscode.postMessage({ type }); }
</script>
</body>
</html>`;

    this.lastHtml = html;
    if (this.view) {
      this.view.webview.html = html;
    }
  }
}

function safeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\\:]/.test(value)) return false;
  const sensitive = /^(?:\.(?:git|dsh|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;
  return value.split("/").every((part) => part && part !== "." && part !== ".." && !sensitive.test(part));
}

function repositoryRelative(root: string, file: string): string | undefined {
  const relativePath = path.relative(root, file).split(path.sep).join("/");
  return safeRelativePath(relativePath) ? relativePath : undefined;
}

function optionalLine(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

export function activate(context: vscode.ExtensionContext): void {
  let ws: WebSocket | null = null;
  let connected = false;
  let manualDisconnect = false;
  let disposed = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;
  let session: TourSession | null = null;
  let graphRoot: string | undefined;
  let workbenchOperation: Promise<void> = Promise.resolve();
  let decoratedEditor: vscode.TextEditor | undefined;
  let revealVersion = 0;

  const localServer = new LocalServer();
  const workbench = new WorkbenchPanel(({ relPath, line, endLine }) => {
    void revealFile(relPath, line, endLine);
  });

  const focusBoxDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: "rgba(56, 189, 248, 0.14)",
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    borderColor: "#38bdf8"
  });

  const inlineHintDecoration = vscode.window.createTextEditorDecorationType({});

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "thoughtTour.nextStep";
  statusBar.show();

  const sendCommand = (cmd: ClientWsCommand) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(cmd));
    }
  };

  const getActiveStep = (): TourStep | null => {
    if (!session || session.steps.length === 0) return null;
    const idx = Math.max(0, Math.min(session.activeStepIndex, session.steps.length - 1));
    return session.steps[idx] ?? null;
  };

  const currentRoot = () => graphRoot ?? session?.repoRoot ?? workbench.workspaceRoot;

  async function revealFile(relPath: unknown, start?: number, end?: number, step?: TourStep): Promise<void> {
    const root = step ? session?.repoRoot : currentRoot();
    if (!root || !path.isAbsolute(root) || !safeRelativePath(relPath) || !optionalLine(start) || !optionalLine(end)) return;
    if (start !== undefined && end !== undefined && end < start) return;
    const version = ++revealVersion;
    try {
      const absPath = path.resolve(root, relPath);
      const [canonicalRoot, canonicalFile] = await Promise.all([realpath(root), realpath(absPath)]);
      if (!repositoryRelative(canonicalRoot, canonicalFile) || version !== revealVersion || disposed) return;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      if (version !== revealVersion || disposed) return;
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn: workbench.isOpen ? vscode.ViewColumn.One : undefined,
        preserveFocus: true,
        preview: true
      });
      if (version !== revealVersion || disposed) return;
      const first = start ?? end ?? 1;
      const startLine = Math.min(doc.lineCount, first) - 1;
      const endLine = Math.min(doc.lineCount, end ?? first) - 1;
      const focusRange = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length);
      if (decoratedEditor && decoratedEditor !== editor) {
        decoratedEditor.setDecorations(focusBoxDecoration, []);
        decoratedEditor.setDecorations(inlineHintDecoration, []);
      }
      decoratedEditor = editor;
      editor.revealRange(focusRange, step ? vscode.TextEditorRevealType.InCenterIfOutsideViewport : vscode.TextEditorRevealType.InCenter);
      editor.setDecorations(focusBoxDecoration, [focusRange]);

      if (!step) {
        editor.setDecorations(inlineHintDecoration, []);
        return;
      }

      const shortWhy =
        step.narrator.why.length > 72
          ? `${step.narrator.why.slice(0, 71)}…`
          : step.narrator.why;
      const anchorLineLen = doc.lineAt(startLine).text.length;
      const hintPos = new vscode.Range(startLine, anchorLineLen, startLine, anchorLineLen);
      editor.setDecorations(inlineHintDecoration, [
        {
          range: hintPos,
          renderOptions: {
            after: {
              contentText: `   💡 [步骤 ${step.index + 1}] ${step.narrator.title} — ${shortWhy}`,
              color: "#38bdf8",
              fontStyle: "italic"
            }
          }
        }
      ]);
    } catch {
      // The editor file may have been moved or closed.
    }
  }

  function revealStepInEditor(step: TourStep | null): void {
    if (step?.primaryFile) void revealFile(step.primaryFile, step.focusRange?.startLine, step.focusRange?.endLine, step);
  }

  function workspaceRootFor(editor: vscode.TextEditor | undefined, ask: boolean): string | undefined {
    const activeFolder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (activeFolder?.uri.scheme === "file") return activeFolder.uri.fsPath;
    const root = currentRoot();
    if (ask && root && editor?.document.uri.scheme === "file" && repositoryRelative(root, editor.document.uri.fsPath)) return root;
    return workbench.workspaceRoot ?? vscode.workspace.workspaceFolders?.find(({ uri }) => uri.scheme === "file")?.uri.fsPath;
  }

  function showWorkbench(editor = vscode.window.activeTextEditor, ask = false): Promise<void> {
    const activeRoot = workspaceRootFor(editor, ask);
    const selection = ask && editor?.document.uri.scheme === "file" && !editor.selection.isEmpty ? {
      file: editor.document.uri.fsPath,
      startLine: editor.selection.start.line + 1,
      endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
      selectedText: editor.document.getText(editor.selection).slice(0, 2000)
    } : undefined;
    if (ask && !selection) {
      void vscode.window.showWarningMessage("请先在本地代码文件中选择要提问的代码。");
      return Promise.resolve();
    }

    workbenchOperation = workbenchOperation.then(async () => {
      if (disposed) return;
      const endpoint = localEndpoint();
      const root = await localServer.attach(endpoint, activeRoot);
      if (disposed) return;

      let payload: AskSelection | undefined;
      if (selection) {
        const [canonicalRoot, canonicalFile] = await Promise.all([
          root && realpath(root).catch(() => undefined), realpath(selection.file).catch(() => undefined)
        ]);
        const relPath = canonicalRoot && canonicalFile && repositoryRelative(canonicalRoot, canonicalFile);
        if (!relPath) throw new Error("选中的代码需要位于 ThoughtTour 当前工作区内的文件中。");
        payload = {
          type: "thought-tour:ask-selection",
          relPath,
          startLine: selection.startLine,
          endLine: selection.endLine,
          selectedText: selection.selectedText
        };
      }

      if (disposed) return;
      connect();
      graphRoot = root;
      workbench.show(endpoint, root, payload);
    }).catch((error: unknown) => {
      if (!disposed) void vscode.window.showErrorMessage(error instanceof Error ? error.message : "无法打开 ThoughtTour 工作台。");
    });
    return workbenchOperation;
  }

  const updateUi = (shouldRevealEditor: boolean) => {
    const step = getActiveStep();
    if (!connected) {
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
    provider.render(connected, session);
    if (shouldRevealEditor && step) {
      revealStepInEditor(step);
    }
  };

  const provider = new GuideWebviewProvider((msg) => {
    if (msg.type === "prev") sendCommand({ type: "nav.prev" });
    else if (msg.type === "next") sendCommand({ type: "nav.next" });
    else if (msg.type === "connect") connect(true);
    else if (msg.type === "openFile") revealStepInEditor(getActiveStep());
    else if (msg.type === "openWorkbench") void showWorkbench();
  });

  const handleServerEvent = (evt: ServerWsEvent) => {
    switch (evt.type) {
      case "session.state":
        graphRoot = evt.graph?.repoRoot;
        session = evt.session;
        updateUi(true);
        break;
      case "graph.ready":
        graphRoot = evt.graph.repoRoot;
        break;
      case "step.added":
        if (session) {
          const exists = session.steps.some((s) => s.id === evt.step.id);
          session = {
            ...session,
            steps: exists
              ? session.steps.map((s) => (s.id === evt.step.id ? evt.step : s))
              : [...session.steps, evt.step],
            activeStepIndex: evt.activeStepIndex
          };
          updateUi(session.activeStepIndex === evt.step.index);
        }
        break;
      case "step.narrated":
        if (session) {
          session = {
            ...session,
            steps: session.steps.map((s, idx) =>
              idx === evt.stepIndex ? { ...s, narrator: evt.narrator } : s
            )
          };
          updateUi(session.activeStepIndex === evt.stepIndex);
        }
        break;
      case "step.active":
        if (session) {
          session = {
            ...session,
            activeStepIndex: evt.activeStepIndex,
            liveFollow: evt.liveFollow
          };
          updateUi(true);
        }
        break;
      case "session.status":
        if (session) {
          session = { ...session, status: evt.status, error: evt.error };
          updateUi(false);
        }
        break;
      case "session.dossier":
        if (session) {
          session = { ...session, dossier: evt.dossier };
          updateUi(false);
        }
        break;
      case "chat.message":
        if (session) {
          const field = evt.channel === "actor" ? "actorMessages" : "narratorMessages";
          const messages = session[field] ?? [];
          const index = messages.findIndex(({ id }) => id === evt.message.id);
          session = {
            ...session,
            [field]: index < 0 ? [...messages, evt.message] : messages.map((message, i) => i === index ? evt.message : message)
          };
        }
        break;
      case "editor.focus":
        void revealFile(evt.relPath, evt.startLine, evt.endLine);
        break;
    }
  };

  function closeConnection(): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const previous = ws;
    ws = null;
    connected = false;
    previous?.close();
  }

  function connect(force = false): void {
    if (disposed) return;
    manualDisconnect = false;
    try {
      const { wsUrl } = localEndpoint();
      if (!force && ws?.url === wsUrl && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
      closeConnection();
      updateUi(false);
      const socket = new WebSocket(wsUrl, { handshakeTimeout: 2000 });
      ws = socket;

      socket.on("open", () => {
        if (ws !== socket) return;
        connected = true;
        reconnectAttempt = 0;
        sendCommand({ type: "client.hello", role: "vscode" });
        updateUi(false);
      });

      socket.on("message", (raw) => {
        if (ws !== socket) return;
        try {
          const parsed = JSON.parse(raw.toString()) as ServerWsEvent;
          handleServerEvent(parsed);
        } catch {
          // ignore malformed messages
        }
      });

      socket.on("close", () => {
        if (ws !== socket) return;
        connected = false;
        ws = null;
        updateUi(false);
        if (!manualDisconnect && !disposed) {
          const delay = Math.min(8000, 1000 * Math.pow(1.5, reconnectAttempt++));
          reconnectTimer = setTimeout(() => connect(), delay);
        }
      });

      socket.on("error", () => {
        // close event handles reconnect
      });
    } catch (error) {
      closeConnection();
      updateUi(false);
      if (force && error instanceof Error) void vscode.window.showErrorMessage(error.message);
    }
  }

  const shutdown = () => {
    if (disposed) return;
    disposed = true;
    closeConnection();
    localServer.dispose();
    workbench.dispose();
  };
  deactivateExtension = shutdown;

  context.subscriptions.push(
    focusBoxDecoration,
    inlineHintDecoration,
    statusBar,
    vscode.window.registerWebviewViewProvider("thoughtTour.guideView", provider),
    vscode.commands.registerCommand("thoughtTour.connect", () => connect(true)),
    vscode.commands.registerCommand("thoughtTour.disconnect", () => {
      manualDisconnect = true;
      closeConnection();
      updateUi(false);
    }),
    vscode.commands.registerCommand("thoughtTour.openWorkbench", () => showWorkbench()),
    vscode.commands.registerCommand("thoughtTour.askSelection", () => showWorkbench(vscode.window.activeTextEditor, true)),
    vscode.commands.registerCommand("thoughtTour.nextStep", () =>
      sendCommand({ type: "nav.next" })
    ),
    vscode.commands.registerCommand("thoughtTour.prevStep", () =>
      sendCommand({ type: "nav.prev" })
    ),
    vscode.commands.registerCommand("thoughtTour.toggleLiveFollow", () =>
      sendCommand({ type: "nav.liveFollow", liveFollow: !(session?.liveFollow ?? true) })
    ),
    { dispose: shutdown }
  );

  updateUi(false);
  connect();
}

export function deactivate(): void {
  deactivateExtension?.();
  deactivateExtension = undefined;
}
