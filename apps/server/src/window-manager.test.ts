import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { ServerWsEvent, TourSession, TourStep } from "@thought-tour/shared";
import { GlobalNarrationSlotPool, NarrationScheduler } from "./narration-scheduler.js";
import { startServer, type ThoughtTourServer } from "./server.js";

const dirs: string[] = [];
const servers: ThoughtTourServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const sock of sockets.splice(0)) sock.terminate();
  for (const srv of servers.splice(0)) await srv.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function makeRepo(root: string, name: string, body: string): Promise<string> {
  const repo = join(root, name);
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(join(repo, "src", "index.ts"), body);
  return repo;
}

async function connectWs(baseUrl: string, windowId?: string): Promise<{
  ws: WebSocket;
  events: ServerWsEvent[];
  closed: Promise<{ code: number; reason: string }>;
}> {
  const wsUrl = baseUrl.replace("http://", "ws://") + "/ws" + (windowId ? `?win=${encodeURIComponent(windowId)}` : "");
  const ws = new WebSocket(wsUrl);
  sockets.push(ws);
  const events: ServerWsEvent[] = [];
  let resolveClose!: (info: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClose = resolve;
  });
  ws.on("message", (raw) => {
    events.push(JSON.parse(raw.toString()) as ServerWsEvent);
  });
  ws.on("close", (code, reason) => {
    resolveClose({ code, reason: reason.toString() });
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { ws, events, closed };
}

function sampleStep(index: number, file: string): TourStep {
  return {
    id: `step-${index}`,
    index,
    timestamp: new Date(Date.now() + index * 1000).toISOString(),
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolArgs: { path: file },
    toolSummary: `Read ${file}`,
    toolOutputPreview: "1: export const value = 1;",
    primaryFile: file,
    targetFiles: [file],
    rawReasoning: "",
    blastRadiusFiles: [],
    narrator: {
      title: `Inspect ${file}`,
      why: "Inspect entry file",
      whatFound: "Found exported constant",
      pitfalls: [],
      status: "ready",
      source: "heuristic"
    }
  };
}

async function jsonRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; windowId?: string; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options.windowId) headers["X-ThoughtTour-Window"] = options.windowId;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const resp = await fetch(baseUrl + path, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: resp.status, data };
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Multi-window workspace isolation and single-owner session locks", () => {
  it("isolates repos, sessions, and WebSocket events across windows while broadcasting config and window list updates", async () => {
    const root = await makeTempDir("tt-multiwin-");
    const repoA = await makeRepo(root, "alpha", "export const alpha = 1;\n");
    const repoB = await makeRepo(root, "beta", "export const beta = 2;\n");
    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome: join(root, "empty-dsh"),
      repoRoot: repoA
    });
    servers.push(srv);

    const created = await jsonRequest(srv.url, "/api/windows", {
      body: { repoRoot: repoB }
    });
    expect(created.status).toBe(200);
    expect(created.data.reusedExisting).toBe(false);
    const winBId = (created.data.window as { id: string }).id;
    expect(winBId).toMatch(/^w-/);

    const wsA = await connectWs(srv.url, "default");
    const wsB = await connectWs(srv.url, winBId);
    wsA.ws.send(JSON.stringify({ type: "client.hello", role: "web" }));
    wsB.ws.send(JSON.stringify({ type: "client.hello", role: "web" }));

    await waitFor(() =>
      wsA.events.some((e) => e.type === "session.state") &&
      wsB.events.some((e) => e.type === "session.state")
    );

    const stateA = await jsonRequest(srv.url, "/api/state", { windowId: "default" });
    const stateB = await jsonRequest(srv.url, "/api/state", { windowId: winBId });
    expect((stateA.data.graph as { repoName: string }).repoName).toBe("alpha");
    expect((stateB.data.graph as { repoName: string }).repoName).toBe("beta");
    expect(stateA.data.windowId).toBe("default");
    expect(stateB.data.windowId).toBe(winBId);
    expect((stateA.data.windows as unknown[]).length).toBe(2);

    // Selecting a step or creating a session in window A must NOT leak into window B's WS stream.
    const sessionA = await srv.state.newSession(
      { title: "Alpha Tour", task: "Inspect alpha", repoRoot: repoA, sourceKind: "local-guided", status: "completed" },
      [sampleStep(0, "src/index.ts")]
    );
    await waitFor(() => wsA.events.some((e) => e.type === "session.state" && e.session?.id === sessionA.id));
    await new Promise((r) => setTimeout(r, 80));
    expect(wsB.events.some((e) => e.type === "session.state" && e.session?.id === sessionA.id)).toBe(false);

    // Updating shared config from window A must broadcast config.updated to window B too.
    const updatedCfg = await jsonRequest(srv.url, "/api/config", {
      windowId: "default",
      body: { narrator: { language: "en" } }
    });
    expect(updatedCfg.status).toBe(200);
    await waitFor(() =>
      wsB.events.some((e) => e.type === "config.updated" && e.config.narrator.language === "en")
    );
  });

  it("forbids opening the same saved session in two windows and redirects to the owning window", async () => {
    const root = await makeTempDir("tt-session-lock-");
    const repoA = await makeRepo(root, "repo-a", "export const a = 1;\n");
    const repoB = await makeRepo(root, "repo-b", "export const b = 2;\n");
    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome: join(root, "empty-dsh"),
      repoRoot: repoA
    });
    servers.push(srv);

    const saved = await srv.state.newSession(
      { title: "Pinned History Session", task: "Inspect repo-a", repoRoot: repoA, sourceKind: "local-guided", status: "completed" },
      [sampleStep(0, "src/index.ts")]
    );
    await srv.state.flushSession();

    // Open a second window on repoB
    const winBRes = await jsonRequest(srv.url, "/api/windows", { body: { repoRoot: repoB } });
    const winBId = (winBRes.data.window as { id: string }).id;

    // GET /api/sessions annotates openInWindowId = "default"
    const listRes = await jsonRequest(srv.url, "/api/sessions", { windowId: winBId });
    expect(listRes.status).toBe(200);
    const sessions = listRes.data.sessions as Array<{ id: string; openInWindowId?: string }>;
    expect(sessions.find((s) => s.id === saved.id)?.openInWindowId).toBe("default");

    // Trying to load the same session in window B must fail with 409 SESSION_ALREADY_OPEN pointing to "default"
    const loadConflict = await jsonRequest(srv.url, `/api/sessions/${saved.id}/load`, {
      method: "POST",
      windowId: winBId,
      body: { sync: false }
    });
    expect(loadConflict.status).toBe(409);
    expect(loadConflict.data.code).toBe("SESSION_ALREADY_OPEN");
    expect(loadConflict.data.windowId).toBe("default");
    expect(loadConflict.data.sessionId).toBe(saved.id);

    // Window B's repo/session must remain completely untouched
    const stateBAfter = await jsonRequest(srv.url, "/api/state", { windowId: winBId });
    expect((stateBAfter.data.graph as { repoName: string }).repoName).toBe("repo-b");
    expect(stateBAfter.data.session).toBeNull();

    // POST /api/windows with { sessionId } reuses existing window instead of creating a duplicate
    const openNewRes = await jsonRequest(srv.url, "/api/windows", {
      body: { sessionId: saved.id }
    });
    expect(openNewRes.status).toBe(200);
    expect(openNewRes.data.reusedExisting).toBe(true);
    expect((openNewRes.data.window as { id: string }).id).toBe("default");
    expect((openNewRes.data.windows as unknown[]).length).toBe(2);

    // Deleting a session currently open in another window is blocked with 409
    const delConflict = await jsonRequest(srv.url, `/api/sessions/${saved.id}`, {
      method: "DELETE",
      windowId: winBId
    });
    expect(delConflict.status).toBe(409);
    expect(delConflict.data.code).toBe("SESSION_ALREADY_OPEN");

    // Once default window clears the session, window B can load it cleanly
    const clearRes = await jsonRequest(srv.url, "/api/session/clear", { method: "POST", windowId: "default" });
    expect(clearRes.status).toBe(200);
    const loadNow = await jsonRequest(srv.url, `/api/sessions/${saved.id}/load`, {
      method: "POST",
      windowId: winBId,
      body: { sync: false }
    });
    expect(loadNow.status).toBe(200);
    expect((loadNow.data.session as { id: string }).id).toBe(saved.id);
  });

  it("blocks duplicate external agent log imports across windows and supports openInNewWindow", async () => {
    const root = await makeTempDir("tt-log-lock-");
    const repo = await makeRepo(root, "proj", "export const x = 42;\n");
    const dshHome = join(root, "dsh-home");
    const logDir = join(dshHome, "sessions", "proj-1", "s1");
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, "session.v1.jsonl");
    const lines = [
      JSON.stringify({ type: "session/header", id: "s1", cwd: repo, model: "test-model", createdAt: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "user/message", content: "Inspect index.ts", timestamp: "2026-01-01T00:00:01Z" }),
      JSON.stringify({
        type: "tool/call",
        id: "tc1",
        name: "read_file",
        arguments: { path: "src/index.ts" },
        timestamp: "2026-01-01T00:00:02Z"
      }),
      JSON.stringify({
        type: "tool/result",
        toolCallId: "tc1",
        output: "1: export const x = 42;\n",
        timestamp: "2026-01-01T00:00:03Z"
      })
    ].join("\n") + "\n";
    await writeFile(logPath, lines);

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome
    });
    servers.push(srv);

    // Import into a brand-new window via openInNewWindow: true
    const imported = await jsonRequest(srv.url, "/api/agent/import", {
      windowId: "default",
      body: { logPath, liveWatch: false, openInNewWindow: true }
    });
    expect(imported.status).toBe(200);
    const newWinId = imported.data.windowId as string;
    expect(newWinId).toMatch(/^w-/);
    expect(srv.state.session).toBeNull();

    // Importing the same log from default window must redirect (409 SESSION_ALREADY_OPEN) to newWinId
    const dup = await jsonRequest(srv.url, "/api/agent/import", {
      windowId: "default",
      body: { logPath, liveWatch: false }
    });
    expect(dup.status).toBe(409);
    expect(dup.data.code).toBe("SESSION_ALREADY_OPEN");
    expect(dup.data.windowId).toBe(newWinId);

    // Passing repoRootOverride must NOT bypass the cross-window single-owner lock
    const dupOverride = await jsonRequest(srv.url, "/api/agent/import", {
      windowId: "default",
      body: { logPath, liveWatch: false, repoRootOverride: repo }
    });
    expect(dupOverride.status).toBe(409);
    expect(dupOverride.data.code).toBe("SESSION_ALREADY_OPEN");
    expect(dupOverride.data.windowId).toBe(newWinId);
  });

  it("closes non-default windows cleanly, notifies connected clients, and enforces maxWindows", async () => {
    const root = await makeTempDir("tt-win-close-");
    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome: join(root, "empty-dsh"),
      maxWindows: 2
    });
    servers.push(srv);

    const w2 = await jsonRequest(srv.url, "/api/windows", { body: {} });
    expect(w2.status).toBe(200);
    const w2Id = (w2.data.window as { id: string }).id;

    // 3rd window exceeds maxWindows=2
    const w3 = await jsonRequest(srv.url, "/api/windows", { body: {} });
    expect(w3.status).toBe(409);
    expect(w3.data.code).toBe("WINDOW_LIMIT_REACHED");

    // Cannot delete default window
    const delDefault = await jsonRequest(srv.url, "/api/windows/default", { method: "DELETE" });
    expect(delDefault.status).toBe(400);

    // Connect a WS client to w2, then close w2
    const ws2 = await connectWs(srv.url, w2Id);
    await waitFor(() => ws2.events.some((e) => e.type === "session.state"));

    const delW2 = await jsonRequest(srv.url, `/api/windows/${w2Id}`, { method: "DELETE" });
    expect(delW2.status).toBe(200);
    const closeInfo = await ws2.closed;
    expect(closeInfo.code).toBe(4100);
    expect(ws2.events.some((e) => e.type === "window.closed" && e.windowId === w2Id)).toBe(true);

    // Immediate HTTP request for the closed window returns 410 WINDOW_CLOSED instead of recreating it
    const stale = await jsonRequest(srv.url, "/api/state", { windowId: w2Id });
    expect(stale.status).toBe(410);
    expect(stale.data.code).toBe("WINDOW_CLOSED");

    // Concurrent window creations must not exceed maxWindows=2
    const [c1, c2] = await Promise.all([
      jsonRequest(srv.url, "/api/windows", { body: {} }),
      jsonRequest(srv.url, "/api/windows", { body: {} })
    ]);
    const statuses = [c1.status, c2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(srv.windows.size).toBe(2);
  });

  it("uses unique claim tokens so same-window overlapping claims cannot erase each other, and protects open sessions from LRU pruning", async () => {
    const root = await makeTempDir("tt-win-claims-");
    const repo = join(root, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome: join(root, "empty-dsh")
    });
    servers.push(srv);

    const w2Res = await jsonRequest(srv.url, "/api/windows", { body: {} });
    expect(w2Res.status).toBe(200);
    const w2Id = (w2Res.data.window as { id: string }).id;

    // Two overlapping claims by default window: releasing the first must NOT drop the second claim
    const releaseA1 = srv.windows.claimSession("sess-token", "default");
    const releaseA2 = srv.windows.claimSession("sess-token", "default");
    releaseA1();
    expect(() => srv.windows.claimSession("sess-token", w2Id)).toThrow(/已在窗口/);
    releaseA2();
    const releaseB = srv.windows.claimSession("sess-token", w2Id);
    releaseB();

    // Seed 31 saved sessions where the oldest one is currently open in default window -> LRU pruning must skip it
    const history = srv.windows.hub.sessionHistory;
    const oldestId = "11111111-1111-4111-8111-111111111000";
    await history.save(oldestId, {
      id: oldestId,
      title: "Oldest Active Session",
      task: "Oldest task",
      repoRoot: repo,
      sourceKind: "local-guided",
      status: "completed",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      steps: [sampleStep(0, "src/a.ts")],
      activeStepIndex: 0,
      liveFollow: false
    });
    const loadOldest = await jsonRequest(srv.url, `/api/sessions/${oldestId}/load`, {
      windowId: "default",
      body: { sync: false }
    });
    expect(loadOldest.status).toBe(200);

    for (let i = 1; i <= 31; i++) {
      const sid = `11111111-1111-4111-8111-${String(111111111000 + i)}`;
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      await history.save(
        sid,
        {
          id: sid,
          title: `Session ${i}`,
          task: `Task ${i}`,
          repoRoot: repo,
          sourceKind: "local-guided",
          status: "completed",
          createdAt: ts,
          updatedAt: ts,
          steps: [sampleStep(0, "src/a.ts")],
          activeStepIndex: 0,
          liveFollow: false
        },
        { isProtected: (id) => srv.windows.isSessionActiveOrClaimed(id) }
      );
    }

    // Oldest session is still open in default window so it must still exist on disk
    const stillThere = await history.load(oldestId);
    expect(stillThere?.id).toBe(oldestId);
  });

  it("rotates GlobalNarrationSlotPool wakeups round-robin so later windows cannot be starved", async () => {
    const pool = new GlobalNarrationSlotPool(1);
    const s1 = new NarrationScheduler(1, pool);
    const s2 = new NarrationScheduler(1, pool);

    const order: string[] = [];
    const resolvers: Array<() => void> = [];
    let s1Count = 0;
    const host1 = {
      isAlive: () => true,
      getSelectedIndex: () => 0,
      canNarrateStep: () => true,
      narrateStep: (idx: number) =>
        new Promise<void>((resolve) => {
          order.push(`w1:${idx}`);
          resolvers.push(() => {
            s1Count += 1;
            if (s1Count < 4) s1.queue(s1Count, () => true);
            resolve();
          });
        })
    };
    const host2 = {
      isAlive: () => true,
      getSelectedIndex: () => 0,
      canNarrateStep: () => true,
      narrateStep: (idx: number) =>
        new Promise<void>((resolve) => {
          order.push(`w2:${idx}`);
          resolvers.push(() => resolve());
        })
    };

    s1.queue(0, () => true);
    s2.queue(0, () => true);
    s1.pump(host1);
    s2.pump(host2);

    while (resolvers.length > 0) {
      resolvers.shift()!();
      await new Promise((r) => setTimeout(r, 5));
    }

    // w2:0 must run right after w1:0 finishes instead of waiting behind all w1 refills
    expect(order[0]).toBe("w1:0");
    expect(order[1]).toBe("w2:0");
    s1.dispose();
    s2.dispose();
  });

  it("caps concurrent narrations across multiple windows via GlobalNarrationSlotPool", async () => {
    const pool = new GlobalNarrationSlotPool(2);
    const s1 = new NarrationScheduler(2, pool);
    const s2 = new NarrationScheduler(2, pool);

    let inFlight = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    const makeHost = (done: number[]) => ({
      isAlive: () => true,
      getSelectedIndex: () => 0,
      canNarrateStep: () => true,
      narrateStep: (idx: number) =>
        new Promise<void>((resolve) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          resolvers.push(() => {
            inFlight -= 1;
            done.push(idx);
            resolve();
          });
        })
    });

    const done1: number[] = [];
    const done2: number[] = [];
    s1.queue(0, () => true);
    s1.queue(1, () => true);
    s2.queue(0, () => true);
    s2.queue(1, () => true);

    s1.pump(makeHost(done1));
    s2.pump(makeHost(done2));
    expect(inFlight).toBe(2);
    expect(peak).toBe(2);

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(peak).toBe(2);
    expect(done1).toEqual([0, 1]);
    expect(done2).toEqual([0, 1]);
    s1.dispose();
    s2.dispose();
  });

  it("auto-renumbers interrupted same-file reads on import and supports POST /api/session/reorder-reading", async () => {
    const root = await makeTempDir("tt-reading-reorder-");
    const repo = await makeRepo(root, "proj", "export const a = 1;\n");
    await writeFile(join(repo, "src/b.ts"), "export const b = 2;\n");
    const dshHome = join(root, "dsh-home");
    const logDir = join(dshHome, "sessions", "proj-1", "s-order");
    await mkdir(logDir, { recursive: true });
    const logPath = join(logDir, "session.v1.jsonl");
    const lines = [
      JSON.stringify({ type: "session/header", id: "s-order", cwd: repo, model: "test-model", createdAt: "2026-01-01T00:00:00Z" }),
      JSON.stringify({ type: "user/message", content: "Inspect index and b", timestamp: "2026-01-01T00:00:01Z" }),
      JSON.stringify({
        type: "assistant/message",
        reasoning_content: "Read src/index.ts part 1 and src/b.ts in parallel.",
        tool_calls: [
          { id: "c1", function: { name: "read_file", arguments: JSON.stringify({ path: "src/index.ts", startLine: 1, limit: 10 }) } },
          { id: "c2", function: { name: "read_file", arguments: JSON.stringify({ path: "src/b.ts", startLine: 1, limit: 10 }) } }
        ],
        timestamp: "2026-01-01T00:00:02.000Z"
      }),
      JSON.stringify({ type: "tool/result", toolCallId: "c1", output: "1: export const a = 1;\n", timestamp: "2026-01-01T00:00:02.010Z" }),
      JSON.stringify({ type: "tool/result", toolCallId: "c2", output: "1: export const b = 2;\n", timestamp: "2026-01-01T00:00:02.013Z" }),
      JSON.stringify({
        type: "assistant/message",
        reasoning_content: "Continue reading src/index.ts part 2.",
        tool_calls: [
          { id: "c3", function: { name: "read_file", arguments: JSON.stringify({ path: "src/index.ts", startLine: 11, limit: 10 }) } }
        ],
        timestamp: "2026-01-01T00:00:05.000Z"
      }),
      JSON.stringify({ type: "tool/result", toolCallId: "c3", output: "11: export const a2 = 2;\n", timestamp: "2026-01-01T00:00:05.010Z" })
    ].join("\n") + "\n";
    await writeFile(logPath, lines);

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config.json"),
      sessionsDir: join(root, "sessions"),
      dshHome
    });
    servers.push(srv);

    // 1. Fresh external import automatically places src/index.ts part 2 right at index 1 (#2)
    const imported = await jsonRequest(srv.url, "/api/agent/import", {
      windowId: "default",
      body: { logPath, liveWatch: false }
    });
    expect(imported.status).toBe(200);
    const importedSteps = (imported.data.session as TourSession).steps;
    expect(importedSteps.map((s) => `${s.index}:${s.primaryFile}`)).toEqual([
      "0:src/index.ts",
      "1:src/index.ts",
      "2:src/b.ts"
    ]);
    expect(importedSteps[1].executionIndex).toBe(2);
    expect(importedSteps[1].readingOrderRole).toBe("clustered-continuation");
    expect(importedSteps[2].executionIndex).toBe(1);
    expect(importedSteps[2].readingOrderRole).toBe("deferred-parallel");

    // 2. Legacy saved session without physical reorder can be upgraded via POST /api/session/reorder-reading
    const legacy = await srv.state.newSession(
      { title: "Legacy", task: "Inspect", repoRoot: repo, sourceKind: "dsh-replay", status: "completed" },
      [
        {
          ...sampleStep(0, "src/index.ts"),
          id: "legacy-0",
          timestamp: "2026-01-01T00:00:02.010Z",
          rawReasoning: "Read src/index.ts and src/b.ts in parallel.",
          focusRange: { startLine: 1, endLine: 10 },
          narrator: { source: "llm", status: "ready", title: "Part 1", why: "w1", whatFound: "f1" }
        },
        {
          ...sampleStep(1, "src/b.ts"),
          id: "legacy-1",
          timestamp: "2026-01-01T00:00:02.013Z",
          rawReasoning: "Read src/index.ts and src/b.ts in parallel.",
          focusRange: { startLine: 1, endLine: 10 },
          narrator: { source: "llm", status: "ready", title: "Side B", why: "w2", whatFound: "f2" }
        },
        {
          ...sampleStep(2, "src/index.ts"),
          id: "legacy-2",
          timestamp: "2026-01-01T00:00:05.010Z",
          rawReasoning: "Continue reading src/index.ts.",
          focusRange: { startLine: 11, endLine: 20 },
          narrator: { source: "llm", status: "ready", title: "Part 2", why: "w3", whatFound: "f3" }
        }
      ]
    );
    srv.state.select(2);
    expect(legacy.activeStepIndex).toBe(2);

    const reorderedRes = await jsonRequest(srv.url, "/api/session/reorder-reading", {
      method: "POST",
      windowId: "default",
      body: {}
    });
    expect(reorderedRes.status).toBe(200);
    expect(reorderedRes.data.changed).toBe(true);
    expect(reorderedRes.data.reorderedCount).toBe(1);
    const updated = reorderedRes.data.session as TourSession;
    expect(updated.steps.map((s) => `${s.index}:${s.id}`)).toEqual([
      "0:legacy-0",
      "1:legacy-2",
      "2:legacy-1"
    ]);
    // Active step follows legacy-2 from old index 2 -> new index 1
    expect(updated.activeStepIndex).toBe(1);

    // Calling again is idempotent
    const secondRes = await jsonRequest(srv.url, "/api/session/reorder-reading", {
      method: "POST",
      windowId: "default",
      body: {}
    });
    expect(secondRes.status).toBe(200);
    expect(secondRes.data.changed).toBe(false);
  });
});
