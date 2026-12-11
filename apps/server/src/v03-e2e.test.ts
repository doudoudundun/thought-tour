import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditNarratorNote,
  buildInteractiveTourHtml,
  parseInteractiveTourHtml,
  type ServerWsEvent,
  type TourSession
} from "@thought-tour/shared";
import { startServer, type ThoughtTourServer } from "./server.js";

const roots: string[] = [];
const servers: ThoughtTourServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  while (sockets.length) {
    const ws = sockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (servers.length) {
    await servers.pop()!.close().catch(() => undefined);
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});

async function createSampleRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tt-v03-e2e-"));
  roots.push(root);
  await mkdir(join(root, "src", "ui"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });

  await writeFile(
    join(root, "src", "types.ts"),
    [
      "export interface AuthConfig {",
      "  issuer: string;",
      "  ttlSeconds: number;",
      "}",
      "export interface SessionToken {",
      "  subject: string;",
      "  expiresAt: number;",
      "}"
    ].join("\n"),
    "utf8"
  );

  await writeFile(
    join(root, "src", "service.ts"),
    [
      'import type { AuthConfig, SessionToken } from "./types.js";',
      "",
      "export class AuthService {",
      "  constructor(private readonly config: AuthConfig) {}",
      "  issueToken(subject: string): SessionToken {",
      "    return { subject, expiresAt: Date.now() + this.config.ttlSeconds * 1000 };",
      "  }",
      "  verifyToken(token: SessionToken): boolean {",
      "    return token.expiresAt > Date.now();",
      "  }",
      "}"
    ].join("\n"),
    "utf8"
  );

  await writeFile(
    join(root, "src", "index.ts"),
    [
      'import { AuthService } from "./service.js";',
      "",
      "export function bootstrapServer() {",
      '  const service = new AuthService({ issuer: "demo", ttlSeconds: 3600 });',
      '  return service.issueToken("admin");',
      "}"
    ].join("\n"),
    "utf8"
  );

  await writeFile(
    join(root, "src", "ui", "App.tsx"),
    [
      'import { bootstrapServer } from "../index.js";',
      "",
      "export function App() {",
      "  const token = bootstrapServer();",
      "  return token.subject;",
      "}"
    ].join("\n"),
    "utf8"
  );

  await writeFile(
    join(root, "tests", "service.test.ts"),
    'import { AuthService } from "../src/service.js";\nexport const testSvc = new AuthService({ issuer: "t", ttlSeconds: 10 });\n',
    "utf8"
  );

  await writeFile(join(root, ".env"), "API_SECRET=super-secret-value\n", "utf8");
  return root;
}

