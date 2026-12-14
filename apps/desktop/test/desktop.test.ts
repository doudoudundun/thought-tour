import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildDesktopWindowUrl,
  clampWindowBounds,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  extractRepoArgFromArgv,
  extractWindowIdFromUrl,
  isAllowedLocalNavigation,
  isSafeExternalUrl,
  mergePathEntries,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  parseLoginShellPath,
  PATH_END_MARKER,
  PATH_START_MARKER,
  resolvePreferredPorts
} from "../src/desktop-config.js";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const resourcesDir = join(desktopRoot, "src-tauri", "resources");
const bundledCli = join(resourcesDir, "server", "cli.cjs");

describe("ThoughtTour Tauri Desktop helpers", () => {
  it("orders preferred ports cleanly and respects env overrides", () => {
    expect(resolvePreferredPorts({})).toEqual([4318, 4320, 0]);
    expect(resolvePreferredPorts({ THOUGHT_TOUR_DESKTOP_PORT: "4500" })).toEqual([4500, 0]);
    expect(resolvePreferredPorts({ THOUGHT_TOUR_DESKTOP_PORT: "0" })).toEqual([0]);
    expect(resolvePreferredPorts({ THOUGHT_TOUR_DESKTOP_PORT: "invalid" })).toEqual([4318, 4320, 0]);
  });

  it("enforces strict loopback navigation and safe external URL schemes", () => {
    const origin = "http://127.0.0.1:4320";
    expect(isAllowedLocalNavigation("http://127.0.0.1:4320/?win=w-123", origin)).toBe(true);
    expect(isAllowedLocalNavigation("http://127.0.0.1:4318/", origin)).toBe(false);
    expect(isAllowedLocalNavigation("https://example.com/", origin)).toBe(false);
    expect(isAllowedLocalNavigation("file:///C:/Windows/win.ini", origin)).toBe(false);
    expect(isAllowedLocalNavigation("javascript:alert(1)", origin)).toBe(false);

    expect(isSafeExternalUrl("https://github.com/thought-tour")).toBe(true);
    expect(isSafeExternalUrl("http://localhost:3000")).toBe(true);
    expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("javascript:void(0)")).toBe(false);
  });

  it("extracts and constructs validated window URLs", () => {
    expect(extractWindowIdFromUrl("http://127.0.0.1:4320/")).toBe("default");
    expect(extractWindowIdFromUrl("http://127.0.0.1:4320/?win=w-abc123")).toBe("w-abc123");
    expect(extractWindowIdFromUrl("http://127.0.0.1:4320/?win=../bad")).toBe("default");

    expect(buildDesktopWindowUrl("http://127.0.0.1:4320", "default")).toBe("http://127.0.0.1:4320/");
    expect(buildDesktopWindowUrl("http://127.0.0.1:4320", "w-abc123")).toBe(
      "http://127.0.0.1:4320/?win=w-abc123"
    );
  });

  it("clamps window bounds to active monitors and deduplicates login shell PATH entries", () => {
    const monitors = [{ x: 0, y: 0, width: 1920, height: 1080 }];
    const offscreen = clampWindowBounds({ x: 3200, y: 120, width: 1400, height: 860 }, monitors);
    expect(offscreen.x).toBeGreaterThanOrEqual(0);
    expect(offscreen.x).toBeLessThan(1920);

    const tiny = clampWindowBounds({ width: 200, height: 150 }, monitors);
    expect(tiny.width).toBe(MIN_WINDOW_WIDTH);
    expect(tiny.height).toBe(MIN_WINDOW_HEIGHT);

    const fresh = clampWindowBounds(null, monitors);
    expect(fresh.width).toBe(DEFAULT_WINDOW_WIDTH);
    expect(fresh.height).toBe(DEFAULT_WINDOW_HEIGHT);

    const noisy = `Welcome\n${PATH_START_MARKER}/opt/homebrew/bin:/usr/local/bin${PATH_END_MARKER}\n`;
    expect(parseLoginShellPath(noisy)).toBe("/opt/homebrew/bin:/usr/local/bin");
    expect(
      mergePathEntries(["/opt/homebrew/bin:/usr/bin", "/usr/bin:/usr/local/bin"], ":")
    ).toBe("/opt/homebrew/bin:/usr/bin:/usr/local/bin");
    expect(extractRepoArgFromArgv(["ThoughtTour.exe", "D:/repo"], true)).toMatch(/repo$/);
  });

  it("maps the runtime directory into the installed application in both bundle modes", async () => {
    const config = JSON.parse(await readFile(join(desktopRoot, "src-tauri", "tauri.conf.json"), "utf8"));
    expect(config.bundle.resources["resources/runtime/"]).toBe("runtime/");
    const windows = JSON.parse(await readFile(join(desktopRoot, "src-tauri", "tauri.windows.conf.json"), "utf8"));
    expect(windows.bundle.resources["resources/windows-loader/"]).toBe(".");
    const dragCap = JSON.parse(
      await readFile(join(desktopRoot, "src-tauri", "capabilities", "local-window-drag.json"), "utf8")
    );
    expect(dragCap.platforms).toEqual(expect.arrayContaining(["macOS", "windows"]));
    expect(dragCap.permissions).toEqual(
      expect.arrayContaining([
        "core:window:allow-start-dragging",
        "core:window:allow-minimize",
        "core:window:allow-toggle-maximize",
        "core:window:allow-close",
        "core:window:allow-is-maximized",
        "core:window:allow-set-theme"
      ])
    );
    const runtime = join(resourcesDir, "runtime");
    const placeholder = await stat(join(runtime, "README.txt")).catch(() => undefined);
    if (placeholder?.isFile()) {
      expect(placeholder.size).toBeGreaterThan(0);
    } else {
      const node = await stat(join(runtime, process.platform === "win32" ? "node.exe" : "node"));
      expect(node.size).toBe((await stat(process.execPath)).size);
    }
  });

  it("serves bundled resources, verifies its instance, and flushes a pinned note on stdin EOF", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "thought-tour-tauri-res-"));
    let child: ReturnType<typeof spawn> | undefined;

    try {
      const repo = join(tempHome, "repo");
      await mkdir(repo);
      await writeFile(join(repo, "index.ts"), "export const message = 'fixture';\n");
      const url = await new Promise<string>((resolveUrl, rejectUrl) => {
        let output = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            rejectUrl(new Error(`Timed out waiting for bundled server. Output:\n${output}`));
          }
        }, 12_000);

        child = spawn(
          process.execPath,
          [
            bundledCli,
            "--no-scan",
            "--port",
            "0",
            "--no-browser",
            "--web-dist",
            join(resourcesDir, "web"),
            "--skills-dir",
            join(resourcesDir, "skills")
          ],
          {
            cwd: tempHome,
            env: {
              PATH: process.env.PATH ?? "",
              HOME: tempHome,
              USERPROFILE: tempHome,
              APPDATA: tempHome,
              XDG_CONFIG_HOME: join(tempHome, ".config"),
              THOUGHT_TOUR_HOME: tempHome,
              THOUGHT_TOUR_INSTANCE_ID: "desktop-test-instance",
              THOUGHT_TOUR_EXIT_ON_STDIN_EOF: "1"
            },
            stdio: ["pipe", "pipe", "pipe"]
          }
        );

        const inspect = (chunk: Buffer) => {
          output += chunk.toString("utf8");
          const match = /ThoughtTour is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
          if (match && !settled) {
            settled = true;
            clearTimeout(timer);
            resolveUrl(match[1]);
          }
        };
        child.stdout?.on("data", inspect);
        child.stderr?.on("data", inspect);
        child.once("error", (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectUrl(err);
          }
        });
        child.once("exit", (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectUrl(new Error(`Bundled server exited early (${code}). Output:\n${output}`));
          }
        });
      });

      const healthRes = await fetch(`${url}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true, instanceId: "desktop-test-instance" });

      const htmlRes = await fetch(`${url}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('<div id="root">');

      const skillsRes = await fetch(`${url}/api/skills`);
      expect(skillsRes.status).toBe(200);
      const skillsData = (await skillsRes.json()) as { skills: unknown[] };
      expect(skillsData.skills.length).toBeGreaterThanOrEqual(4);

      const post = (path: string, body: object) => fetch(url + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
      const started = await post("/api/tasks/run", { task: "Inspect index.ts", mode: "local-guided", maxSteps: 1 });
      expect(started.status).toBe(202);
      const { session } = await started.json() as { session: { id: string } };
      await expect.poll(async () => {
        const state = await (await fetch(url + "/api/state")).json() as { session: { status: string } };
        return state.session.status;
      }, { timeout: 4_000 }).toBe("completed");

      const note = await post("/api/steps/0/notes", { content: "Persist before exit" });
      expect(note.status).toBe(200);
      const exited = once(child!, "exit", { signal: AbortSignal.timeout(4_000) });
      child!.stdin!.end();
      expect(await exited).toEqual([0, null]);
      const saved = JSON.parse(await readFile(join(tempHome, "sessions", session.id + ".json"), "utf8"));
      expect(saved.steps[0].pinnedNotes).toMatchObject([{ content: "Persist before exit" }]);
    } finally {
      if (child && child.exitCode === null) {
        await new Promise<void>((resolveExit) => {
          const killTimer = setTimeout(() => {
            child?.kill("SIGKILL");
            resolveExit();
          }, 2000);
          child?.once("exit", () => {
            clearTimeout(killTimer);
            resolveExit();
          });
          child?.kill("SIGTERM");
        });
      }
      await rm(tempHome, { recursive: true, force: true });
    }
  }, 15_000);
});
