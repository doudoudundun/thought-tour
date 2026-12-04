import { spawn, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkbenchStateResponse } from "@thought-tour/shared";
import * as vscode from "vscode";

const DEFAULT_SERVER_URL = "ws://127.0.0.1:4318/ws";
const START_TIMEOUT_MS = 5_000;

export function localEndpoint(): { wsUrl: string; httpBase: string; port: number } {
  const value = vscode.workspace.getConfiguration("thoughtTour").get("serverUrl", DEFAULT_SERVER_URL).trim();
  const authority = /^wss?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?=\/)/i;
  if (!authority.test(value)) {
    throw new Error("thoughtTour.serverUrl 必须使用本机回环地址（127.0.0.1、localhost 或 [::1]）。");
  }
  const url = new URL(value);
  if (url.pathname !== "/ws" || url.hash || url.port === "0") {
    throw new Error("thoughtTour.serverUrl 必须指向 /ws 并使用有效端口。");
  }
  const secure = url.protocol === "wss:";
  return {
    wsUrl: url.href,
    httpBase: `${secure ? "https:" : "http:"}//${url.host}`,
    port: Number(url.port || (secure ? 443 : 80))
  };
}

export type LocalEndpoint = ReturnType<typeof localEndpoint>;

async function request(endpoint: LocalEndpoint, route: string, timeout: number, body?: object) {
  return fetch(endpoint.httpBase + route, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(timeout)
  });
}

async function healthy(endpoint: LocalEndpoint, timeout: number): Promise<boolean> {
  try {
    const response = await request(endpoint, "/api/health", timeout);
    return response.ok && (await response.json() as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
}

export class LocalServer implements vscode.Disposable {
  private readonly children = new Map<number, ChildProcess>();
  private disposed = false;

  async attach(endpoint: LocalEndpoint, workspaceRoot: string | undefined): Promise<string | undefined> {
    const root = workspaceRoot && await realpath(workspaceRoot);
    if (!(await healthy(endpoint, 500))) await this.start(endpoint, root);

    const response = await request(endpoint, "/api/state", 15_000);
    if (!response.ok) throw new Error(`无法读取 ThoughtTour 工作区（HTTP ${response.status}）。`);
    const { graph } = await response.json() as Pick<WorkbenchStateResponse, "graph">;
    const currentRoot = graph?.repoRoot;
    if (!root || root === currentRoot || (currentRoot && root === await realpath(currentRoot).catch(() => undefined))) {
      return currentRoot;
    }

    const scan = await request(endpoint, "/api/workspace/scan", 60_000, { repoRoot: root });
    if (!scan.ok) throw new Error(`无法切换 ThoughtTour 工作区（HTTP ${scan.status}）。`);
    return root;
  }

  private async findCli(root: string): Promise<string | undefined> {
    const setting = vscode.workspace.getConfiguration("thoughtTour").get<string>("serverCliPath", "").trim();
    const candidates = setting ? [path.resolve(root, setting)] : [
      path.resolve(__dirname, "../../server/dist/cli.js"),
      path.join(root, "apps/server/dist/cli.js")
    ];
    for (const candidate of candidates) {
      if ((await stat(candidate).catch(() => undefined))?.isFile()) return candidate;
    }
  }

  private async start(endpoint: LocalEndpoint, root: string | undefined): Promise<void> {
    if (!vscode.workspace.getConfiguration("thoughtTour").get("autoStartServer", true)) {
      throw new Error("无法连接 ThoughtTour 本地服务。请启动服务或开启 thoughtTour.autoStartServer。");
    }
    if (!root) throw new Error("请先在 VS Code 打开一个本地工作区文件夹。");
    if (!vscode.workspace.isTrusted) throw new Error("请先信任当前工作区，再从 VS Code 启动 ThoughtTour 服务。");
    if (endpoint.httpBase.startsWith("https:")) throw new Error("请手动启动使用 TLS 的 ThoughtTour 服务。");
    const cli = await this.findCli(root);
    if (this.disposed) throw new Error("ThoughtTour 扩展已关闭。");
    if (!cli) throw new Error("找不到 ThoughtTour 服务入口。请构建服务或设置 thoughtTour.serverCliPath。");

    let startFailed = false;
    if (!this.children.has(endpoint.port)) {
      const child = spawn("node", [cli, "open", root, "--port", String(endpoint.port), "--no-browser"], {
        cwd: root, stdio: "ignore", windowsHide: true
      });
      this.children.set(endpoint.port, child);
      const forget = () => {
        if (this.children.get(endpoint.port) === child) this.children.delete(endpoint.port);
      };
      child.once("error", () => {
        startFailed = true;
        forget();
      });
      child.once("exit", forget);
    }

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!this.disposed && Date.now() < deadline) {
      if (startFailed) throw new Error("无法启动 Node.js。请检查 VS Code 扩展宿主的 PATH。");
      if (await healthy(endpoint, Math.max(1, Math.min(500, deadline - Date.now())))) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(150, remaining));
    }
    throw new Error(`ThoughtTour 在 5 秒内未就绪（端口 ${endpoint.port}）。`);
  }

  dispose(): void {
    this.disposed = true;
    for (const child of this.children.values()) child.kill();
    this.children.clear();
  }
}
