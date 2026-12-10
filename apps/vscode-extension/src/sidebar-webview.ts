import * as vscode from "vscode";
import type { TourSession } from "@thought-tour/shared";
import {
  buildSidebarRenderState,
  cleanStepTitle,
  sidebarStepMeta,
  type SidebarCommandMessage,
  type SidebarRenderState
} from "./sidebar-state";
import { buildSidebarShellHtml } from "./sidebar-template";

export { buildSidebarRenderState, cleanStepTitle, sidebarStepMeta };
export type { SidebarCommandMessage, SidebarRenderState };

/**
 * Provides the Activity Bar ThoughtTour sidebar view and dispatches incremental state
 * updates into the preloaded webview shell.
 */
export class GuideWebviewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private readonly onCommand: (cmd: SidebarCommandMessage) => void;
  private lastState: SidebarRenderState | null = null;
  private tabOverride: "outline" | "detail" | null = null;
  private lastWorkbenchOpen = false;
  private shellInitialized = false;

  constructor(onCommand: (cmd: SidebarCommandMessage) => void) {
    this.onCommand = onCommand;
  }

  setTabOverride(tab?: "outline" | "detail"): void {
    this.tabOverride = tab ?? null;
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.shellInitialized = true;
    webviewView.webview.options = { enableScripts: true };
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.shellInitialized = false;
      }
    });
    webviewView.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "ready") {
        if (this.lastState) {
          void webviewView.webview.postMessage({ type: "render", state: this.lastState });
        }
        return;
      }
      this.onCommand(msg as SidebarCommandMessage);
    });
    webviewView.webview.html = buildSidebarShellHtml(this.lastState);
    if (this.lastState) {
      void webviewView.webview.postMessage({ type: "render", state: this.lastState });
    }
  }

  render(connected: boolean, session: TourSession | null, workbenchOpen = false): void {
    if (this.lastWorkbenchOpen !== workbenchOpen) {
      this.tabOverride = null;
      this.lastWorkbenchOpen = workbenchOpen;
    }
    const activeTab: "outline" | "detail" =
      this.tabOverride ?? (workbenchOpen ? "outline" : "detail");
    const nextState = buildSidebarRenderState(connected, session, workbenchOpen, activeTab);
    this.lastState = nextState;
    if (this.view && this.shellInitialized) {
      void webviewViewPost(this.view, nextState);
    }
  }
}

function webviewViewPost(view: vscode.WebviewView, state: SidebarRenderState): Thenable<boolean> {
  return view.webview.postMessage({ type: "render", state });
}
