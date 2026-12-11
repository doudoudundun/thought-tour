import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ReleaseCheckResponse,
  ReviewAnnotation,
  ServerWsEvent,
  SessionSearchResponse,
  SymbolCallHierarchy,
  TourSession
} from "@thought-tour/shared";
import { startServer, type ThoughtTourServer } from "./server.js";
import {
  checkLatestRelease,
  isNewerSemver,
  resetReleaseCheckCache
} from "./release-check.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "ThoughtTour Test",
      GIT_AUTHOR_EMAIL: "test@thought-tour.local",
      GIT_COMMITTER_NAME: "ThoughtTour Test",
      GIT_COMMITTER_EMAIL: "test@thought-tour.local"
    }
  });
  return stdout.trim();
}

describe("new roadmap endpoints & services", () => {
  let root: string;
  let repo: string;
  let configPath: string;
  let dshHome: string;
  let webDist: string;
  let app: ThoughtTourServer;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    resetReleaseCheckCache();
    root = await mkdtemp(join(import.meta.dirname, ".newfeat-"));
    repo = join(root, "repo");
    configPath = join(root, "config/config.json");
    dshHome = join(root, "dsh");
    webDist = join(root, "web");
    await Promise.all([
      mkdir(join(repo, "src"), { recursive: true }),
      mkdir(join(repo, "tests"), { recursive: true }),
      mkdir(dshHome, { recursive: true }),
      mkdir(webDist, { recursive: true })
    ]);

    // TypeScript + Rust fixture with cross-file symbol calls
    await writeFile(
      join(repo, "src/types.ts"),
      "export interface Config {\n  retries: number;\n}\n"
    );
    await writeFile(
      join(repo, "src/core.ts"),
      'import type { Config } from "./types.js";\nexport function runCore(cfg: Config) {\n  return cfg.retries + 1;\n}\n'
    );
    await writeFile(
      join(repo, "src/entry.ts"),
      'import { runCore } from "./core.js";\nexport function main() {\n  return runCore({ retries: 2 });\n}\n'
    );
    await writeFile(
      join(repo, "tests/core.test.ts"),
      'import { runCore } from "../src/core.js";\nexport const ok = runCore({ retries: 1 });\n'
    );
    await writeFile(
      join(repo, "Cargo.toml"),
      '[package]\nname = "demo_crate"\nversion = "0.1.0"\n'
    );
    await writeFile(
      join(repo, "src/util.rs"),
      "pub fn compute_score(x: i32) -> i32 {\n    x * 2\n}\n"
    );
    await writeFile(
      join(repo, "src/lib.rs"),
      "pub mod util;\nuse crate::util::compute_score;\n\npub fn evaluate(v: i32) -> i32 {\n    compute_score(v)\n}\n"
    );
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Test</main>");

    app = await startServer({ port: 0, configPath, dshHome, webDist });
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => undefined);
    resetReleaseCheckCache();
    vi.restoreAllMocks();
  });

  async function scanWorkspace(): Promise<void> {
    const res = await fetch(`${app.url}/api/workspace/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: repo })
    });
    expect(res.status).toBe(200);
  }

  async function initGitRepo(): Promise<void> {
    await git(repo, "init");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "initial commit");
  }

  it("computes cross-file call hierarchy for TS and Rust and enforces 403 secret guards", async () => {
    await scanWorkspace();

    const tsRes = await fetch(
      `${app.url}/api/graph/call-hierarchy?file=${encodeURIComponent("src/core.ts")}&symbol=runCore&depth=2`
    );
    expect(tsRes.status).toBe(200);
    const tsHierarchy = (await tsRes.json()) as SymbolCallHierarchy;
    expect(tsHierarchy.target.symbol).toBe("runCore");
    expect(tsHierarchy.incoming.some((n) => n.file === "src/entry.ts" && n.symbol === "main")).toBe(true);

    const rsRes = await fetch(
      `${app.url}/api/graph/call-hierarchy?file=${encodeURIComponent("src/util.rs")}&symbol=compute_score&depth=2`
    );
    expect(rsRes.status).toBe(200);
    const rsHierarchy = (await rsRes.json()) as SymbolCallHierarchy;
    expect(rsHierarchy.incoming.some((n) => n.file === "src/lib.rs" && n.symbol === "evaluate")).toBe(true);

    // Security guard: secret file and parent traversal must return 403
    const envRes = await fetch(`${app.url}/api/graph/call-hierarchy?file=.env&symbol=SECRET`);
    expect(envRes.status).toBe(403);
    const escapeRes = await fetch(`${app.url}/api/graph/call-hierarchy?file=../outside.ts&symbol=foo`);
    expect(escapeRes.status).toBe(403);
  });

  it("generates a topological Git diff walkthrough session via POST /api/tour/git-diff", async () => {
    await initGitRepo();
    await writeFile(
      join(repo, "src/types.ts"),
      "export interface Config {\n  retries: number;\n  timeoutMs?: number;\n}\n"
    );
    await writeFile(
      join(repo, "src/core.ts"),
      'import type { Config } from "./types.js";\nexport function runCore(cfg: Config) {\n  return cfg.retries + (cfg.timeoutMs ? 2 : 1);\n}\n'
    );
    await writeFile(
      join(repo, "src/entry.ts"),
      'import { runCore } from "./core.js";\nexport function main() {\n  return runCore({ retries: 3, timeoutMs: 500 });\n}\n'
    );
    await writeFile(
      join(repo, "tests/core.test.ts"),
      'import { runCore } from "../src/core.js";\nexport const ok = runCore({ retries: 3 });\n'
    );

    await scanWorkspace();

    const res = await fetch(`${app.url}/api/tour/git-diff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "worktree" })
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      session: TourSession;
      summary: { totalFiles: number; layerCounts: Record<string, number> };
    };
    expect(data.session.sourceKind).toBe("git-diff");
    expect(data.session.steps.length).toBe(4);
    expect(data.summary.totalFiles).toBe(4);

    // Contract (types.ts) -> core (core.ts) -> entry (entry.ts) -> test (core.test.ts)
    const filesOrder = data.session.steps.map((s) => s.primaryFile);
    expect(filesOrder.indexOf("src/types.ts")).toBeLessThan(filesOrder.indexOf("src/core.ts"));
    expect(filesOrder.indexOf("src/core.ts")).toBeLessThan(filesOrder.indexOf("src/entry.ts"));
    expect(filesOrder.indexOf("src/entry.ts")).toBeLessThan(filesOrder.indexOf("tests/core.test.ts"));
    expect(data.session.steps.every((s) => Boolean(s.editDiff?.files.length))).toBe(true);
    expect(data.session.dossier?.phases.length).toBeGreaterThan(0);
  });

  it("supports Review Annotation CRUD, WS broadcast, redaction, 403 guard, and cross-session full-text search", async () => {
    await initGitRepo();
    await writeFile(
      join(repo, "src/core.ts"),
      'import type { Config } from "./types.js";\nexport function runCore(cfg: Config) {\n  return cfg.retries + 42;\n}\n'
    );
    await scanWorkspace();

    // Create an active session via git-diff tour
    const tourRes = await fetch(`${app.url}/api/tour/git-diff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "worktree", title: "Core Retry Review Tour" })
    });
    expect(tourRes.status).toBe(200);
    const { session } = (await tourRes.json()) as { session: TourSession };

    // Connect a WS client to observe session.reviews events
    const ws = new WebSocket(`${app.url.replace(/^http/, "ws")}/ws`);
    sockets.push(ws);
    const events: ServerWsEvent[] = [];
    ws.on("message", (msg) => events.push(JSON.parse(msg.toString()) as ServerWsEvent));
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "client.hello", role: "web" }));
    await new Promise((r) => setTimeout(r, 40));

    // 403 guard on secret file path
    const forbiddenRes = await fetch(`${app.url}/api/session/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: ".env",
        startLine: 1,
        endLine: 1,
        kind: "bug",
        comment: "should reject"
      })
    });
    expect(forbiddenRes.status).toBe(403);

    // Register a synthetic secret in SecretVault via config update to verify redaction on review annotations
    const SYNTHETIC_SECRET = "test-review-secret-token-99887766";
    const cfgRes = await fetch(`${app.url}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actor: { apiKey: SYNTHETIC_SECRET }
      })
    });
    expect(cfgRes.status).toBe(200);

    // Create annotation containing the configured secret to verify redaction before storage
    const createRes = await fetch(`${app.url}/api/session/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: "src/core.ts",
        startLine: 2,
        endLine: 4,
        kind: "risk",
        comment: `Magic constant +42 needs justification; token ${SYNTHETIC_SECRET} must not leak`,
        codeSnippet: `return cfg.retries + 42; // ${SYNTHETIC_SECRET}`,
        stepIndex: 0
      })
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      annotation: ReviewAnnotation;
      reviewAnnotations: ReviewAnnotation[];
    };
    expect(created.reviewAnnotations).toHaveLength(1);
    expect(created.annotation.comment).not.toContain(SYNTHETIC_SECRET);
    expect(created.annotation.comment).toContain("[redacted]");
    expect(created.annotation.codeSnippet).not.toContain(SYNTHETIC_SECRET);
    expect(created.annotation.comment).toContain("Magic constant +42");

    // Wait briefly for WS event & disk persistence flush
    await new Promise((r) => setTimeout(r, 80));
    expect(events.some((e) => e.type === "session.reviews")).toBe(true);

    // Flush persistence by saving or waiting; let's force-search via GET /api/sessions/search
    // First toggle resolved
    const toggleRes = await fetch(
      `${app.url}/api/session/reviews/${encodeURIComponent(created.annotation.id)}/toggle`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolved: true })
      }
    );
    expect(toggleRes.status).toBe(200);
    const toggled = (await toggleRes.json()) as { reviewAnnotations: ReviewAnnotation[] };
    expect(toggled.reviewAnnotations[0]?.resolved).toBe(true);

    // Wait for debounced session history save so the search index picks up the review annotation
    await new Promise((r) => setTimeout(r, 700));

    // Search by review comment keyword
    const searchReviewRes = await fetch(
      `${app.url}/api/sessions/search?q=${encodeURIComponent("Magic constant")}`
    );
    expect(searchReviewRes.status).toBe(200);
    const searchReview = (await searchReviewRes.json()) as SessionSearchResponse;
    expect(searchReview.hits.some((h) => h.session.id === session.id)).toBe(true);
    const hit = searchReview.hits.find((h) => h.session.id === session.id);
    expect(hit?.matches.some((m) => m.field === "review")).toBe(true);

    // Search by file path
    const searchFileRes = await fetch(
      `${app.url}/api/sessions/search?q=${encodeURIComponent("src/core.ts")}`
    );
    const searchFile = (await searchFileRes.json()) as SessionSearchResponse;
    expect(searchFile.hits.some((h) => h.session.id === session.id)).toBe(true);

    // Delete annotation
    const deleteRes = await fetch(
      `${app.url}/api/session/reviews/${encodeURIComponent(created.annotation.id)}`,
      { method: "DELETE" }
    );
    expect(deleteRes.status).toBe(200);
    const deleted = (await deleteRes.json()) as { reviewAnnotations: ReviewAnnotation[] };
    expect(deleted.reviewAnnotations).toHaveLength(0);
  }, 20_000);

  it("checks semver comparison and release-check behavior safely", async () => {
    expect(isNewerSemver("0.2.0", "0.1.0")).toBe(true);
    expect(isNewerSemver("v1.0.0", "0.9.9")).toBe(true);
    expect(isNewerSemver("0.1.0", "0.1.0")).toBe(false);
    expect(isNewerSemver("0.1.0", "0.1.0-rc.1")).toBe(true);
    expect(isNewerSemver("0.1.0-rc.1", "0.1.0")).toBe(false);
    expect(isNewerSemver("invalid", "0.1.0")).toBe(false);

    // Test endpoint under VITEST returns hasUpdate: false without network call
    const endpointRes = await fetch(`${app.url}/api/meta/update`);
    expect(endpointRes.status).toBe(200);
    const endpointData = (await endpointRes.json()) as ReleaseCheckResponse;
    expect(endpointData.hasUpdate).toBe(false);
    expect(endpointData.currentVersion).toMatch(/^\d+\.\d+\.\d+/);

    // Mocked fetcher returning newer stable release
    const newer = await checkLatestRelease({
      force: true,
      fetcher: (async () =>
        new Response(
          JSON.stringify({
            tag_name: "v9.9.9",
            html_url: "https://github.com/doudoudundun/thought-tour/releases/tag/v9.9.9",
            published_at: "2026-12-11T00:00:00Z",
            draft: false,
            prerelease: false
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch
    });
    expect(newer.hasUpdate).toBe(true);
    expect(newer.latestVersion).toBe("9.9.9");
    expect(newer.releaseUrl).toBe("https://github.com/doudoudundun/thought-tour/releases/tag/v9.9.9");

    // Mocked fetcher returning network failure degrades gracefully
    const offline = await checkLatestRelease({
      force: true,
      fetcher: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch
    });
    expect(offline.hasUpdate).toBe(false);
  });
});
