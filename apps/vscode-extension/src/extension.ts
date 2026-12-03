import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import WebSocket from "ws";
import type {
  ClientWsCommand,
  ServerWsEvent,
  TourSession,
  TourStep
} from "@thought-tour/shared";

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
  <div class="row">
    <span class="pill ${connected ? "ok" : "warn"}">${connected ? "● 已连接 ThoughtTour" : "○ 未连接"}</span>
    <button onclick="post('connect')">重连</button>
  </div>
  ${
    session
      ? `<div class="card"><div class="kicker">当前任务</div><div>${escapeHtml(
          session.task || session.title
        )}</div></div>`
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

export function activate(context: vscode.ExtensionContext): void {
  let ws: WebSocket | null = null;
  let connected = false;
  let manualDisconnect = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;
  let session: TourSession | null = null;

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

  const revealStepInEditor = async (step: TourStep | null) => {
    if (!session || !step?.primaryFile) {
      return;
    }
    const absPath = path.resolve(session.repoRoot, step.primaryFile);
    if (!fs.existsSync(absPath)) {
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const editor = await vscode.window.showTextDocument(doc, {
        preserveFocus: true,
        preview: true
      });
      const startLine = Math.max(0, (step.focusRange?.startLine ?? 1) - 1);
      const endLine = Math.max(
        startLine,
        Math.min(doc.lineCount - 1, (step.focusRange?.endLine ?? startLine + 1) - 1)
      );
      const focusRange = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length);
      editor.revealRange(focusRange, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      editor.setDecorations(focusBoxDecoration, [focusRange]);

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
      // Ignore transient open/decoration errors
    }
  };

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
      void revealStepInEditor(step);
    }
  };

  const provider = new GuideWebviewProvider((msg) => {
    if (msg.type === "prev") sendCommand({ type: "nav.prev" });
    else if (msg.type === "next") sendCommand({ type: "nav.next" });
    else if (msg.type === "connect") connect();
    else if (msg.type === "openFile") void revealStepInEditor(getActiveStep());
  });

  const handleServerEvent = (evt: ServerWsEvent) => {
    switch (evt.type) {
      case "session.state":
        session = evt.session;
        updateUi(true);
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
    }
  };

  const connect = () => {
    manualDisconnect = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }

    const url = vscode.workspace
      .getConfiguration("thoughtTour")
      .get<string>("serverUrl", "ws://127.0.0.1:4318/ws");

    try {
      const socket = new WebSocket(url);
      ws = socket;

      socket.on("open", () => {
        connected = true;
        reconnectAttempt = 0;
        sendCommand({ type: "client.hello", role: "vscode" });
        updateUi(false);
      });

      socket.on("message", (raw) => {
        try {
          const parsed = JSON.parse(raw.toString()) as ServerWsEvent;
          handleServerEvent(parsed);
        } catch {
          // ignore malformed messages
        }
      });

      socket.on("close", () => {
        connected = false;
        ws = null;
        updateUi(false);
        if (!manualDisconnect) {
          const delay = Math.min(8000, 1000 * Math.pow(1.5, reconnectAttempt++));
          reconnectTimer = setTimeout(connect, delay);
        }
      });

      socket.on("error", () => {
        // close event handles reconnect
      });
    } catch {
      connected = false;
      updateUi(false);
    }
  };

  context.subscriptions.push(
    focusBoxDecoration,
    inlineHintDecoration,
    statusBar,
    vscode.window.registerWebviewViewProvider("thoughtTour.guideView", provider),
    vscode.commands.registerCommand("thoughtTour.connect", connect),
    vscode.commands.registerCommand("thoughtTour.disconnect", () => {
      manualDisconnect = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
      connected = false;
      updateUi(false);
    }),
    vscode.commands.registerCommand("thoughtTour.nextStep", () =>
      sendCommand({ type: "nav.next" })
    ),
    vscode.commands.registerCommand("thoughtTour.prevStep", () =>
      sendCommand({ type: "nav.prev" })
    ),
    vscode.commands.registerCommand("thoughtTour.toggleLiveFollow", () =>
      sendCommand({ type: "nav.liveFollow", liveFollow: !(session?.liveFollow ?? true) })
    ),
    {
      dispose() {
        manualDisconnect = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        ws?.close();
      }
    }
  );

  updateUi(false);
  connect();
}

export function deactivate(): void {
  // Cleaned up via context.subscriptions
}
