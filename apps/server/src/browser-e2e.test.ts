import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { buildInteractiveTourHtml, type TourSession } from "@thought-tour/shared";
import { startServer, type ThoughtTourServer } from "./server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = resolve(__dirname, "../../web/dist");

function findChromeExecutable(): string | null {
  const envBin = process.env.CHROME_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envBin && existsSync(envBin)) return envBin;

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium"
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser"
          ];

  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  readonly exceptions: string[] = [];

  private constructor(
    private readonly proc: ChildProcess,
    private readonly ws: WebSocket,
    private readonly profileDir: string
  ) {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
        else entry.resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.exceptions.push(details?.exception?.description || details?.text || "Unknown page exception");
      }
    });
  }

  static async launch(chromeBin: string): Promise<CdpSession> {
    const profileDir = await mkdtemp(join(tmpdir(), "tt-cdp-profile-"));
    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-sandbox",
        `--user-data-dir=${profileDir}`,
        "about:blank"
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    const wsEndpoint = await new Promise<string>((resolveEndpoint, rejectEndpoint) => {
      let buf = "";
      const timer = setTimeout(() => rejectEndpoint(new Error("Timed out waiting for Chrome DevTools WS")), 15_000);
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          proc.stderr?.off("data", onData);
          resolveEndpoint(m[1]);
        }
      };
      proc.stderr?.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        rejectEndpoint(new Error(`Chrome exited early (${code}): ${buf.slice(0, 400)}`));
      });
    });

    const portMatch = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(wsEndpoint);
    if (!portMatch) throw new Error(`Unexpected DevTools URL: ${wsEndpoint}`);
    const debugPort = portMatch[1];

    // Fetch page target WebSocket URL
    const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("Could not find Chrome page target");
    }

    const ws = await new Promise<WebSocket>((res, rej) => {
      const sock = new WebSocket(pageTarget.webSocketDebuggerUrl!);
      sock.once("open", () => res(sock));
      sock.once("error", rej);
    });

    const session = new CdpSession(proc, ws, profileDir);
    await session.send("Page.enable");
    await session.send("Runtime.enable");
    return session;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolveRes, rejectRes) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRes(new Error(`CDP timeout on ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveRes(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectRes(err);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitForExpression('document.readyState === "complete"', 10_000);
  }

  async evalJson<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value as T;
  }

  async waitForExpression(expression: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.evalJson<boolean>(`Boolean(${expression})`).catch(() => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for expression: ${expression}`);
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 150));
    await rm(this.profileDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined);
  }
}

const roots: string[] = [];
const servers: ThoughtTourServer[] = [];
const browsers: CdpSession[] = [];

afterEach(async () => {
  while (browsers.length) {
    await browsers.pop()!.close().catch(() => undefined);
  }
  while (servers.length) {
    await servers.pop()!.close().catch(() => undefined);
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => undefined);
  }
});

const CHROME_BIN = findChromeExecutable();
const HAS_WEB_DIST = existsSync(join(WEB_DIST_DIR, "index.html"));
const REQUIRE_BROWSER = process.env.THOUGHT_TOUR_REQUIRE_BROWSER_E2E === "1";

