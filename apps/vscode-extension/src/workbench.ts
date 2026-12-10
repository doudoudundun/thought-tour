import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { ChatAttachment } from "@thought-tour/shared";
import type { LocalEndpoint } from "./local-server";

type Theme = "light" | "dark";
export type OpenFile = { relPath: string; line?: number; endLine?: number; term?: string };
export type OpenDiffRequest = { stepIndex?: number; relPath?: string };
export type HoverTarget = {
  clear?: boolean;
  relPath?: string;
  line?: number;
  endLine?: number;
  term?: string;
  fallback?: OpenFile;
};
export type OpenDrawer = { type: "thought-tour:open-drawer"; drawer: "import" | "config" };
export type AskSelection = {
  type: "thought-tour:ask-selection";
  relPath: string;
  startLine: number;
  endLine: number;
  selectedText: string;
  prompt?: string;
};
export type AttachFilesMessage = {
  type: "thought-tour:attach-files";
  target: "narrator" | "actor";
  attachments: ChatAttachment[];
  prompt?: string;
  openChat?: boolean;
};
export type CaptureLeftRequest = {
  type: "thought-tour:capture-left";
  target: "narrator" | "actor";
};
export type PickAttachmentsRequest = {
  type: "thought-tour:pick-attachments";
  target: "narrator" | "actor";
  kind: "image" | "file" | "any";
};
export type WorkbenchInboundMessage = AskSelection | AttachFilesMessage | OpenDrawer;

function themeKind(theme = vscode.window.activeColorTheme): Theme {
  return theme.kind === vscode.ColorThemeKind.Light || theme.kind === vscode.ColorThemeKind.HighContrastLight
    ? "light" : "dark";
}

