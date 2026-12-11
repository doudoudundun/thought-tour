import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseInteractiveTourHtml } from "@thought-tour/shared";
import { prepareCliStartupSession, runHeadlessExport } from "./cli-commands.js";
import { parseCli } from "./cli-options.js";
import { startServer, type ThoughtTourServer } from "./server.js";

const roots: string[] = [];
const servers: ThoughtTourServer[] = [];

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.close().catch(() => undefined);
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});

async function createGitFixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".cli-fixture-"));
  roots.push(root);
  const runGit = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });

  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(
    join(root, "src/types.ts"),
    "export interface Config { timeout: number; }\n",
    "utf8"
  );
  await writeFile(
    join(root, "src/engine.ts"),
    'import type { Config } from "./types.js";\nexport function runEngine(c: Config) { return c.timeout; }\n',
    "utf8"
  );
  runGit(["init"]);
  runGit(["add", "."]);
  runGit(["commit", "-m", "initial commit"]);

  await writeFile(
    join(root, "src/types.ts"),
    "export interface Config { timeout: number; retries: number; }\n",
    "utf8"
  );
  await writeFile(
    join(root, "src/engine.ts"),
    'import type { Config } from "./types.js";\nexport function runEngine(c: Config) { return c.timeout + c.retries; }\n',
    "utf8"
  );
  runGit(["add", "."]);
  runGit(["commit", "-m", "add retries"]);

  // Uncommitted working tree change
  await writeFile(
    join(root, "src/engine.ts"),
    'import type { Config } from "./types.js";\nexport function runEngine(c: Config) { return Math.max(1, c.timeout + c.retries); }\n',
    "utf8"
  );
  return root;
}