describe("Real headless Chromium E2E (live web workbench + offline interactive HTML DOM)", () => {
  const runOrSkip = CHROME_BIN && HAS_WEB_DIST ? it : REQUIRE_BROWSER ? it : it.skip;

  runOrSkip(
    "drives real live workbench onboarding tour and offline interactive HTML review + Cmd+K + merge round-trip with zero JS errors",
    async () => {
      expect(CHROME_BIN, "Chromium/Chrome executable must be installed when THOUGHT_TOUR_REQUIRE_BROWSER_E2E=1").toBeTruthy();
      expect(HAS_WEB_DIST, "apps/web/dist must be built before browser E2E").toBe(true);

      const repo = await mkdtemp(join(tmpdir(), "tt-browser-repo-"));
      const home = await mkdtemp(join(tmpdir(), "tt-browser-home-"));
      roots.push(repo, home);
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(
        join(repo, "src", "types.ts"),
        "export interface AppConfig { port: number; }\n",
        "utf8"
      );
      await writeFile(
        join(repo, "src", "engine.ts"),
        'import type { AppConfig } from "./types.js";\nexport function startEngine(cfg: AppConfig) { return cfg.port; }\n',
        "utf8"
      );
      await writeFile(
        join(repo, "src", "index.ts"),
        'import { startEngine } from "./engine.js";\nexport function main() { return startEngine({ port: 4318 }); }\n',
        "utf8"
      );

      const emptyHome = join(home, "empty");
      const srv = await startServer({
        repoRoot: repo,
        port: 0,
        webDist: WEB_DIST_DIR,
        configPath: join(home, "config.json"),
        dshHome: emptyHome,
        claudeHome: emptyHome,
        codexHome: emptyHome,
        geminiHome: emptyHome
      });
      servers.push(srv);

      const cdp = await CdpSession.launch(CHROME_BIN!);
      browsers.push(cdp);

      // 1. Open live ThoughtTour Web Workbench in real headless Chrome
      await cdp.navigate(srv.url);
      await cdp.waitForExpression('document.body.innerText.includes("一键生成仓库入门导览")', 12_000);

      // Click the Zero-Prompt Repo Onboarding Tour starter button in the real DOM
      await cdp.evalJson(`(() => {
        const btns = Array.from(document.querySelectorAll("button"));
        const target = btns.find((b) => (b.textContent || "").includes("一键生成仓库入门导览"));
        if (!target) throw new Error("Onboarding button not found");
        target.click();
        return true;
      })()`);

      // Wait for GuideDock + our new one-click LLM bar to render
      await cdp.waitForExpression('Boolean(document.querySelector(".guide-llm-bar"))', 12_000);
      const llmBarText = await cdp.evalJson<string>('document.querySelector(".guide-llm-bar").textContent');
      expect(llmBarText).toContain("一键全量精讲");
      expect(llmBarText).toContain("导出 HTML");
      expect(cdp.exceptions).toEqual([]);

      // 2. Export the live session as a self-contained offline HTML file and open it directly in Chrome
      const liveSession = srv.state.session as TourSession;
      expect(liveSession?.steps.length).toBeGreaterThanOrEqual(2);
      const html = buildInteractiveTourHtml(liveSession, {
        graph: srv.state.graph,
        fileSnippets: new Map([
          ["src/types.ts", "export interface AppConfig { port: number; }\n"],
          ["src/engine.ts", 'import type { AppConfig } from "./types.js";\nexport function startEngine(cfg: AppConfig) { return cfg.port; }\n'],
          ["src/index.ts", 'import { startEngine } from "./engine.js";\nexport function main() { return startEngine({ port: 4318 }); }\n']
        ])
      });
      const offlinePath = join(home, "offline-e2e.html");
      await writeFile(offlinePath, html, "utf8");

      await cdp.navigate(pathToFileURL(offlinePath).href);
      await cdp.waitForExpression('Boolean(document.querySelector("#tt-code .tok-kw"))', 8_000);
      await cdp.waitForExpression('Boolean(document.querySelector("#tt-graph svg"))', 8_000);

      // Test Cmd+K / Quick Jump modal in real DOM
      await cdp.evalJson(`(() => {
        document.getElementById("tt-qk-btn").click();
        const input = document.getElementById("tt-qk-input");
        input.value = "engine";
        input.dispatchEvent(new Event("input"));
        return true;
      })()`);
      await cdp.waitForExpression('document.getElementById("tt-qk-modal").classList.contains("open")', 5_000);
      const qkCount = await cdp.evalJson<number>('document.querySelectorAll("#tt-qk-list .qk-item").length');
      expect(qkCount).toBeGreaterThan(0);
      await cdp.evalJson('document.querySelector("#tt-qk-list .qk-item").click()');
      await cdp.waitForExpression('!document.getElementById("tt-qk-modal").classList.contains("open")', 5_000);

      // Click a real line number in the offline HTML to add an inline Review Annotation
      await cdp.evalJson(`(() => {
        const gutter = document.querySelector("#tt-code .ln.can-rev");
        if (!gutter) throw new Error("Clickable line gutter missing");
        gutter.click();
        document.getElementById("tt-rev-author").value = "browser-tester";
        document.getElementById("tt-rev-comment").value = "请校验端口号上限 <= 65535";
        document.getElementById("tt-rev-submit").click();
        return true;
      })()`);

      await cdp.waitForExpression('Boolean(document.querySelector("#tt-code .rev-pill"))', 5_000);
      const saveBtnLabel = await cdp.evalJson<string>('document.getElementById("tt-save-html").textContent');
      expect(saveBtnLabel).toContain("(1)");

      // Simulate clicking Save Annotated HTML and capture the re-serialized document directly from the live DOM!
      const reserializedHtml = await cdp.evalJson<string>(`(() => {
        document.getElementById("tt-save-html").click();
        return "<!DOCTYPE html>\\n" + document.documentElement.outerHTML;
      })()`);
      expect(cdp.exceptions).toEqual([]);

      // 3. Round-trip the browser-saved HTML straight back into the live server and verify automatic incremental merge!
      const mergeRes = await fetch(`${srv.url}/api/session/import-html`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html: reserializedHtml, filename: "offline-e2e-reviewed.html" })
      });
      expect(mergeRes.status).toBe(200);
      const mergeBody = (await mergeRes.json()) as {
        mergeMode: string;
        addedReviewsCount: number;
        session: TourSession;
      };
      expect(mergeBody.mergeMode).toBe("merged");
      expect(mergeBody.addedReviewsCount).toBe(1);
      expect(mergeBody.session.reviewAnnotations?.[0]).toMatchObject({
        comment: "请校验端口号上限 <= 65535",
        author: "browser-tester"
      });
    },
    45_000
  );
});
