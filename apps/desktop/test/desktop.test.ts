import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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

  it("boots the bundled Tauri server resource (cli.cjs) and serves health, web UI, and skills", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "thought-tour-tauri-res-"));
    let child: ReturnType<typeof spawn> | undefined;

    try {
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
              XDG_CONFIG_HOME: join(tempHome, ".config")
            },
            stdio: ["ignore", "pipe", "pipe"]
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
      expect(await healthRes.json()).toEqual({ ok: true });

      const htmlRes = await fetch(`${url}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('<div id="root">');

      const skillsRes = await fetch(`${url}/api/skills`);
      expect(skillsRes.status).toBe(200);
      const skillsData = (await skillsRes.json()) as { skills: unknown[] };
      expect(skillsData.skills.length).toBeGreaterThanOrEqual(4);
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