describe("CLI options & one-step diff / headless export / dynamic HTML import workflows", () => {
  it("parses open, diff, export, and import subcommands safely", () => {
    expect(parseCli(["diff", "HEAD~1..HEAD", "--no-browser"], {})).toMatchObject({
      command: "diff",
      diffScope: "ref",
      diffRef: "HEAD~1..HEAD",
      browser: false
    });

    expect(
      parseCli(["export", "--diff", "main..HEAD", "-o", "out/review.html", "--theme", "light", "--json"], {})
    ).toMatchObject({
      command: "export",
      diffScope: "ref",
      diffRef: "main..HEAD",
      theme: "light",
      browser: false,
      jsonOutput: true
    });

    expect(parseCli(["import", "walkthrough.html", ".", "--no-browser"], {})).toMatchObject({
      command: "import",
      browser: false
    });

    expect(() => parseCli(["diff", "--ref", "--exec=evil"], {})).toThrow();
    expect(() => parseCli(["export", "--session", "latest", "--diff", "HEAD~1..HEAD"], {})).toThrow();
  });

  it("exports an offline interactive HTML headlessly from Git diff and round-trips it into a live dynamic session", async () => {
    const repo = await createGitFixture();
    const externalDir = await mkdtemp(join(import.meta.dirname, ".cli-out-"));
    roots.push(externalDir);
    const outHtml = join(externalDir, "review-output.html");
    const homeDir = join(externalDir, ".tt-home");
    const emptyHome = join(externalDir, ".empty-agent-home");

    const exported = await runHeadlessExport(
      parseCli(["export", "--diff", "HEAD~1..HEAD", "--repo", repo, "-o", outHtml, "--home", homeDir], {})
    );

    expect(exported.mode).toBe("diff");
    expect(exported.outputPath).toBe(outHtml);
    expect(exported.stepCount).toBe(2);
    expect(exported.bytes).toBeGreaterThan(2000);

    const html = await readFile(outHtml, "utf8");
    const parsed = parseInteractiveTourHtml(html);
    // Topological order places src/types.ts before src/engine.ts
    expect(parsed.steps[0].primaryFile).toBe("src/types.ts");
    expect(parsed.steps[1].primaryFile).toBe("src/engine.ts");
    expect(parsed.steps[0].editDiff?.totalAdditions).toBeGreaterThan(0);

    // Now test `thought-tour import <tour.html>` hydration into a live server
    const importOpts = parseCli(["import", outHtml, repo, "--port", "0", "--no-browser", "--home", homeDir], {});
    const service = await startServer({
      ...importOpts,
      dshHome: emptyHome,
      claudeHome: emptyHome,
      codexHome: emptyHome,
      geminiHome: emptyHome
    });
    servers.push(service);

    const startup = await prepareCliStartupSession(service, importOpts);
    expect(startup?.sessionId).toBeTruthy();
    expect(service.state.session?.sourceKind).toBe("html-import");
    expect(service.state.session?.steps).toHaveLength(2);
    expect(service.state.session?.steps[0].primaryFile).toBe("src/types.ts");
    // Dynamic hydration: live CodeGraph blast radius populated on imported step!
    expect(service.state.session?.steps[0].blastRadiusFiles).toContain("src/engine.ts");

    // Verify `thought-tour diff` live startup on worktree changes
    const diffOpts = parseCli(["diff", repo, "--port", "0", "--no-browser", "--home", homeDir], {});
    const diffStartup = await prepareCliStartupSession(service, diffOpts);
    expect(diffStartup?.summary).toContain("Git/PR");
    expect(service.state.session?.sourceKind).toBe("git-diff");
    expect(service.state.session?.steps[0].primaryFile).toBe("src/engine.ts");
  }, 20_000);

  it("imports static HTML via HTTP POST /api/session/import-html, falls back to embedded snapshot when local file is absent, and redacts secrets", async () => {
    const repo = await createGitFixture();
    const outHtml = join(repo, "shareable.html");
    const emptyHome = join(repo, ".empty-agent-home");
    await runHeadlessExport(
      parseCli(["export", "--diff", "HEAD~1..HEAD", "--repo", repo, "-o", outHtml], {})
    );
    const html = await readFile(outHtml, "utf8");

    // Start a server WITHOUT scanning `repo` so local files don't exist in workspace
    const emptyServer = await startServer({
      port: 0,
      configPath: join(repo, ".tt-empty", "config.json"),
      dshHome: emptyHome,
      claudeHome: emptyHome,
      codexHome: emptyHome,
      geminiHome: emptyHome
    });
    servers.push(emptyServer);

    const importRes = await fetch(`${emptyServer.url}/api/session/import-html`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html, filename: "shareable.html" })
    });
    expect(importRes.status).toBe(200);
    const body = (await importRes.json()) as {
      session: { id: string; sourceKind: string; steps: Array<{ primaryFile?: string }> };
      workspaceMatch: { matchedFiles: string[]; missingFiles: string[]; totalFiles: number };
    };
    expect(body.session.sourceKind).toBe("html-import");
    expect(body.workspaceMatch.totalFiles).toBe(2);
    expect(body.workspaceMatch.matchedFiles).toHaveLength(0);

    // Even with no workspace open, GET /api/file serves the embedded snapshot for non-secret files!
    const snapRes = await fetch(`${emptyServer.url}/api/file?relPath=${encodeURIComponent("src/types.ts")}`);
    expect(snapRes.status).toBe(200);
    const snapFile = (await snapRes.json()) as { relPath: string; content: string };
    expect(snapFile.relPath).toBe("src/types.ts");
    expect(snapFile.content).toContain("retries");

    // Secret paths are STILL strictly blocked with 403!
    const secretRes = await fetch(`${emptyServer.url}/api/file?relPath=${encodeURIComponent(".env")}`);
    expect(secretRes.status).toBe(403);
  }, 20_000);

  it("saves exported HTML via POST /api/export/save-html using user-confirmed save path", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".save-html-fixture-"));
    roots.push(root);
    const chosen = join(root, "picked-tour.html");

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      pickSaveFile: async () => ({ path: chosen, canceled: false })
    });
    servers.push(srv);

    const res = await fetch(`${srv.url}/api/export/save-html`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: "<!DOCTYPE html><html></html>", filename: "demo.html" })
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { savedPath: string; canceled: boolean };
    expect(payload.canceled).toBe(false);
    expect(payload.savedPath).toBe(chosen);
    expect(await readFile(chosen, "utf8")).toBe("<!DOCTYPE html><html></html>");
  });
});
