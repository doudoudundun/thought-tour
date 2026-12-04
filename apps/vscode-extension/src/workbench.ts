import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { LocalEndpoint } from "./local-server";

type Theme = "light" | "dark";
type OpenFile = { relPath: string; line?: number; endLine?: number };
export type AskSelection = {
  type: "thought-tour:ask-selection";
  relPath: string;
  startLine: number;
  endLine: number;
  selectedText: string;
  prompt?: string;
};

function themeKind(theme = vscode.window.activeColorTheme): Theme {
  return theme.kind === vscode.ColorThemeKind.Light || theme.kind === vscode.ColorThemeKind.HighContrastLight
    ? "light" : "dark";
}

function shell(httpBase: string, theme: Theme): string {
  const nonce = randomBytes(16).toString("base64");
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
  window.addEventListener('message', ({ source, origin: from, data }) => {
    const frame = document.getElementById('tt-frame');
    if (!frame || !data || typeof data !== 'object') return;
    if (source === frame.contentWindow) {
      if (from === origin && (data.type === 'thought-tour:ready' || data.type === 'thought-tour:open-file')) {
        vscode.postMessage(data);
      }
      return;
    }
    if ((source === null || source === window || source === window.parent || from === window.origin)
        && (data.type === 'thought-tour:theme' || data.type === 'thought-tour:ask-selection')) {
      frame.contentWindow.postMessage(data, origin);
    }
  });
</script>
<iframe id="tt-frame" title="ThoughtTour 工作台" src="${httpBase}/?embed=vscode&amp;theme=${theme}"></iframe>
</body>
</html>`;
}

export class WorkbenchPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private endpoint?: string;
  private ready = false;
  private pending: AskSelection[] = [];
  private readonly themeListener: vscode.Disposable;
  workspaceRoot?: string;

  constructor(private readonly openFile: (message: OpenFile) => void) {
    this.themeListener = vscode.window.onDidChangeActiveColorTheme((theme) => this.postTheme(themeKind(theme)));
  }

  get isOpen(): boolean {
    return this.panel !== undefined;
  }

  show(endpoint: LocalEndpoint, root: string | undefined, selection?: AskSelection): void {
    if (this.panel && this.endpoint !== endpoint.httpBase) this.panel.dispose();
    const reload = !this.panel || this.workspaceRoot !== root;
    if (reload) {
      this.ready = false;
      this.pending = [];
    }
    this.workspaceRoot = root;
    this.endpoint = endpoint.httpBase;
    if (selection) this.pending.push(selection);

    if (!this.panel) {
      const panel = vscode.window.createWebviewPanel("thoughtTour.workbench", "ThoughtTour 工作台", vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
        portMapping: [{ webviewPort: endpoint.port, extensionHostPort: endpoint.port }]
      });
      this.panel = panel;
      panel.onDidDispose(() => {
        if (this.panel !== panel) return;
        this.panel = undefined;
        this.workspaceRoot = undefined;
        this.ready = false;
        this.pending = [];
      });
      panel.webview.onDidReceiveMessage((message) => {
        if (this.panel !== panel) return;
        if (message?.type === "thought-tour:ready") {
          this.ready = true;
          this.postTheme();
          this.flush();
        } else if (message?.type === "thought-tour:open-file") {
          this.openFile(message);
        }
      });
    } else {
      this.panel.reveal(this.panel.viewColumn);
    }

    if (reload) this.panel.webview.html = shell(endpoint.httpBase, themeKind());
    else this.flush();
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