function connectWs(httpUrl: string): Promise<{
  ws: WebSocket;
  events: ServerWsEvent[];
  waitFor: <T extends ServerWsEvent["type"]>(
    type: T,
    predicate?: (event: Extract<ServerWsEvent, { type: T }>) => boolean,
    timeoutMs?: number
  ) => Promise<Extract<ServerWsEvent, { type: T }>>;
}> {
  return new Promise((resolve, reject) => {
    const wsUrl = httpUrl.replace(/^http/, "ws") + "/ws";
    const ws = new WebSocket(wsUrl);
    sockets.push(ws);
    const events: ServerWsEvent[] = [];
    const waiters: Array<{
      type: ServerWsEvent["type"];
      predicate?: (ev: ServerWsEvent) => boolean;
      resolve: (ev: ServerWsEvent) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    ws.on("message", (raw) => {
      const parsed = JSON.parse(String(raw)) as ServerWsEvent;
      events.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.type === parsed.type && (!w.predicate || w.predicate(parsed))) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    });

    ws.once("open", () => {
      resolve({
        ws,
        events,
        waitFor(type, predicate, timeoutMs = 5000) {
          const existing = events.find(
            (e): e is Extract<ServerWsEvent, { type: typeof type }> =>
              e.type === type && (!predicate || predicate(e as Extract<ServerWsEvent, { type: typeof type }>))
          );
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out waiting for WS event "${type}"`));
            }, timeoutMs);
            waiters.push({
              type,
              predicate: predicate as ((ev: ServerWsEvent) => boolean) | undefined,
              resolve: (ev) => res(ev as Extract<ServerWsEvent, { type: typeof type }>),
              timer
            });
          });
        }
      });
    });

    ws.once("error", reject);
  });
}

describe("v0.3.0 E2E workflows (onboarding tour, offline HTML review merge, live file hot-refresh)", () => {
  it("runs onboarding tour with passing audit, offline HTML review round-trip merge, and live CodeViewer file.changed hot-refresh", async () => {
    const repo = await createSampleRepo();
    const homeDir = await mkdtemp(join(tmpdir(), "tt-v03-home-"));
    roots.push(homeDir);
    const emptyHome = join(homeDir, "empty-agents");

    const srv = await startServer({
      repoRoot: repo,
      port: 0,
      configPath: join(homeDir, "config.json"),
      dshHome: emptyHome,
      claudeHome: emptyHome,
      codexHome: emptyHome,
      geminiHome: emptyHome
    });
    servers.push(srv);

    const client = await connectWs(srv.url);
    await client.waitFor("session.state");

    // 1. Zero-Prompt Repo Onboarding Tour via HTTP POST /api/tour/onboarding
    const onboardRes = await fetch(`${srv.url}/api/tour/onboarding`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maxSteps: 6 })
    });
    expect(onboardRes.status).toBe(200);
    const onboardBody = (await onboardRes.json()) as {
      session: TourSession;
      summary: { selectedFiles: number; coveredModules: string[] };
    };
    expect(onboardBody.session.sourceKind).toBe("onboarding-tour");
    expect(onboardBody.session.steps.length).toBeGreaterThanOrEqual(3);
    expect(onboardBody.session.steps.some((s) => s.primaryFile?.startsWith("tests/"))).toBe(false);

    for (const step of onboardBody.session.steps) {
      expect(step.narrator).toBeTruthy();
      const issues = auditNarratorNote(step.narrator!, step);
      expect(issues.filter((i) => i.severity === "high")).toEqual([]);
    }

    // Verify full-session audit gate on live server
    const auditRes = await fetch(`${srv.url}/api/session/audit`);
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { audit: { passed: boolean; highCount: number } };
    expect(auditBody.audit.passed).toBe(true);
    expect(auditBody.audit.highCount).toBe(0);

    // 2. Add one server-side review annotation with author attribution
    const createRevRes = await fetch(`${srv.url}/api/session/reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: "src/service.ts",
        startLine: 5,
        endLine: 7,
        kind: "risk",
        comment: "需要考虑时钟回拨场景",
        author: "alice",
        stepIndex: 0
      })
    });
    expect(createRevRes.status).toBe(200);
    const createdRev = (await createRevRes.json()) as {
      annotation: { id: string; author?: string };
      reviewAnnotations: Array<{ id: string }>;
    };
    expect(createdRev.annotation.author).toBe("alice");

    // 3. Export offline interactive HTML, validate inline JS syntax, simulate offline reviewer editing & saving HTML, and merge back!
    const currentSession = srv.state.session!;
    const exportedHtml = buildInteractiveTourHtml(currentSession, {
      graph: srv.state.graph,
      fileSnippets: new Map([["src/service.ts", "export class AuthService {}"]])
    });

    // Validate the embedded client script parses cleanly as valid JS
    const scriptMatches = [...exportedHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scriptMatches.length).toBe(1);
    expect(() => new Function(scriptMatches[0][1])).not.toThrow();

    // Simulate offline reviewer saving an updated `-reviewed.html` with a new annotation & toggling the existing one
    const parsedExport = parseInteractiveTourHtml(exportedHtml);
    expect(parsedExport.sourceSessionId).toBe(currentSession.id);
    const offlineAnnotatedHtml = buildInteractiveTourHtml(
      {
        ...currentSession,
        reviewAnnotations: [
          ...(currentSession.reviewAnnotations ?? []).map((r) =>
            r.id === createdRev.annotation.id ? { ...r, resolved: true } : r
          ),
          {
            id: "offline-reviewer-note-1",
            file: "src/types.ts",
            startLine: 2,
            endLine: 3,
            kind: "bug",
            comment: "ttlSeconds 应当限制正数范围",
            author: "bob",
            resolved: false,
            createdAt: "2026-12-11T12:00:00.000Z"
          }
        ]
      },
      { graph: srv.state.graph }
    );

    const reviewsWsPromise = client.waitFor(
      "session.reviews",
      (ev) => ev.reviewAnnotations.some((r) => r.id === "offline-reviewer-note-1"),
      4000
    );

    const mergeRes = await fetch(`${srv.url}/api/session/import-html`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: offlineAnnotatedHtml, filename: "onboard-reviewed.html" })
    });
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as {
      mergeMode: string;
      addedReviewsCount: number;
      updatedReviewsCount: number;
      session: TourSession;
    };
    expect(mergeBody.mergeMode).toBe("merged");
    expect(mergeBody.addedReviewsCount).toBe(1);
    expect(mergeBody.updatedReviewsCount).toBe(1);
    expect(mergeBody.session.id).toBe(currentSession.id);

    const wsRevEvent = await reviewsWsPromise;
    expect(wsRevEvent.reviewAnnotations).toHaveLength(2);
    expect(wsRevEvent.reviewAnnotations.find((r) => r.id === createdRev.annotation.id)?.resolved).toBe(true);
    expect(wsRevEvent.reviewAnnotations.find((r) => r.id === "offline-reviewer-note-1")?.author).toBe("bob");

    // Secret guard stays intact
    const secretFileRes = await fetch(`${srv.url}/api/file?relPath=${encodeURIComponent(".env")}`);
    expect(secretFileRes.status).toBe(403);

    // 4. Live CodeViewer Single-File Watch + Hot-Refresh
    const readSvc = await fetch(`${srv.url}/api/file?relPath=${encodeURIComponent("src/service.ts")}`);
    expect(readSvc.status).toBe(200);
    // Neighbor prefetch must NOT hijack the active file watcher on src/service.ts
    const prefetchTypes = await fetch(
      `${srv.url}/api/file?relPath=${encodeURIComponent("src/types.ts")}&prefetch=1`
    );
    expect(prefetchTypes.status).toBe(200);

    const fileChangedPromise = client.waitFor(
      "file.changed",
      (ev) => ev.relPath === "src/service.ts",
      5000
    );

    // External editor saves src/service.ts on disk
    await writeFile(
      join(repo, "src", "service.ts"),
      [
        'import type { AuthConfig, SessionToken } from "./types.js";',
        "",
        "export class AuthService {",
        "  constructor(private readonly config: AuthConfig) {}",
        "  issueToken(subject: string): SessionToken {",
        "    return { subject, expiresAt: Date.now() + this.config.ttlSeconds * 1000 };",
        "  }",
        "  verifyToken(token: SessionToken): boolean {",
        "    return token.expiresAt > Date.now();",
        "  }",
        "  refreshToken(token: SessionToken): SessionToken {",
        "    return this.issueToken(token.subject);",
        "  }",
        "}"
      ].join("\n"),
      "utf8"
    );

    const changedEv = await fileChangedPromise;
    expect(changedEv.relPath).toBe("src/service.ts");

    const reloaded = (await (
      await fetch(`${srv.url}/api/file?relPath=${encodeURIComponent("src/service.ts")}`)
    ).json()) as { content: string };
    expect(reloaded.content).toContain("refreshToken");

    // 5. Verify review batch resolve & narrate-cancel endpoints cleanly
    const resolveBatchRes = await fetch(`${srv.url}/api/session/reviews/resolve-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["offline-reviewer-note-1"], resolved: true })
    });
    expect(resolveBatchRes.status).toBe(200);
    const resolveBatchBody = (await resolveBatchRes.json()) as {
      updatedCount: number;
      reviewAnnotations: Array<{ id: string; resolved?: boolean }>;
    };
    expect(resolveBatchBody.updatedCount).toBe(1);
    expect(resolveBatchBody.reviewAnnotations.find((r) => r.id === "offline-reviewer-note-1")?.resolved).toBe(true);

    const cancelNarRes = await fetch(`${srv.url}/api/steps/narrate-cancel`, { method: "POST" });
    expect(cancelNarRes.status).toBe(200);
    const cancelNarBody = (await cancelNarRes.json()) as { ok: boolean; resetCount: number };
    expect(cancelNarBody.ok).toBe(true);
  }, 25_000);
});