function shell(httpBase: string, theme: Theme, windowId?: string): string {
  const nonce = randomBytes(16).toString("base64");
  const winQuery = windowId && windowId !== "default" ? `&amp;win=${encodeURIComponent(windowId)}` : "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${httpBase}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}';">
<title>ThoughtTour</title>
<style nonce="${nonce}">
  html, body, iframe { width: 100%; height: 100%; margin: 0; padding: 0; border: 0; display: block; }
  body { overflow: hidden; background: var(--vscode-editor-background); }
</style>
</head>
<body>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const origin = ${JSON.stringify(httpBase)};
  const getFrame = () => document.getElementById('tt-frame');
  let lastTheme = ${JSON.stringify(theme)};

  function readHostTokens() {
    const cs = getComputedStyle(document.documentElement);
    const pick = (name) => (cs.getPropertyValue(name) || '').trim();
    return {
      editorBg: pick('--vscode-editor-background'),
      sideBarBg: pick('--vscode-sideBar-background'),
      widgetBg: pick('--vscode-editorWidget-background'),
      inputBg: pick('--vscode-input-background'),
      panelBorder: pick('--vscode-panel-border'),
      foreground: pick('--vscode-foreground'),
      descriptionForeground: pick('--vscode-descriptionForeground')
    };
  }

  function inferDomTheme() {
    const el = document.body || document.documentElement;
    if (el.classList.contains('vscode-light') || el.classList.contains('vscode-high-contrast-light')) {
      return 'light';
    }
    if (el.classList.contains('vscode-dark') || el.classList.contains('vscode-high-contrast')) {
      return 'dark';
    }
    return lastTheme;
  }

  function pushTheme(nextTheme) {
    if (nextTheme === 'light' || nextTheme === 'dark') lastTheme = nextTheme;
    const frame = getFrame();
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(
      { type: 'thought-tour:theme', theme: lastTheme, tokens: readHostTokens() },
      origin
    );
  }

  window.addEventListener('message', ({ source, origin: from, data }) => {
    const frame = getFrame();
    if (!frame || !data || typeof data !== 'object') return;
    if (source === frame.contentWindow) {
      if (from === origin && (
        data.type === 'thought-tour:ready'
        || data.type === 'thought-tour:open-file'
        || data.type === 'thought-tour:open-diff'
        || data.type === 'thought-tour:hover-target'
        || data.type === 'thought-tour:capture-left'
        || data.type === 'thought-tour:pick-attachments'
      )) {
        if (data.type === 'thought-tour:ready') {
          pushTheme(inferDomTheme());
        }
        vscode.postMessage(data);
      }
      return;
    }
    if ((source === null || source === window || source === window.parent || from === window.origin)
        && (data.type === 'thought-tour:theme'
          || data.type === 'thought-tour:ask-selection'
          || data.type === 'thought-tour:attach-files'
          || data.type === 'thought-tour:open-drawer')) {
      if (data.type === 'thought-tour:theme') {
        const nextTheme = data.theme === 'light' || data.theme === 'dark' ? data.theme : inferDomTheme();
        pushTheme(nextTheme);
        requestAnimationFrame(() => pushTheme(nextTheme));
        setTimeout(() => pushTheme(nextTheme), 120);
        return;
      }
      frame.contentWindow.postMessage(data, origin);
    }
  });

  let themeTimer = 0;
  const scheduleThemeSync = () => {
    clearTimeout(themeTimer);
    themeTimer = setTimeout(() => {
      pushTheme(inferDomTheme());
    }, 32);
  };
  const observer = new MutationObserver(scheduleThemeSync);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
</script>
<iframe id="tt-frame" title="ThoughtTour 工作台" src="${httpBase}/?embed=vscode&amp;theme=${theme}${winQuery}"></iframe>
</body>
</html>`;
}

export class WorkbenchPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private endpoint?: string;
  private windowId?: string;
  private ready = false;
  private pending: WorkbenchInboundMessage[] = [];
  private readonly themeListener: vscode.Disposable;
  workspaceRoot?: string;

  constructor(
    private readonly openFile: (message: OpenFile) => void,
    private readonly onHoverTarget?: (message: HoverTarget) => void,
    private readonly onOpenChange?: (isOpen: boolean) => void,
    private readonly onCaptureLeft?: (message: CaptureLeftRequest) => void,
    private readonly onPickAttachments?: (message: PickAttachmentsRequest) => void,
    private readonly onOpenDiff?: (message: OpenDiffRequest) => void
  ) {
    this.themeListener = vscode.window.onDidChangeActiveColorTheme((theme) => this.postTheme(themeKind(theme)));
  }

  get isOpen(): boolean {
    return this.panel !== undefined;
  }

  show(endpoint: LocalEndpoint, root: string | undefined, message?: WorkbenchInboundMessage, windowId = "default"): void {
    if (this.panel && this.endpoint !== endpoint.httpBase) this.panel.dispose();
    const reload = !this.panel || this.workspaceRoot !== root || this.windowId !== windowId;
    if (reload) {
      this.ready = false;
      this.pending = [];
    }
    this.workspaceRoot = root;
    this.endpoint = endpoint.httpBase;
    this.windowId = windowId;
    if (message) this.pending.push(message);

    if (!this.panel) {
      const panel = vscode.window.createWebviewPanel("thoughtTour.workbench", "ThoughtTour 工作台", vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
        portMapping: [{ webviewPort: endpoint.port, extensionHostPort: endpoint.port }]
      });
      this.panel = panel;
      this.onOpenChange?.(true);
      panel.onDidDispose(() => {
        if (this.panel !== panel) return;
        this.panel = undefined;
        this.workspaceRoot = undefined;
        this.windowId = undefined;
        this.ready = false;
        this.pending = [];
        this.onOpenChange?.(false);
      });
      panel.webview.onDidReceiveMessage((received) => {
        if (this.panel !== panel) return;
        if (received?.type === "thought-tour:ready") {
          this.ready = true;
          this.postTheme();
          this.flush();
        } else if (received?.type === "thought-tour:open-file") {
          this.openFile(received);
        } else if (received?.type === "thought-tour:open-diff") {
          this.onOpenDiff?.({
            stepIndex:
              typeof received.stepIndex === "number" && Number.isSafeInteger(received.stepIndex)
                ? received.stepIndex
                : undefined,
            relPath: typeof received.relPath === "string" ? received.relPath : undefined
          });
        } else if (received?.type === "thought-tour:hover-target") {
          this.onHoverTarget?.(received);
        } else if (received?.type === "thought-tour:capture-left") {
          this.onCaptureLeft?.({
            type: "thought-tour:capture-left",
            target: received.target === "actor" ? "actor" : "narrator"
          });
        } else if (received?.type === "thought-tour:pick-attachments") {
          const kind = received.kind === "image" || received.kind === "file" ? received.kind : "any";
          this.onPickAttachments?.({
            type: "thought-tour:pick-attachments",
            target: received.target === "actor" ? "actor" : "narrator",
            kind
          });
        }
      });
    } else {
      this.panel.reveal(this.panel.viewColumn);
    }

    if (reload) this.panel.webview.html = shell(endpoint.httpBase, themeKind(), windowId);
    else this.flush();
  }

  postMessage(message: WorkbenchInboundMessage): void {
    if (this.ready && this.panel) {
      void this.panel.webview.postMessage(message);
    } else {
      this.pending.push(message);
    }
  }

  private postTheme(theme = themeKind()): void {
    if (this.ready) void this.panel?.webview.postMessage({ type: "thought-tour:theme", theme });
  }

  private flush(): void {
    if (!this.ready || !this.panel) return;
    const pending = this.pending.splice(0);
    for (const message of pending) void this.panel.webview.postMessage(message);
  }

  dispose(): void {
    this.panel?.dispose();
    this.themeListener.dispose();
  }
}
