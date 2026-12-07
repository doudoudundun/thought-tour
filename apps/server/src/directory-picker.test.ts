import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browseLocalDirectory,
  buildMacPickerScript,
  buildWindowsPickerScript,
  DirectoryPickerError,
  encodePowerShellCommand,
  parseWindowsPickerOutput,
  PICKER_CANCELLED_MARKER,
  PICKER_RESULT_PREFIX,
  PICKER_UNSUPPORTED_PREFIX,
  resetPickerDesktopCacheForTests,
  type PickDirectoryOptions
} from "./directory-picker.js";
import { startServer, type ThoughtTourServer } from "./server.js";

describe("directory-picker", () => {
  const tempRoots: string[] = [];
  const servers: ThoughtTourServer[] = [];

  afterEach(async () => {
    resetPickerDesktopCacheForTests();
    for (const app of servers.splice(0)) {
      await app.close();
    }
    vi.restoreAllMocks();
    await Promise.all(
      tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
    );
  });

  async function createFixtureEnv() {
    const root = await mkdtemp(join(import.meta.dirname, ".picker-fixture-"));
    tempRoots.push(root);
    const repo = join(root, "repo");
    const subDir = join(repo, "packages");
    const configPath = join(root, "config", "config.json");
    const dshHome = join(root, "dsh");
    const webDist = join(root, "web");
    await Promise.all([
      mkdir(subDir, { recursive: true }),
      mkdir(dshHome, { recursive: true }),
      mkdir(webDist, { recursive: true })
    ]);
    await writeFile(join(repo, "index.ts"), "export const ok = true;\n");
    await writeFile(join(webDist, "index.html"), "<!doctype html><div>fixture</div>");
    return { root, repo, subDir, configPath, dshHome, webDist };
  }

  it("parses ASCII and Unicode paths or cancellation from Windows picker output", () => {
    const asciiPath = String.raw`D:\projects\dev\thought-tour`;
    const asciiOut = `${PICKER_RESULT_PREFIX}${Buffer.from(asciiPath, "utf8").toString("base64")}\r\n`;
    expect(parseWindowsPickerOutput(asciiOut)).toEqual({ path: asciiPath, canceled: false });

    const unicodePath = String.raw`D:\项目代码\测试仓库`;
    const unicodeOut = `noise\n${PICKER_RESULT_PREFIX}${Buffer.from(unicodePath, "utf8").toString("base64")}\n`;
    expect(parseWindowsPickerOutput(unicodeOut)).toEqual({ path: unicodePath, canceled: false });

    expect(parseWindowsPickerOutput(`some log\r\n${PICKER_CANCELLED_MARKER}\r\n`)).toEqual({
      path: null,
      canceled: true
    });
    const desktopName = String.raw`WinSta0\exebox-test`;
    const unsupportedOut = `${PICKER_UNSUPPORTED_PREFIX}${Buffer.from(desktopName, "utf8").toString("base64")}\r\n`;
    expect(parseWindowsPickerOutput(unsupportedOut)).toEqual({
      path: null,
      canceled: false,
      unsupportedDesktop: desktopName
    });
    expect(parseWindowsPickerOutput("")).toBeNull();
    expect(parseWindowsPickerOutput("unexpected output")).toBeNull();
  });

  it("encodes Windows PowerShell script as UTF-16LE Base64 with COM, desktop and DPI markers", () => {
    const script = buildWindowsPickerScript();
    const encoded = encodePowerShellCommand(script);
    const roundTrip = Buffer.from(encoded, "base64").toString("utf16le");
    expect(roundTrip).toBe(script);
    expect(script).toContain("FOS_PICKFOLDERS");
    expect(script).toContain("SetProcessDpiAwarenessContext");
    expect(script).toContain("IsInteractiveUserDesktop");
    expect(script).toContain(PICKER_RESULT_PREFIX);
    expect(script).toContain(PICKER_CANCELLED_MARKER);
    expect(script).toContain(PICKER_UNSUPPORTED_PREFIX);
  });

  it("builds macOS AppleScript picker with foreground activate and cancel marker", () => {
    const script = buildMacPickerScript();
    expect(script).toContain("activate");
    expect(script).toContain("choose folder");
    expect(script).toContain(PICKER_CANCELLED_MARKER);
    expect(script).toContain("THOUGHT_TOUR_PICKER_INITIAL_DIR");
  });

  it("browseLocalDirectory lists subdirectories, detects repo hints, toggles hidden dirs, and validates path", async () => {
    const fixture = await createFixtureEnv();
    const nodeGitDir = join(fixture.root, "app-node");
    const hiddenDir = join(fixture.root, ".hidden-dir");
    const plainFile = join(fixture.root, "notes.txt");
    await Promise.all([
      mkdir(join(nodeGitDir, ".git"), { recursive: true }),
      mkdir(hiddenDir, { recursive: true })
    ]);
    await writeFile(join(nodeGitDir, "package.json"), '{"name":"app-node"}');
    await writeFile(plainFile, "not a directory");

    const listed = await browseLocalDirectory({ dir: fixture.root });
    const canonicalRoot = await realpath(fixture.root);
    expect(listed.currentDir).toBe(canonicalRoot);
    expect(listed.parentDir).toBeTruthy();
    expect(listed.roots.length).toBeGreaterThan(0);
    expect(listed.truncated).toBe(false);
    expect(listed.entries.map((item) => item.name)).toEqual(["app-node", "dsh", "repo", "web"]);
    expect(listed.entries.find((item) => item.name === "app-node")).toMatchObject({
      isGitRepo: true,
      projectKind: "node"
    });

    const withHidden = await browseLocalDirectory({ dir: fixture.root, showHidden: true });
    expect(withHidden.entries.some((item) => item.name === ".hidden-dir")).toBe(true);

    await expect(browseLocalDirectory({ dir: join(fixture.root, "does-not-exist") })).rejects.toMatchObject({
      statusCode: 400
    });
    await expect(browseLocalDirectory({ dir: plainFile })).rejects.toBeInstanceOf(DirectoryPickerError);
  });

  it("POST /api/workspace/pick returns picked path and resolves initialDir", async () => {
    const fixture = await createFixtureEnv();
    const calls: PickDirectoryOptions[] = [];
    const app = await startServer({
      port: 0,
      repoRoot: fixture.repo,
      configPath: fixture.configPath,
      dshHome: fixture.dshHome,
      webDist: fixture.webDist,
      pickDirectory: async (opts) => {
        calls.push(opts);
        return { path: fixture.subDir, canceled: false };
      }
    });
    servers.push(app);

    const res = await fetch(`${app.url}/api/workspace/pick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initialDir: join(fixture.subDir, "missing-child") })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: fixture.subDir, canceled: false });
    expect(calls).toHaveLength(1);
    expect(calls[0].initialDir).toBe(fixture.subDir);
    expect(calls[0].title).toBe("选择本地代码库目录");
  });

  it("POST /api/workspace/pick returns canceled result and maps concurrent & unsupported errors", async () => {
    const fixture = await createFixtureEnv();
    let resolvePending!: (value: { path: string | null; canceled: boolean }) => void;
    let mode: "cancel" | "hold" | "error501" = "cancel";

    const app = await startServer({
      port: 0,
      configPath: fixture.configPath,
      dshHome: fixture.dshHome,
      webDist: fixture.webDist,
      pickDirectory: async () => {
        if (mode === "cancel") return { path: null, canceled: true };
        if (mode === "error501") {
          throw new DirectoryPickerError("系统不支持文件夹弹窗", 501, "NON_INTERACTIVE_DESKTOP");
        }
        return await new Promise((resolve) => {
          resolvePending = resolve;
        });
      }
    });
    servers.push(app);

    const canceledRes = await fetch(`${app.url}/api/workspace/pick`, { method: "POST" });
    expect(canceledRes.status).toBe(200);
    expect(await canceledRes.json()).toEqual({ path: null, canceled: true });

    mode = "hold";
    const originalFetch = fetch(`${app.url}/api/workspace/pick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    // Wait for the first request to enter pickDirectory.
    await vi.waitFor(() => {
      expect(typeof resolvePending).toBe("function");
    });

    const conflictRes = await fetch(`${app.url}/api/workspace/pick`, { method: "POST" });
    expect(conflictRes.status).toBe(409);

    resolvePending({ path: fixture.repo, canceled: false });
    const firstDone = await originalFetch;
    expect(firstDone.status).toBe(200);
    expect(await firstDone.json()).toEqual({ path: fixture.repo, canceled: false });

    mode = "error501";
    const unsupportedRes = await fetch(`${app.url}/api/workspace/pick`, { method: "POST" });
    expect(unsupportedRes.status).toBe(501);
    expect(await unsupportedRes.json()).toEqual({
      error: "系统不支持文件夹弹窗",
      code: "NON_INTERACTIVE_DESKTOP"
    });
  });

  it("GET /api/workspace/browse returns directory entries and 400 on missing dir", async () => {
    const fixture = await createFixtureEnv();
    const pyDir = join(fixture.repo, "py-svc");
    await mkdir(pyDir, { recursive: true });
    await writeFile(join(pyDir, "pyproject.toml"), "[project]\nname = 'py-svc'\n");

    const app = await startServer({
      port: 0,
      repoRoot: fixture.repo,
      configPath: fixture.configPath,
      dshHome: fixture.dshHome,
      webDist: fixture.webDist
    });
    servers.push(app);

    const okRes = await fetch(`${app.url}/api/workspace/browse`);
    expect(okRes.status).toBe(200);
    const payload = (await okRes.json()) as {
      currentDir: string;
      entries: Array<{ name: string; projectKind?: string }>;
    };
    expect(payload.entries.find((e) => e.name === "py-svc")).toMatchObject({
      name: "py-svc",
      projectKind: "python"
    });

    const missingRes = await fetch(
      `${app.url}/api/workspace/browse?dir=${encodeURIComponent(join(fixture.repo, "missing"))}`
    );
    expect(missingRes.status).toBe(400);
  });

  it("aborts an in-flight pickDirectory signal when the server closes", async () => {
    const fixture = await createFixtureEnv();
    let capturedSignal: AbortSignal | undefined;
    let signalReady!: () => void;
    const pickedStarted = new Promise<void>((resolve) => {
      signalReady = resolve;
    });

    const app = await startServer({
      port: 0,
      configPath: fixture.configPath,
      dshHome: fixture.dshHome,
      webDist: fixture.webDist,
      pickDirectory: async (opts) => {
        capturedSignal = opts.signal;
        signalReady();
        return await new Promise((resolve) => {
          opts.signal?.addEventListener(
            "abort",
            () => resolve({ path: null, canceled: true }),
            { once: true }
          );
        });
      }
    });
    servers.push(app);

    const inflight = fetch(`${app.url}/api/workspace/pick`, { method: "POST" }).catch(() => null);
    await pickedStarted;
    expect(capturedSignal?.aborted).toBe(false);

    await app.close();
    expect(capturedSignal?.aborted).toBe(true);
    await inflight;
  });
});
