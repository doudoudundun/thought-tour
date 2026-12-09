import { spawn, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CreateWindowResponse, WorkbenchStateResponse } from "@thought-tour/shared";
import * as vscode from "vscode";

const DEFAULT_SERVER_URL = "ws://127.0.0.1:4318/ws";
const DEFAULT_WINDOW_ID = "default";
const START_TIMEOUT_MS = 15_000;
const MAX_STDERR_TAIL = 600;

interface ResolvedRuntime {
  cli: string;
  webDist?: string;
  skillsDir?: string;
}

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

export function wsUrlWithWindow(endpoint: LocalEndpoint, windowId?: string): string {
  const clean = windowId?.trim();
  if (!clean || clean === DEFAULT_WINDOW_ID) return endpoint.wsUrl;
  const url = new URL(endpoint.wsUrl);
  url.searchParams.set("win", clean);
  return url.href;
}

export interface AttachWorkspaceResult {
  root: string | undefined;
  windowId: string;
}

async function isExistingFile(filePath: string): Promise<boolean> {
  return Boolean((await stat(filePath).catch(() => undefined))?.isFile());
}

async function isExistingDir(dirPath: string): Promise<boolean> {
  return Boolean((await stat(dirPath).catch(() => undefined))?.isDirectory());
}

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

  constructor(private readonly output?: vscode.OutputChannel) {}

  async attach(endpoint: LocalEndpoint, workspaceRoot: string | undefined): Promise<AttachWorkspaceResult> {
    const root = workspaceRoot ? await realpath(workspaceRoot).catch(() => workspaceRoot) : undefined;
    if (!(await healthy(endpoint, 500))) {
      await this.start(endpoint, root);
    }

    if (root) {
      const winRes = await request(endpoint, "/api/windows", 60_000, { repoRoot: root, reuseRepo: true });
      if (winRes.ok) {
        const created = (await winRes.json()) as CreateWindowResponse;
        return {
          root: created.window.repoRoot ?? root,
          windowId: created.window.id || DEFAULT_WINDOW_ID
        };
      }
      if (winRes.status !== 404) {
        const errBody = (await winRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `无法绑定 ThoughtTour 工作区窗口（HTTP ${winRes.status}）。`);
      }
    }

    const response = await request(endpoint, "/api/state", 15_000);
    if (!response.ok) throw new Error(`无法读取 ThoughtTour 工作区（HTTP ${response.status}）。`);
    const { graph, windowId } = await response.json() as Pick<WorkbenchStateResponse, "graph" | "windowId">;
    const currentRoot = graph?.repoRoot;
    if (!root || root === currentRoot || (currentRoot && root === await realpath(currentRoot).catch(() => undefined))) {
      return { root: currentRoot, windowId: windowId || DEFAULT_WINDOW_ID };
    }

    const scan = await request(endpoint, "/api/workspace/scan", 60_000, { repoRoot: root });
    if (!scan.ok) throw new Error(`无法切换 ThoughtTour 工作区（HTTP ${scan.status}）。`);
    return { root, windowId: DEFAULT_WINDOW_ID };
  }

  async restart(endpoint: LocalEndpoint, workspaceRoot: string | undefined): Promise<{
    root: string | undefined;
    windowId: string;
    restartedProcess: boolean;
  }> {
    const child = this.children.get(endpoint.port);
    let restartedProcess = false;
    if (child) {
      this.children.delete(endpoint.port);
      restartedProcess = true;
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(resolveStop, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveStop();
        });
        child.kill();
      });
      await delay(150);
    } else if (await healthy(endpoint, 500)) {
      this.output?.appendLine("[ThoughtTour] 当前端口上的服务并非由 VS Code 扩展启动，将直接重新连接当前工作区。");
    }
    const attached = await this.attach(endpoint, workspaceRoot);
    return { root: attached.root, windowId: attached.windowId, restartedProcess };
  }

  private async resolveRuntime(root: string | undefined): Promise<ResolvedRuntime | undefined> {
    const config = vscode.workspace.getConfiguration("thoughtTour");
    const explicitCli = config.get<string>("serverCliPath", "").trim();
    if (explicitCli) {
      const resolved = root ? path.resolve(root, explicitCli) : path.resolve(explicitCli);
      if (!(await isExistingFile(resolved))) {
        throw new Error(`指定的 thoughtTour.serverCliPath 不存在：${resolved}`);
      }
      return this.attachSiblingAssets(resolved);
    }

    const candidates: Array<string | undefined> = [
      path.resolve(__dirname, "server/cli.cjs"),
      path.resolve(__dirname, "../../server/dist/cli.js"),
      root ? path.join(root, "apps/server/dist/cli.js") : undefined
    ];

    for (const candidate of candidates) {
      if (candidate && await isExistingFile(candidate)) {
        return this.attachSiblingAssets(candidate);
      }
    }
    return undefined;
  }

  private async attachSiblingAssets(cliPath: string): Promise<ResolvedRuntime> {
    const serverDir = path.dirname(cliPath);
    const bundledWeb = path.resolve(serverDir, "../web");
    const bundledSkills = path.resolve(serverDir, "../skills");
    const [hasWeb, hasSkills] = await Promise.all([
      isExistingFile(path.join(bundledWeb, "index.html")),
      isExistingDir(bundledSkills)
    ]);
    return {
      cli: cliPath,
      webDist: hasWeb ? bundledWeb : undefined,
      skillsDir: hasSkills ? bundledSkills : undefined
    };
  }

  private resolveNodeCommand(): { command: string; env: NodeJS.ProcessEnv } {
    const configured = vscode.workspace.getConfiguration("thoughtTour").get<string>("nodePath", "").trim();
    if (configured) {
      return { command: configured, env: { ...process.env } };
    }
    if (process.versions.electron) {
      return {
        command: process.execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
      };
    }
    return { command: process.execPath, env: { ...process.env } };
  }

  private async start(endpoint: LocalEndpoint, root: string | undefined): Promise<void> {
    if (!vscode.workspace.getConfiguration("thoughtTour").get("autoStartServer", true)) {
      throw new Error("无法连接 ThoughtTour 本地服务。请启动服务或开启 thoughtTour.autoStartServer。");
    }
    if (root && !vscode.workspace.isTrusted) {
      throw new Error("请先信任当前工作区，再从 VS Code 启动 ThoughtTour 服务。");
    }
    if (endpoint.httpBase.startsWith("https:")) {
      throw new Error("请手动启动使用 TLS 的 ThoughtTour 服务。");
    }

    const runtime = await this.resolveRuntime(root);
    if (this.disposed) throw new Error("ThoughtTour 扩展已关闭。");
    if (!runtime) {
      throw new Error("找不到 ThoughtTour 服务入口。请构建扩展/服务端，或设置 thoughtTour.serverCliPath。");
    }

    const exec = this.resolveNodeCommand();
    const args = [runtime.cli, "--no-scan", "--port", String(endpoint.port), "--no-browser"];
    if (runtime.webDist) args.push("--web-dist", runtime.webDist);
    if (runtime.skillsDir) args.push("--skills-dir", runtime.skillsDir);

    let spawnError: Error | undefined;
    let exited = false;
    let exitSummary = "";
    let stderrTail = "";

    const existing = this.children.get(endpoint.port);
    if (!existing || existing.exitCode !== null || existing.killed) {
      const cwd = root ?? os.homedir();
      this.output?.appendLine(`[ThoughtTour] 启动本地服务: ${exec.command} ${args.join(" ")} (cwd=${cwd})`);
      const child = spawn(exec.command, args, {
        cwd,
        env: exec.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      this.children.set(endpoint.port, child);

      const forget = () => {
        if (this.children.get(endpoint.port) === child) {
          this.children.delete(endpoint.port);
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        const line = chunk.toString("utf8").trim();
        if (line) this.output?.appendLine(`[server] ${line}`);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL);
        const line = text.trim();
        if (line) this.output?.appendLine(`[server:err] ${line}`);
      });

      child.once("error", (err) => {
        spawnError = err;
        exited = true;
        this.output?.appendLine(`[ThoughtTour] 启动进程失败: ${err.message}`);
        forget();
      });

      child.once("exit", (code, signal) => {
        exited = true;
        exitSummary = signal ? `signal ${signal}` : `code ${code ?? "null"}`;
        this.output?.appendLine(`[ThoughtTour] 服务进程已退出 (${exitSummary})`);
        forget();
      });
    }

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!this.disposed && Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`无法启动 Node.js 运行时（${spawnError.message}）。可检查 thoughtTour.nodePath 配置。`);
      }
      if (exited) {
        await delay(30);
        const detail = stderrTail.trim().split(/\r?\n/).pop();
        throw new Error(`ThoughtTour 本地服务启动失败（${exitSummary}${detail ? `：${detail}` : ""}）。`);
      }
      if (await healthy(endpoint, Math.max(1, Math.min(500, deadline - Date.now())))) return;
      const remaining = deadline - Date.now();
      if (remaining > 0) await delay(Math.min(150, remaining));
    }
    throw new Error(`ThoughtTour 在 15 秒内未就绪（端口 ${endpoint.port}）。`);
  }

  dispose(): void {
    this.disposed = true;
    for (const child of this.children.values()) child.kill();
    this.children.clear();
  }
}
