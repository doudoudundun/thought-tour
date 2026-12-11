import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CodeGraph,
  type DualModelConfig,
  type ServerWsEvent,
  type StepPinnedNote,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { buildNarratorInput } from "./narration-scheduler.js";
import { startServer, type ThoughtTourServer } from "./server.js";

const MANUAL_SECRET = "test-evolution-manual-secret";
const NOTE_SECRET = "test-evolution-note-secret";
let root: string;
let repo: string;
let configPath: string;
let dshHome: string;
let webDist: string;
let app: ThoughtTourServer;
const clients: WebSocket[] = [];

async function launch(): Promise<void> {
  app = await startServer({ port: 0, configPath, dshHome, webDist, repoRoot: repo });
}

beforeEach(async () => {
  for (const key of [
    "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
    "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
  ]) {
    vi.stubEnv(key, "");
  }
  root = await mkdtemp(join(import.meta.dirname, ".evolution-fixture-"));
  repo = join(root, "repo");
  configPath = join(root, "config/config.json");
  dshHome = join(root, "dsh");
  webDist = join(root, "web");
  await Promise.all([mkdir(repo), mkdir(dshHome), mkdir(webDist)]);
  await writeFile(join(repo, "load.ts"), 'export function load() {\n  return "workspace fixture";\n}\n');
  await writeFile(join(webDist, "index.html"), "<!doctype html><main>Evolution fixture</main>");
  await launch();
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function post(path: string, value: unknown = {}): Promise<Response> {
  return fetch(app.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value)
  });
}

async function socket(): Promise<ServerWsEvent[]> {
  const conn = new WebSocket(app.url.replace(/^http/, "ws") + "/ws");
  clients.push(conn);
  const events: ServerWsEvent[] = [];
  conn.on("message", (message) => events.push(JSON.parse(message.toString())));
  await once(conn, "open");
  conn.send(JSON.stringify({ type: "client.hello", role: "web" }));
  return events;
}

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-08T00:00:00.000Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolArgs: { path: "load.ts", startLine: 1, limit: 3 },
    toolSummary: `Read load.ts ${index}`,
    toolOutputPreview: '1: export function load() {\n2: return "workspace fixture";\n3: }',
    rawReasoning: "Inspect loader",
    targetFiles: ["load.ts"],
    primaryFile: "load.ts",
    focusRange: { startLine: 1, endLine: 3 },
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: `Step ${index}`, why: "Inspect", whatFound: "Found load" },
    ...patch
  };
}

function sessionOptions(title: string) {
  return { title, task: title, repoRoot: repo, sourceKind: "local-guided" as const, status: "completed" as const };
}

async function readSession(id: string): Promise<TourSession> {
  return JSON.parse(await readFile(join(root, "config", "sessions", `${id}.json`), "utf8")) as TourSession;
}

describe("server evolution upgrades", () => {
  it("does not infer symbol usage from glob next steps", () => {
    const current = makeStep(0, {
      primaryFile: "src/a.ts",
      targetFiles: ["src/a.ts"],
      focusRange: { startLine: 10, endLine: 20 }
    });
    const globNext = makeStep(1, {
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: {},
      primaryFile: undefined,
      targetFiles: [],
      focusRange: undefined,
      toolOutputPreview: "src/a.ts exports helperInside and helperOutside"
    });
    const readNext = makeStep(1, {
      primaryFile: "src/b.ts",
      targetFiles: ["src/b.ts"],
      toolOutputPreview: "helperInside(); helperOutside();"
    });
    const session: TourSession = {
      id: "symbol-session",
      title: "Symbols",
      task: "Trace symbols",
      repoRoot: repo,
      sourceKind: "local-guided",
      status: "completed",
      steps: [current, globNext],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z"
    };
    const graph: CodeGraph = {
      repoRoot: repo,
      repoName: "repo",
      scannedAt: "2026-12-08T00:00:00.000Z",
      totalFiles: 2,
      truncated: false,
      entryPoints: ["src/a.ts"],
      modules: [],
      edges: [],
      symbolEdges: [],
      nodes: [{
        id: "src/a.ts",
        label: "a.ts",
        moduleId: "src",
        language: "typescript",
        lineCount: 100,
        inDegree: 0,
        outDegree: 0,
        pageRank: 1,
        isEntryPoint: true,
        x: 0,
        y: 0,
        symbols: [
          { name: "helperInside", kind: "function", startLine: 12, endLine: 18, exported: true },
          { name: "helperOutside", kind: "function", startLine: 50, endLine: 60, exported: true }
        ]
      }]
    };
    const build = (next: TourStep) => buildNarratorInput({
      session: { ...session, steps: [current, next] },
      step: current,
      graph,
      language: "zh"
    });

    expect(build(globNext).nextStepContext?.usedSymbolsFromCurrentRange).toEqual([]);
    expect(build(globNext).nextStepContext?.referencedSymbolsOutsideRange).toEqual([]);
    expect(build(readNext).nextStepContext?.usedSymbolsFromCurrentRange.map((symbol) => symbol.name)).toEqual(["helperInside"]);
    expect(build(readNext).nextStepContext?.referencedSymbolsOutsideRange.map((symbol) => symbol.name)).toEqual(["helperOutside"]);
  });

  it("persists stepReasoningEffort and selects it only for step narration", async () => {
    const configured = await post("/api/config", {
      narrator: {
        source: "manual",
        baseUrl: "http://127.0.0.1:8123/v1",
        model: "fixture",
        apiKey: MANUAL_SECRET,
        enabled: true,
        reasoningEffort: "low",
        stepReasoningEffort: "high"
      }
    });
    expect(configured.status).toBe(200);
    expect(app.state.configResponse().config.narrator).toMatchObject({
      reasoningEffort: "low",
      stepReasoningEffort: "high"
    });
    let persisted = JSON.parse(await readFile(configPath, "utf8")) as DualModelConfig;
    expect(persisted.narrator.stepReasoningEffort).toBe("high");

    await app.close();
    await launch();
    expect(app.state.configResponse().config.narrator.stepReasoningEffort).toBe("high");
    expect((await app.state.narratorConfig(undefined, undefined, "step")).reasoningEffort).toBe("high");
    expect((await app.state.narratorConfig(undefined, undefined, "chat")).reasoningEffort).toBe("low");
    expect((await app.state.narratorConfig(undefined, undefined, "dossier")).reasoningEffort).toBe("low");
    expect((await app.state.narratorConfig()).reasoningEffort).toBe("low");

    expect((await post("/api/config", { narrator: { stepReasoningEffort: "" } })).status).toBe(200);
    expect(app.state.configResponse().config.narrator.stepReasoningEffort).toBeUndefined();
    await post("/api/config", { narrator: { stepReasoningEffort: "xhigh" } });
    expect((await post("/api/config", { narrator: { stepReasoningEffort: null } })).status).toBe(200);
    persisted = JSON.parse(await readFile(configPath, "utf8")) as DualModelConfig;
    expect(persisted.narrator.stepReasoningEffort).toBeUndefined();
    expect((await post("/api/config", { narrator: { stepReasoningEffort: "invalid" } })).status).toBe(400);

    // Also verifies stepModel, autoEffortByStep persistence and complexity-tiered step effort.
    await post("/api/config", {
      narrator: { reasoningEffort: "max", stepModel: "fast-step-model", autoEffortByStep: true }
    });
    expect(app.state.configResponse().config.narrator.stepModel).toBe("fast-step-model");
    expect(app.state.configResponse().config.narrator.autoEffortByStep).toBe(true);
    const globStep = makeStep(0, { actionKind: "glob", toolName: "list_files" });
    const denseReadStep = makeStep(1, { actionKind: "read", focusRange: { startLine: 1, endLine: 150 } });
    expect(app.state.resolveStepReasoningEffort(globStep)).toBe("low");
    expect(app.state.resolveStepReasoningEffort(denseReadStep)).toBe("medium");
    const stepCfg = await app.state.narratorConfig(undefined, undefined, "step", globStep);
    expect(stepCfg.model).toBe("fast-step-model");
    expect(stepCfg.reasoningEffort).toBe("low");
    const chatCfg = await app.state.narratorConfig(undefined, undefined, "chat");
    expect(chatCfg.reasoningEffort).toBe("max");
  });

  it("queues batch narration and broadcasts pending before final notes", async () => {
    const session = await app.state.newSession(sessionOptions("Batch narration"), [0, 1, 2].map((index) => makeStep(index)));
    await post("/api/config", {
      narrator: {
        source: "manual",
        baseUrl: "http://127.0.0.1:8123/v1",
        model: "fixture",
        apiKey: MANUAL_SECRET,
        enabled: true
      }
    });
    const singleStarts: number[] = [];
    const batchStarts: number[][] = [];
    const finishes = new Map<string, () => void>();
    vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation((input, _cfg, _sig, onPartial) => new Promise((resolve) => {
      singleStarts.push(input.stepIndex);
      onPartial?.({ title: `流式标题 #${input.stepIndex + 1}` });
      finishes.set(`single:${input.stepIndex}`, () => resolve({
        ...app.state.narrator.narrateInstant(input),
        source: "llm",
        status: "ready"
      }));
    }));
    vi.spyOn(app.state.narrator, "narrateBatchWithLlm").mockImplementation((inputs) => new Promise((resolve) => {
      const idxs = inputs.map((i) => i.stepIndex);
      batchStarts.push(idxs);
      finishes.set(`batch:${idxs.join(",")}`, () => resolve(new Map(inputs.map((inp) => [
        inp.stepIndex,
        {
          ...app.state.narrator.narrateInstant(inp),
          source: "llm",
          status: "ready"
        }
      ]))));
    }));
    const events = await socket();

    const response = await post("/api/steps/narrate-batch", { stepIndices: [0, 1, 2] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queued: [0, 1, 2], totalQueued: 3, narratorConfigured: true });
    // Selected step 0 runs single-shot with streaming partial updates; contiguous short steps [1, 2] pack into 1 batch call.
    await vi.waitFor(() => expect(singleStarts).toEqual([0]));
    await vi.waitFor(() => expect(batchStarts).toEqual([[1, 2]]));
    await vi.waitFor(() => {
      const pending = events.filter((event) => event.type === "step.narration_status");
      expect(pending.map((event) => event.stepIndex)).toEqual(expect.arrayContaining([0, 1, 2]));
    });
    await vi.waitFor(() => {
      expect(events.some((event) => event.type === "step.narration_partial" && event.stepIndex === 0)).toBe(true);
    });
    finishes.get("single:0")?.();
    finishes.get("batch:1,2")?.();
    await vi.waitFor(() => expect(events.filter((event) => event.type === "step.narrated")).toHaveLength(3));
    expect(session.steps.map((step) => step.narrator.source)).toEqual(["llm", "llm", "llm"]);
    for (const stepIndex of [0, 1, 2]) {
      const pendingAt = events.findIndex((event) => event.type === "step.narration_status" && event.stepIndex === stepIndex);
      const narratedAt = events.findIndex((event) => event.type === "step.narrated" && event.stepIndex === stepIndex);
      expect(pendingAt).toBeGreaterThanOrEqual(0);
      expect(narratedAt).toBeGreaterThan(pendingAt);
    }
    await expect((await post("/api/steps/narrate-batch", { allMissing: true })).json()).resolves.toEqual({ queued: [], totalQueued: 0, narratorConfigured: true });
  });

  it("persists pinned notes and broadcasts pin and unpin events", async () => {
    const session = await app.state.newSession(sessionOptions("Pinned notes"), [makeStep(0)]);
    await post("/api/config", { actor: { source: "manual", apiKey: NOTE_SECRET } });
    const events = await socket();
    const pinned = await post("/api/steps/0/notes", {
      content: `  Remember ${NOTE_SECRET}  `,
      question: "  Why this path?  ",
      sourceMessageId: "message-1"
    });
    expect(pinned.status).toBe(200);
    const pinnedBody = await pinned.json() as { note: StepPinnedNote; pinnedNotes: StepPinnedNote[] };
    expect(pinnedBody.note).toMatchObject({
      content: "Remember [redacted]",
      question: "Why this path?",
      sourceMessageId: "message-1"
    });
    expect(pinnedBody.pinnedNotes).toHaveLength(1);
    await vi.waitFor(() => expect(events.some((event) => event.type === "step.notes" && event.pinnedNotes.length === 1)).toBe(true));
    expect((await post("/api/steps/0/notes", { content: "   " })).status).toBe(400);
    expect((await post("/api/steps/9/notes", { content: "Missing" })).status).toBe(404);

    await app.state.listSavedSessions();
    let saved = await readSession(session.id);
    expect(saved.steps[0].pinnedNotes).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain(NOTE_SECRET);

    const removed = await fetch(`${app.url}/api/steps/0/notes/${pinnedBody.note.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ stepIndex: 0, pinnedNotes: [] });
    await vi.waitFor(() => expect(events.some((event) => event.type === "step.notes" && event.pinnedNotes.length === 0)).toBe(true));
    await app.state.listSavedSessions();
    saved = await readSession(session.id);
    expect(saved.steps[0].pinnedNotes).toEqual([]);
  });

  it("persists filteredNoiseSteps while pruning and reloading saved sessions", async () => {
    const sessionsDir = join(root, "config", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const overview = makeStep(0, {
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: {},
      toolSummary: "Repository overview",
      toolOutputPreview: "Repository: demo (20 indexed files, 2 modules)",
      primaryFile: undefined,
      targetFiles: [],
      focusRange: undefined
    });
    const repeated = makeStep(1, {
      ...overview,
      id: "step:1",
      index: 1,
      toolOutputPreview: "[Loop Guard: cached identical get_repo_overview call #2 — do not repeat]\nRepository: demo"
    });
    const saved: TourSession = {
      id: "noise-saved-01",
      title: "Noise audit",
      task: "Inspect filtered steps",
      sourceKind: "agent-replay",
      repoRoot: repo,
      status: "completed",
      steps: [overview, repeated],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z"
    };
    await writeFile(join(sessionsDir, "noise-saved-01.json"), JSON.stringify(saved));

    const loaded = await post("/api/sessions/noise-saved-01/load");
    expect(loaded.status).toBe(200);
    const loadedBody = await loaded.json() as { session: TourSession };
    expect(loadedBody.session.steps).toHaveLength(1);
    expect(loadedBody.session.filteredNoiseCount).toBe(1);
    expect(loadedBody.session.filteredNoiseSteps).toEqual([
      expect.objectContaining({ originalIndex: 1, reason: "loop-repeat", toolName: "get_repo_overview" })
    ]);
    await app.state.listSavedSessions();
    expect((await readSession("noise-saved-01")).filteredNoiseSteps).toHaveLength(1);

    await app.close();
    await launch();
    const reloaded = await post("/api/sessions/noise-saved-01/load");
    const reloadedBody = await reloaded.json() as { session: TourSession };
    expect(reloadedBody.session.filteredNoiseCount).toBe(1);
    expect(reloadedBody.session.filteredNoiseSteps).toHaveLength(1);
  });

  it("regenerates stale instant dossiers and exposes forced refresh", async () => {
    const source = await app.state.newSession(sessionOptions("Stale dossier"), [makeStep(0)]);
    const staleDossier = structuredClone(source.dossier!);
    staleDossier.summary = "探索定位 · tests / 旧摘要";
    if (staleDossier.phases[0]) staleDossier.phases[0].title = "探索定位 · tests / 旧阶段";
    const saved: TourSession = {
      ...structuredClone(source),
      id: "stale-dossier-01",
      dossier: staleDossier
    };
    const sessionsDir = join(root, "config", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(join(sessionsDir, "stale-dossier-01.json"), JSON.stringify(saved));

    const loaded = await post("/api/sessions/stale-dossier-01/load");
    expect(loaded.status).toBe(200);
    const loadedBody = await loaded.json() as { session: TourSession };
    expect(loadedBody.session.dossier?.summary).not.toContain("探索定位 · tests");
    expect(loadedBody.session.dossier?.phases.every((phase) => !/探索定位\s*·\s*tests\b/.test(phase.title))).toBe(true);

    const analyze = vi.spyOn(app.state, "analyzeSession");
    const refreshed = await post("/api/dossier/refresh");
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json() as { dossier: TourSession["dossier"] }).dossier).toBeTruthy();
    expect(analyze).toHaveBeenCalledWith(app.state.session, true);
  });

  it("defaults external imports to live sync, filters history-context reads, splits turns, and resumes watching on reload", async () => {
    const folder = join(dshHome, "sessions/work/sync-multi-turn");
    await mkdir(folder, { recursive: true });
    const logPath = join(folder, "session.jsonl");
    const line = (value: object) => JSON.stringify(value) + "\n";

    // Turn 1: Actor reads a historical transcript JSONL (must be filtered) + real repo file load.ts (must be kept).
    await writeFile(
      logPath,
      line({ type: "session/header", title: "Sync Multi-Turn", cwd: repo }) +
        line({ type: "user/message", content: "第一轮：分析 load.ts 入口" }) +
        line({
          type: "tool/call",
          toolCallId: "hist-1",
          toolName: "read_file",
          args: { file_path: "/Users/dev/.claude/projects/demo/transcript.jsonl" }
        }) +
        line({
          type: "tool/result",
          toolCallId: "hist-1",
          toolName: "read_file",
          result: '{"role":"user","content":"old chat"}\n{"role":"assistant","content":"old reply"}'
        }) +
        line({
          type: "tool/call",
          toolCallId: "code-1",
          toolName: "read_file",
          args: { path: "load.ts" }
        }) +
        line({
          type: "tool/result",
          toolCallId: "code-1",
          toolName: "read_file",
          result: '1: export function load() {\n2:   return "workspace fixture";\n3: }'
        })
    );

    const wsEvents = await socket();
    // Omit liveWatch -> MUST default to live sync (watching)!
    const imported = await post("/api/agent/import", { logPath });
    expect(imported.status).toBe(200);
    const importBody = (await imported.json()) as { session: TourSession };
    expect(importBody.session.status).toBe("watching");
    expect(importBody.session.steps).toHaveLength(1);
    expect(importBody.session.steps[0]).toMatchObject({
      primaryFile: "load.ts",
      turnIndex: 1,
      turnPrompt: "第一轮：分析 load.ts 入口"
    });
    expect(importBody.session.filteredNoiseBreakdown?.["history-context"]).toBe(1);
    const sessionId = importBody.session.id;

    // Pin a note on Step 0 so we prove reload & re-import preserve existing work in-place.
    const pinResp = await post("/api/steps/0/notes", { content: "保留的拆解笔记" });
    expect(pinResp.status).toBe(200);

    // Turn 2 arrives live in the external log (with another conversation JSON read + real code read).
    await appendFile(
      logPath,
      line({ type: "user/message", content: "第二轮：继续核对 load.ts 导出" }) +
        line({
          type: "tool/call",
          toolCallId: "hist-2",
          toolName: "read_file",
          args: { file_path: "/tmp/chat_history_export.json" }
        }) +
        line({
          type: "tool/result",
          toolCallId: "hist-2",
          toolName: "read_file",
          result: '{"messages":[{"role":"user","content":"prev"},{"role":"assistant","content":"done"}]}'
        }) +
        line({
          type: "tool/call",
          toolCallId: "code-2",
          toolName: "read_file",
          args: { path: "load.ts" }
        }) +
        line({
          type: "tool/result",
          toolCallId: "code-2",
          toolName: "read_file",
          result: '1: export function load() {\n2:   return "workspace fixture";\n3: }'
        })
    );

    await vi.waitFor(() => expect(app.state.session?.steps).toHaveLength(2), { timeout: 3000 });
    expect(app.state.session?.steps[1]).toMatchObject({
      primaryFile: "load.ts",
      turnIndex: 2,
      turnPrompt: "第二轮：继续核对 load.ts 导出"
    });
    expect(app.state.session?.filteredNoiseBreakdown?.["history-context"]).toBe(2);
    expect(app.state.session?.turns?.map((t) => t.turnIndex)).toEqual([1, 2]);
    expect(app.state.session?.dossier?.phases.map((p) => p.turnIndex)).toEqual([1, 2]);
    await vi.waitFor(() =>
      expect(wsEvents.some((e) => e.type === "step.added" || e.type === "steps.batch")).toBe(true)
    );

    // Clear session (stops watcher), append Turn 3 offline, then reload saved history -> auto-syncs Turn 3 + resumes watching!
    await post("/api/session/clear");
    await appendFile(
      logPath,
      line({ type: "user/message", content: "第三轮：离线新增的一轮对话" }) +
        line({ type: "assistant/message", content: "第三轮结论：load 函数返回固定字符串。" })
    );

    const reloaded = await post(`/api/sessions/${sessionId}/load`);
    expect(reloaded.status).toBe(200);
    const reloadedBody = (await reloaded.json()) as { session: TourSession };
    expect(reloadedBody.session.id).toBe(sessionId);
    expect(reloadedBody.session.status).toBe("watching");
    expect(reloadedBody.session.steps).toHaveLength(3);
    expect(reloadedBody.session.steps[0].pinnedNotes).toHaveLength(1);
    expect(reloadedBody.session.steps[2]).toMatchObject({
      turnIndex: 3,
      turnPrompt: "第三轮：离线新增的一轮对话"
    });

    // Re-importing the same logPath reuses the existing session in-place!
    const reimported = await post("/api/agent/import", { logPath });
    expect(reimported.status).toBe(200);
    const reimportedBody = (await reimported.json()) as { session: TourSession; resumed?: boolean };
    expect(reimportedBody.resumed).toBe(true);
    expect(reimportedBody.session.id).toBe(sessionId);

    // Manual pause/resume sync API works cleanly.
    const paused = await post("/api/session/sync", { action: "pause" });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { watching: boolean }).watching).toBe(false);
    expect(app.state.session?.status).toBe("stopped");

    const resumed = await post("/api/session/sync", { action: "watch" });
    expect(resumed.status).toBe(200);
    expect(((await resumed.json()) as { watching: boolean }).watching).toBe(true);
    expect(app.state.session?.status).toBe("watching");

    // Sending a follow-up Actor message while watching succeeds seamlessly and stamps Turn 4!
    const followUp = await post("/api/chat/actor", {
      message: "第四轮：在工作台直接接续分析 load.ts",
      mode: "local-guided"
    });
    expect(followUp.status).toBe(202);
    await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"), { timeout: 3000 });
    expect(app.state.session?.steps.some((s) => s.turnIndex === 4)).toBe(true);
  });
});