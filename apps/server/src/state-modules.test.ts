import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  buildStepEditDiffFromFileEdits,
  buildSessionOtelTrace,
  estimateCallCostUsd,
  validateOtelTracePayload,
  type AcpAgentPreset,
  type ChatMessage,
  type CodeGraph,
  type DualModelConfig,
  type DualModelConfigSummary,
  type RemoteModelListResponse,
  type ServerWsEvent,
  type SubagentTrajectoryResponse,
  type TourSession,
  type TourStep,
  type WorkbenchStateResponse,
  type WorkspaceGitDiffResponse
} from "@thought-tour/shared";
import { ChatStreamBuffer } from "./chat-stream.js";
import { parseCli } from "./cli-options.js";
import { InputError, summarizeEndpoint, updateConfig } from "./config-store.js";
import { buildNarratorInput } from "./narration-scheduler.js";
import { SecretVault } from "./secrets.js";
import { startServer } from "./server.js";
import { WorkbenchState } from "./state.js";
import { SessionTelemetryTracker } from "./telemetry-store.js";
import { WsClientHub } from "./ws-hub.js";

function makeStep(overrides: Partial<TourStep> = {}): TourStep {
  return {
    id: "step-0",
    index: 0,
    timestamp: "2026-12-06T00:00:00.000Z",
    phase: "read",
    actionKind: "read",
    toolSummary: "read a.ts",
    rawReasoning: "",
    targetFiles: ["src/a.ts"],
    primaryFile: "src/a.ts",
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: "读取 a.ts", why: "inspect", whatFound: "found" },
    ...overrides
  };
}

class MockSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
}

describe("Server decomposed service modules", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
  });

  it("lazily loads and redacts registered subagent logs and persists only summaries", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-subagent-"));
    tempRoots.push(root);
    const repo = join(root, "repo");
    const dshHome = join(root, "dsh");
    const sessionsDir = join(root, "saved");
    const parentId = "11111111-1111-1111-1111-111111111111";
    const childId = "22222222-2222-2222-2222-222222222222";
    const parentDir = join(dshHome, "sessions", "work", parentId);
    const childDir = join(dshHome, "sessions", "work", childId);
    const secret = "sk-child-fixture-secret";
    vi.stubEnv("OPENAI_API_KEY", secret);
    await Promise.all([mkdir(repo), mkdir(parentDir, { recursive: true }), mkdir(childDir, { recursive: true })]);
    const source = join(parentDir, "session.jsonl");
    const child = join(childDir, "session.jsonl");
    const jsonl = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(source, jsonl(
      { type: "session", id: parentId, cwd: repo },
      { type: "user/message", content: "检查子任务日志" },
      { type: "tool/call", toolCallId: "spawn", toolName: "subagent", args: { label: "核对实现" } },
      { type: "tool/result", toolCallId: "spawn", output: `started subagent ${childId}` },
      { type: "tool/call", toolCallId: "check-env", toolName: "bash", args: { command: "pnpm --version" } },
      { type: "tool/result", toolCallId: "check-env", output: "10.0.0" },
      { type: "assistant/message", content: "已确认 pnpm 版本为 10.0.0。子任务负责核对实现。" }
    ));
    await writeFile(child, jsonl(
      { type: "session", id: childId, cwd: repo, origin: "subagent", parentSession: `session-${parentId}` },
      { type: "user/message", content: "核对实现" },
      { type: "tool/call", toolCallId: "child-only", toolName: "read", args: { path: "src/main.ts", extra: { token: secret } } },
      { type: "tool/result", toolCallId: "child-only", output: `1: ${secret}` }
    ));
    const srv = await startServer({ port: 0, dshHome, sessionsDir, configPath: join(root, "config.json") });
    try {
      const endpoint = srv.url + "/api/session/subagent/";
      expect((await fetch(endpoint + childId)).status).toBe(404);
      const response = await fetch(srv.url + "/api/agent/import", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ logPath: source })
      });
      expect(response.status).toBe(200);
      const { session } = (await response.json()) as { session: TourSession };
      expect(session.subagentRuns).toMatchObject([{ id: childId, loaded: false, status: "running" }]);
      expect(session.steps).toHaveLength(3);
      expect(session.steps[0]).toMatchObject({ actionKind: "delegate", delegation: { runId: childId } });

      const lazy = await fetch(endpoint + childId);
      expect(lazy.status).toBe(200);
      const result = (await lazy.json()) as SubagentTrajectoryResponse;
      expect(result).toMatchObject({
        run: { id: childId, loaded: true, stepCount: 1 },
        steps: [{ id: "tool:child-only", toolArgs: { extra: { token: "[redacted]" } }, toolOutputPreview: "1: [redacted]" }],
        truncated: false
      });
      expect(JSON.stringify(result)).not.toContain(secret);
      expect((await fetch(endpoint + encodeURIComponent(child))).status).toBe(404);
      expect((await fetch(endpoint + "unknown")).status).toBe(404);

      const escaped = join(root, "outside", "session.jsonl");
      await mkdir(join(root, "outside"));
      await writeFile(escaped, await readFile(child));
      const active = srv.state.session!;
      active.subagentRuns!.push({ ...active.subagentRuns![0], id: "outside", logPath: escaped });
      expect((await fetch(endpoint + "outside")).status).toBe(403);
      active.subagentRuns!.pop();

      await appendFile(source, jsonl({ type: "user/message", content: `subagent ${childId} reported: 已核对。` }));
      await expect.poll(() => srv.state.session?.subagentRuns?.[0]?.status, { timeout: 3500 }).toBe("completed");
      expect(srv.state.session?.steps[0].delegation?.status).toBe("completed");
      expect(srv.state.session?.turns).toHaveLength(1);
      expect(srv.state.session?.subagentRuns?.[0].loaded).toBe(false);
      const sessionFile = join(sessionsDir, `${session.id}.json`);
      await expect.poll(async () => await readFile(sessionFile, "utf8").catch(() => ""), { timeout: 3500 }).toContain("已核对。");
      const raw = await readFile(sessionFile, "utf8");
      expect(raw).not.toContain("tool:child-only");
      expect(JSON.parse(raw).subagentRuns[0]).toMatchObject({ loaded: false, status: "completed" });
      expect(JSON.parse(raw).subagentRuns[0]).not.toHaveProperty("steps");
      expect(await srv.state.listSavedSessions()).toMatchObject([{ id: session.id, subagentCount: 1 }]);
      const reloaded = await srv.state.loadSavedSession(session.id, { sync: false });
      expect(reloaded.session.subagentRuns).toMatchObject([{ id: childId, loaded: false, status: "completed" }]);
      const audit = await fetch(srv.url + "/api/session/audit");
      expect(audit.status).toBe(200);
      expect(await audit.json()).toMatchObject({ stepCount: 3, audit: { passed: true, highCount: 0 } });
    } finally {
      await srv.close();
    }
  });

  it("SecretVault redacts nested object keys/values and holds split stream secret prefixes", () => {
    const vault = new SecretVault();
    vault.add(["sk-secret-987654", "Bearer token-xyz"]);

    expect(vault.redact("auth=sk-secret-987654&ok=1")).toBe("auth=[redacted]&ok=1");
    expect(vault.safe({ nested: ["Bearer token-xyz"], "sk-secret-987654": "val" })).toEqual({
      nested: ["[redacted]"],
      "[redacted]": "val"
    });

    // Split secret across chunk boundary: first chunk retains matching prefix in tail
    const c1 = vault.redactStreamChunk("hello sk-sec");
    expect(c1.clean).toBe("hello ");
    expect(c1.tail).toBe("sk-sec");

    const c2 = vault.redactStreamChunk(c1.tail + "ret-987654 done");
    expect(c2.clean).toBe("[redacted] done");
    expect(c2.tail).toBe("");
  });

  it("ChatStreamBuffer coalesces deltas within 60ms and flushes remaining tails on final", () => {
    vi.useFakeTimers();
    const vault = new SecretVault();
    vault.add(["sk-123456"]);
    const events: ServerWsEvent[] = [];
    const buf = new ChatStreamBuffer(vault, (evt) => events.push(evt), 60);

    const msg: ChatMessage = {
      id: "m1",
      channel: "actor",
      role: "assistant",
      status: "pending",
      timestamp: "2026-12-06T00:00:00.000Z",
      content: ""
    };

    expect(buf.appendDelta("actor", msg, { contentDelta: "Part 1 " })).toBe(true);
    expect(buf.appendDelta("actor", msg, { contentDelta: "sk-12" })).toBe(true);
    expect(events).toHaveLength(0);

    vi.advanceTimersByTime(60);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "chat.delta", contentDelta: "Part 1 " });

    // Non-secret suffix remaining in tail is released cleanly on final flush
    buf.flush("actor", msg, true);
    expect(events).toHaveLength(2);
    expect(msg.content).toBe("Part 1 sk-12");
  });

  it("WsClientHub counts client roles and broadcasts redacted events", () => {
    const vault = new SecretVault();
    vault.add(["top-secret-key"]);
    const hub = new WsClientHub(vault);

    const sockWeb = new MockSocket();
    const sockVsc = new MockSocket();
    hub.clients.set(sockWeb as unknown as WebSocket, null);
    hub.clients.set(sockVsc as unknown as WebSocket, null);

    hub.setRole(sockWeb as unknown as WebSocket, "web");
    hub.setRole(sockVsc as unknown as WebSocket, "vscode");
    expect(hub.status).toEqual({ web: 1, vscode: 1 });

    hub.broadcast({ type: "session.status", status: "error", error: "failed top-secret-key" });
    const lastPayload = JSON.parse(sockWeb.sent.at(-1)!);
    expect(lastPayload).toEqual({ type: "session.status", status: "error", error: "failed [redacted]" });
  });

  it("buildNarratorInput correlates focusRange symbols and next-step AST call edges", () => {
    const step0 = makeStep({
      index: 0,
      primaryFile: "src/a.ts",
      focusRange: { startLine: 10, endLine: 20 }
    });
    const step1 = makeStep({
      id: "step-1",
      index: 1,
      primaryFile: "src/b.ts",
      toolSummary: "calls helperFn()",
      toolOutputPreview: "helperFn(x); helperOutside();"
    });
    const session: TourSession = {
      id: "sess-1",
      title: "Trace",
      task: "Trace flow",
      repoRoot: "/repo",
      sourceKind: "open-cot-api",
      status: "completed",
      steps: [step0, step1],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z"
    };
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-06T00:00:00.000Z",
      totalFiles: 2,
      truncated: false,
      entryPoints: ["src/a.ts"],
      modules: [],
      edges: [],
      symbolEdges: [
        {
          id: "sym-edge-1",
          sourceFile: "src/b.ts",
          targetFile: "src/a.ts",
          sourceSymbol: "callerFn",
          targetSymbol: "astTargetFn",
          kind: "call",
          line: 42
        }
      ],
      nodes: [
        {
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
            { name: "helperFn", kind: "function", startLine: 12, endLine: 18, exported: true },
            { name: "astTargetFn", kind: "function", startLine: 19, endLine: 20, exported: true },
            { name: "helperOutside", kind: "function", startLine: 50, endLine: 60, exported: false }
          ]
        }
      ]
    };

    const input = buildNarratorInput({
      session,
      step: step0,
      graph,
      language: "zh",
      skillInstructions: "Analyze carefully"
    });

    expect(input.definedSymbols?.map((s) => s.name)).toEqual(["helperFn", "astTargetFn"]);
    expect(input.nextStepContext?.usedSymbolsFromCurrentRange.map((s) => s.name)).toEqual([
      "helperFn",
      "astTargetFn"
    ]);
    expect(input.nextStepContext?.referencedSymbolsOutsideRange.map((s) => s.name)).toEqual(["helperOutside"]);
    expect(input.nextStepContext?.symbolCallEdges).toEqual(["callerFn -[call]-> astTargetFn (L42)"]);
  });

  it("SessionTelemetryTracker aggregates P95 latency, cache hit ratio, grounding average, and restores cleanly", () => {
    const tracker = new SessionTelemetryTracker();
    expect(tracker.summary()).toBeUndefined();

    tracker.record({
      id: "c1",
      role: "actor",
      model: "gpt-4.1-mini",
      timestamp: "2026-12-06T00:00:00Z",
      latencyMs: 120,
      ttftMs: 40,
      promptTokens: 1000,
      cachedTokens: 250,
      completionTokens: 100,
      reasoningTokens: 20,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: false,
      toolCallCount: 2,
      cacheHits: 1,
      loopGuardsTriggered: 1,
      status: "ok"
    });
    const summary = tracker.record({
      id: "c2",
      role: "narrator_step",
      model: "claude-sonnet-4",
      timestamp: "2026-12-06T00:00:01Z",
      latencyMs: 380,
      ttftMs: 90,
      promptTokens: 1000,
      cachedTokens: 750,
      completionTokens: 80,
      reasoningTokens: 0,
      retries: 0,
      repairAttempts: 1,
      fallbackUsed: false,
      groundingScore: 0.9,
      status: "ok"
    });

    const expectedC1 = estimateCallCostUsd({ model: "gpt-4.1-mini", promptTokens: 1000, cachedTokens: 250, completionTokens: 100 });
    const expectedC2 = estimateCallCostUsd({ model: "claude-sonnet-4", promptTokens: 1000, cachedTokens: 750, completionTokens: 80 });
    const expectedTotalCost = Number((expectedC1.totalCostUsd + expectedC2.totalCostUsd).toFixed(6));
    const expectedSavings = Number((expectedC1.cacheSavingsUsd + expectedC2.cacheSavingsUsd).toFixed(6));

    expect(summary).toMatchObject({
      totalCalls: 2,
      callsByRole: { actor: 1, narrator_step: 1, narrator_dossier: 0, narrator_chat: 0 },
      promptTokens: 2000,
      cachedTokens: 1000,
      completionTokens: 180,
      reasoningTokens: 20,
      promptCacheHitRatio: 0.5,
      avgLatencyMs: 250,
      p95LatencyMs: 380,
      avgTtftMs: 65,
      repairCount: 1,
      avgGroundingScore: 0.9,
      toolCacheHits: 1,
      loopGuardsTriggered: 1,
      estimatedCostUsd: expectedTotalCost,
      cacheSavingsUsd: expectedSavings
    });

    const restored = new SessionTelemetryTracker();
    restored.restore(summary);
    const afterRestore = restored.record({
      id: "c3",
      role: "narrator_chat",
      model: "deepseek-chat",
      timestamp: "2026-12-06T00:00:02Z",
      latencyMs: 200,
      promptTokens: 500,
      cachedTokens: 0,
      completionTokens: 50,
      reasoningTokens: 0,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: false,
      groundingScore: 1,
      status: "ok"
    });
    expect(afterRestore.totalCalls).toBe(3);
    expect(afterRestore.promptTokens).toBe(2500);
    expect(afterRestore.avgGroundingScore).toBe(0.95);
    expect(afterRestore.estimatedCostUsd).toBeGreaterThan(expectedTotalCost);

    const sampleSession: TourSession = {
      id: "otel-sess-1",
      title: "OTel Test",
      task: "Trace telemetry spans",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      actorModel: "gpt-4.1-mini",
      status: "completed",
      steps: [makeStep()],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:05.000Z",
      telemetry: afterRestore
    };
    const otel = buildSessionOtelTrace(sampleSession);
    const report = validateOtelTracePayload(otel);
    expect(report.valid).toBe(true);
    expect(report.spanCount).toBe(5); // 1 root + 1 step + 3 LLM calls

    tracker.reset();
    expect(tracker.summary()).toBeUndefined();
  });

  it("updateConfig and summarizeEndpoint preserve manual apiStyle and reject invalid values", () => {
    const base: DualModelConfig = {
      actor: { source: "manual", baseUrl: "https://api.deepseek.com/v1", apiKey: "k1", model: "deepseek-chat" },
      narrator: { source: "manual", baseUrl: "https://api.deepseek.com/v1", apiKey: "k2", model: "deepseek-chat", enabled: true, language: "zh" }
    };
    const updated = updateConfig(base, {
      actor: {
        source: "manual",
        apiStyle: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        apiKey: "sk-ant-manual"
      }
    }, []);
    expect(updated.actor.apiStyle).toBe("anthropic-messages");
    expect(summarizeEndpoint(updated.actor, [])).toMatchObject({
      source: "manual",
      apiStyle: "anthropic-messages",
      model: "claude-sonnet-4-6",
      hasApiKey: true
    });

    const partial = updateConfig(updated, {
      actor: { model: "claude-opus-4-6" }
    }, []);
    expect(partial.actor.apiStyle).toBe("anthropic-messages");
    expect(partial.actor.apiKey).toBe("sk-ant-manual");

    expect(() => updateConfig(base, { actor: { source: "manual", apiStyle: "invalid-style" } }, []))
      .toThrowError(new InputError("Invalid API style"));
  });

  it("exposes Claude Code, Codex, and Gemini CLI credentials in /api/config without leaking secrets and persists manual apiStyle", async () => {
    for (const key of [
      "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
      "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
    ]) {
      vi.stubEnv(key, "");
    }

    const root = await mkdtemp(join(import.meta.dirname, ".state-mod-fx-"));
    tempRoots.push(root);
    const dshHome = join(root, "dsh");
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    const geminiHome = join(root, "gemini");
    const webDist = join(root, "web");
    await Promise.all([
      mkdir(dshHome, { recursive: true }),
      mkdir(claudeHome, { recursive: true }),
      mkdir(codexHome, { recursive: true }),
      mkdir(geminiHome, { recursive: true }),
      mkdir(webDist, { recursive: true })
    ]);

    const CLAUDE_SECRET = "sk-ant-fixture-state-claude";
    const CODEX_SECRET = "sk-fixture-state-codex";
    const GEMINI_SECRET = "AIza-fixture-state-gemini";
    const MANUAL_SECRET = "sk-ant-fixture-state-manual";

    await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_API_KEY: CLAUDE_SECRET, ANTHROPIC_BASE_URL: "https://claude.invalid" }
    }));
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: CODEX_SECRET }));
    await writeFile(join(geminiHome, ".env"), `GEMINI_API_KEY=${GEMINI_SECRET}\n`);
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Ok</main>");

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config/config.json"),
      dshHome,
      claudeHome,
      codexHome,
      geminiHome,
      webDist
    });
    try {
      const res = await fetch(srv.url + "/api/config");
      expect(res.status).toBe(200);
      const bodyText = await res.text();
      expect(bodyText).not.toContain(CLAUDE_SECRET);
      expect(bodyText).not.toContain(CODEX_SECRET);
      expect(bodyText).not.toContain(GEMINI_SECRET);

      const state = JSON.parse(bodyText) as WorkbenchStateResponse;
      expect(state.dshProviders.find((p) => p.providerId === "claude-code")).toMatchObject({
        sourceKind: "claude-code",
        apiStyle: "anthropic-messages",
        hasCredential: true
      });
      expect(state.dshProviders.find((p) => p.providerId === "codex-openai")).toMatchObject({
        sourceKind: "codex",
        apiStyle: "openai-responses",
        hasCredential: true
      });
      expect(state.dshProviders.find((p) => p.providerId === "gemini-cli")).toMatchObject({
        sourceKind: "gemini-cli",
        apiStyle: "openai-completions",
        hasCredential: true
      });

      const postRes = await fetch(srv.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: {
            source: "manual",
            apiStyle: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            model: "claude-sonnet-4-6",
            apiKey: MANUAL_SECRET
          }
        })
      });
      expect(postRes.status).toBe(200);

      const afterRes = await fetch(srv.url + "/api/config");
      const after = (await afterRes.json()) as { config: DualModelConfigSummary };
      expect(after.config.actor).toMatchObject({
        source: "manual",
        apiStyle: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        hasApiKey: true
      });
    } finally {
      await srv.close();
    }
  });

  it("refreshes switched agent credentials in real time, supports auto-follow model '', and serves POST /api/providers/models", async () => {
    for (const key of [
      "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
      "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
    ]) {
      vi.stubEnv(key, "");
    }

    const MODELS_KEY = "sk-ant-fixture-models-key";
    const MANUAL_KEY = "sk-fixture-manual-models-key";
    const mockApi = createServer((req, res) => {
      if (req.url === "/anthropic/v1/models" && req.headers["x-api-key"] === MODELS_KEY) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "thirdparty-claude-v2", display_name: "ThirdParty Claude v2" }] }));
        return;
      }
      if (req.url === "/v1/models" && req.headers.authorization === `Bearer ${MANUAL_KEY}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "relay-r1" }] }));
        return;
      }
      res.writeHead(401);
      res.end("Unauthorized");
    });
    mockApi.listen(0, "127.0.0.1");
    await once(mockApi, "listening");
    const addr = mockApi.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock API");
    const mockBase = `http://127.0.0.1:${addr.port}`;

    const root = await mkdtemp(join(import.meta.dirname, ".state-live-fx-"));
    tempRoots.push(root);
    const dshHome = join(root, "dsh");
    const claudeHome = join(root, "claude");
    const webDist = join(root, "web");
    await Promise.all([
      mkdir(dshHome, { recursive: true }),
      mkdir(claudeHome, { recursive: true }),
      mkdir(webDist, { recursive: true })
    ]);
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Ok</main>");
    await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: "sk-ant-initial",
        ANTHROPIC_BASE_URL: `${mockBase}/initial`,
        ANTHROPIC_MODEL: "claude-initial-model"
      }
    }));

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config/config.json"),
      dshHome,
      claudeHome,
      webDist
    });
    try {
      // Enable auto-follow model: "" on claude-code
      const setAuto = await fetch(srv.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: { source: "dsh", dshProviderId: "claude-code", model: "" }
        })
      });
      expect(setAuto.status).toBe(200);
      const initialCfg = (await setAuto.json()) as WorkbenchStateResponse;
      expect(initialCfg.config.actor).toMatchObject({
        source: "dsh",
        dshProviderId: "claude-code",
        model: "",
        effectiveModel: "claude-initial-model"
      });

      // Immediately switch credential & model on disk (<100ms, explicitly bypassing 5s TTL with ?refresh=1)
      await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
        env: {
          ANTHROPIC_API_KEY: MODELS_KEY,
          ANTHROPIC_BASE_URL: `${mockBase}/anthropic`,
          ANTHROPIC_MODEL: "claude-switched-model"
        }
      }));

      const refreshedRes = await fetch(srv.url + "/api/config?refresh=1");
      expect(refreshedRes.status).toBe(200);
      const refreshedText = await refreshedRes.text();
      expect(refreshedText).not.toContain(MODELS_KEY);
      const refreshed = JSON.parse(refreshedText) as WorkbenchStateResponse;
      expect(refreshed.dshProviders.find((p) => p.providerId === "claude-code")).toMatchObject({
        baseUrl: `${mockBase}/anthropic`,
        hasCredential: true
      });
      expect(refreshed.dshProviders.find((p) => p.providerId === "claude-code")?.models[0]?.id).toBe(
        "claude-switched-model"
      );
      expect(refreshed.config.actor).toMatchObject({
        model: "",
        effectiveModel: "claude-switched-model",
        baseUrl: `${mockBase}/anthropic`
      });

      // Query remote /models via DSH/agent provider
      const dshModelsRes = await fetch(srv.url + "/api/providers/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "dsh", dshProviderId: "claude-code" })
      });
      expect(dshModelsRes.status).toBe(200);
      const dshModelsText = await dshModelsRes.text();
      expect(dshModelsText).not.toContain(MODELS_KEY);
      expect(JSON.parse(dshModelsText) as RemoteModelListResponse).toMatchObject({
        ok: true,
        models: [{ id: "thirdparty-claude-v2", name: "ThirdParty Claude v2" }]
      });

      // Query remote /models via manual endpoint
      const manualModelsRes = await fetch(srv.url + "/api/providers/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "manual",
          baseUrl: `${mockBase}/v1`,
          apiKey: MANUAL_KEY,
          apiStyle: "openai-completions"
        })
      });
      expect(manualModelsRes.status).toBe(200);
      const manualModelsText = await manualModelsRes.text();
      expect(manualModelsText).not.toContain(MANUAL_KEY);
      expect(JSON.parse(manualModelsText) as RemoteModelListResponse).toMatchObject({
        ok: true,
        models: [{ id: "relay-r1" }]
      });
    } finally {
      await srv.close();
      await new Promise<void>((resolve) => mockApi.close(() => resolve()));
    }
  });

  it("supports source=acp config roundtrip, model probing, Actor ACP execution, and Narrator customTransport", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".state-acp-fx-"));
    tempRoots.push(root);
    const repoRoot = join(root, "repo");
    const webDist = join(root, "web");
    const dshHome = join(root, "dsh");
    await Promise.all([
      mkdir(join(repoRoot, "src"), { recursive: true }),
      mkdir(webDist, { recursive: true }),
      mkdir(dshHome, { recursive: true })
    ]);
    await writeFile(join(repoRoot, "src", "entry.ts"), "export const entry = 'ok';\n");
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Ok</main>");

    const mockAcp = join(root, "mock-acp-srv.mjs");
    await writeFile(
      mockAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-s1",
        models: { currentModelId: "mock-acp-1", availableModels: [{ modelId: "mock-acp-1", name: "Mock ACP 1" }] }
      }
    });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "ACP thinking..." } } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "Read src/entry.ts",
          kind: "read",
          status: "completed",
          rawInput: { path: "src/entry.ts", startLine: 1 },
          locations: [{ path: "src/entry.ts", line: 1 }],
          rawOutput: "export const entry = 'ok';"
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-s1", update: {
        sessionUpdate: "tool_call", toolCallId: "edit-1", title: "Edit src/entry.ts", kind: "edit", status: "completed",
        content: [{ type: "diff", path: "src/entry.ts", oldText: "export const entry = 'before';", newText: "export const entry = 'ok';" }]
      } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-s1", update: {
        sessionUpdate: "tool_call", toolCallId: "test-1", title: "Run tests", kind: "execute", status: "failed",
        rawInput: { command: "pnpm vitest run" },
        rawOutput: { exitCode: 1, output: "FAIL src/entry.test.ts\\n ❯ src/entry.test.ts:7:2" }
      } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP reply from src/entry.ts." } } }
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 12, thoughtTokens: 8 } }
    });
  }
});
`,
      "utf8"
    );

    const base: DualModelConfig = {
      actor: { source: "manual", baseUrl: "", apiKey: "", model: "" },
      narrator: { source: "manual", baseUrl: "", apiKey: "", model: "", enabled: true, language: "zh" }
    };
    const updatedCfg = updateConfig(
      base,
      {
        actor: {
          source: "acp",
          acpAgentId: "custom",
          acpCommand: process.execPath,
          acpArgs: [mockAcp],
          acpPermissionMode: "read-only",
          model: ""
        },
        narrator: {
          enabled: true,
          source: "acp",
          acpAgentId: "custom",
          acpCommand: process.execPath,
          acpArgs: [mockAcp],
          model: "mock-acp-1"
        }
      },
      []
    );
    expect(updatedCfg.actor.source).toBe("acp");
    expect(summarizeEndpoint(updatedCfg.actor, [])).toMatchObject({
      source: "acp",
      acpAgentId: "custom",
      acpPermissionMode: "read-only",
      hasApiKey: true
    });

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config/config.json"),
      dshHome,
      webDist
    });
    try {
      const scanRes = await fetch(srv.url + "/api/workspace/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoRoot })
      });
      expect(scanRes.status).toBe(200);

      const cfgRes = (await (await fetch(srv.url + "/api/config")).json()) as WorkbenchStateResponse;
      expect(cfgRes.acpAgents?.some((a) => a.id === "dsh")).toBe(true);
      expect(cfgRes.acpAgents?.some((a) => a.id === "claude")).toBe(true);
      expect(cfgRes.acpAgents?.some((a) => a.id === "codex")).toBe(true);
      expect(cfgRes.acpAgents?.some((a) => a.id === "antigravity")).toBe(true);

      const probeRes = (await (
        await fetch(srv.url + "/api/providers/models", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            source: "acp",
            acpAgentId: "custom",
            acpCommand: process.execPath,
            acpArgs: [mockAcp]
          })
        })
      ).json()) as RemoteModelListResponse;
      expect(probeRes).toMatchObject({
        ok: true,
        models: [{ id: "mock-acp-1", name: "Mock ACP 1" }]
      });

      const saveRes = await fetch(srv.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: {
            source: "acp",
            acpAgentId: "custom",
            acpCommand: process.execPath,
            acpArgs: [mockAcp],
            acpPermissionMode: "read-only",
            model: "mock-acp-1"
          },
          narrator: {
            enabled: true,
            source: "acp",
            acpAgentId: "custom",
            acpCommand: process.execPath,
            acpArgs: [mockAcp],
            model: "mock-acp-1"
          }
        })
      });
      expect(saveRes.status).toBe(200);

      const runRes = await fetch(srv.url + "/api/tasks/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "Trace src/entry.ts", mode: "acp-agent" })
      });
      expect(runRes.status).toBe(202);

      let completed: TourSession | null = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const stateJson = (await (await fetch(srv.url + "/api/state")).json()) as WorkbenchStateResponse;
        if (stateJson.session && stateJson.session.status !== "running") {
          completed = stateJson.session;
          break;
        }
      }
      expect(completed?.sourceKind).toBe("acp-agent");
      expect(completed?.status).toBe("completed");
      expect(completed?.steps.some((s) => s.primaryFile === "src/entry.ts" && s.rawReasoning.includes("ACP thinking"))).toBe(true);
      const edit = completed!.steps.find((step) => step.actionKind === "edit")!;
      const command = completed!.steps.find((step) => step.actionKind === "bash")!;
      expect(edit.editDiff).toMatchObject({ files: [{ filePath: "src/entry.ts", additions: 1, deletions: 1 }] });
      expect(command.commandVerification).toMatchObject({ kind: "test", status: "failed", exitCode: 1,
        failureLocations: [{ file: "src/entry.test.ts", line: 7, column: 2 }] });
      const narrativeContext = { session: completed!, graph: srv.state.graph, language: "zh" as const };
      expect(buildNarratorInput({ ...narrativeContext, step: edit }).editDiff).toEqual(edit.editDiff);
      expect(buildNarratorInput({ ...narrativeContext, step: command }).commandVerification).toEqual(command.commandVerification);

      const chatRes = await fetch(srv.url + "/api/chat/narrator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Summarize entry.ts" })
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as { assistantMessage?: ChatMessage };
      expect(chatJson.assistantMessage?.status).toBe("ready");
      expect(chatJson.assistantMessage?.content).toContain("ACP reply from src/entry.ts.");
    } finally {
      await srv.close();
    }
  });

  it("backfills redacted edit and command details when reading and reopening a legacy saved session", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".state-legacy-diff-"));
    tempRoots.push(root);
    const repoRoot = join(root, "repo");
    const sessionsDir = join(root, "sessions");
    const secret = "synthetic-legacy-api-key";
    await mkdir(join(repoRoot, "src"), { recursive: true });
    await mkdir(sessionsDir);
    await writeFile(join(repoRoot, "src/a.ts"), [
      "// module", "export const first = 1;", "// changed setting", `export const token = "${secret}";`
    ].join("\n"));
    const legacy: TourSession = {
      id: "legacy-diff-session",
      title: "修复配置后运行测试",
      task: "修复配置后运行测试",
      status: "completed",
      sourceKind: "open-cot-api",
      repoRoot,
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      actorMessages: [{
        id: "actor-legacy", channel: "actor", role: "user", content: "读取附件并检查配置", timestamp: "2026-12-08T00:00:00Z",
        attachments: [{ kind: "image", id: "legacy-image", name: "legacy.png", mimeType: "image/png", size: 300_000,
          dataUrl: "data:image/png;base64," + "a".repeat(270_000) }]
      }],
      steps: [
        makeStep({
          actionKind: "edit", phase: "edit", toolName: "Edit", toolSummary: "Edit src/a.ts",
          toolArgs: { file_path: "src/a.ts", old_string: 'export const token = "";', new_string: `export const token = "${secret}";` }
        }),
        makeStep({
          id: "step-1", index: 1, actionKind: "bash", phase: "command", toolName: "Bash", toolSummary: "Bash pnpm vitest run",
          targetFiles: [], primaryFile: undefined,
          toolArgs: { command: "pnpm vitest run" },
          toolOutputPreview: `FAIL src/a.test.ts\n ❯ src/a.test.ts:9:2 - ${secret}\nCommand exited with code 1`
        })
      ]
    };
    const legacyPath = join(sessionsDir, legacy.id + ".json");
    await writeFile(legacyPath, JSON.stringify(legacy));
    const srv = await startServer({ port: 0, configPath: join(root, "config.json"), dshHome: join(root, "dsh"), sessionsDir });
    const { state } = srv;
    try {
      await state.update({ actor: { source: "manual", apiKey: secret }, narrator: { enabled: false } });
      const snapshot = await state.loadSessionSnapshot(legacy.id);
      const { session, graph } = await state.loadSavedSession(legacy.id, { sync: false });
      const [edit, command] = session.steps;
      expect(snapshot?.steps[0].editDiff).toEqual(edit.editDiff);
      expect(snapshot?.steps[1].commandVerification).toEqual(command.commandVerification);
      expect(edit.editDiff?.files[0]?.hunks[0]?.lines).toContainEqual({
        kind: "add", newLine: 4, text: 'export const token = "[redacted]";'
      });
      expect(command.commandVerification).toMatchObject({ kind: "test", status: "failed", exitCode: 1,
        failureLocations: [{ file: "src/a.test.ts", line: 9, column: 2, message: "[redacted]" }] });
      expect(buildNarratorInput({ session, graph, step: edit, language: "zh" }).editDiff).toEqual(edit.editDiff);
      expect(buildNarratorInput({ session, graph, step: command, language: "zh" }).commandVerification).toEqual(command.commandVerification);
      const audit = await fetch(srv.url + "/api/session/audit");
      expect(audit.status).toBe(200);
      const auditReport = await audit.json();
      expect(auditReport, JSON.stringify(auditReport)).toMatchObject({
        stepCount: legacy.steps.length, audit: { passed: true, highCount: 0 }
      });
      await state.listSavedSessions();
      const diskText = await readFile(legacyPath, "utf8");
      expect(diskText).not.toContain(secret);
      const persisted = JSON.parse(diskText) as TourSession;
      expect(persisted.steps[0].editDiff).toEqual(edit.editDiff);
      expect(persisted.steps[1].commandVerification).toEqual(command.commandVerification);
      expect(persisted.actorMessages?.[0]?.attachments?.[0]).toMatchObject({ id: "legacy-image", truncated: true });
      expect(persisted.actorMessages?.[0]?.attachments?.[0]).not.toHaveProperty("dataUrl");
    } finally {
      await srv.close();
    }
  });

  it("returns the session's net Git changes, including new files, without exposing secrets or escaped paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-net-diff-"));
    tempRoots.push(root);
    const repo = join(root, "repo");
    const filePath = "src/with space.ts";
    const newPath = "src/[new].ts";
    const baseline = "export const value = 0;\n-- counter;\n";
    const intermediate = "export const value = 1;\n-- counter;\n";
    const secret = "synthetic-net-diff-fixture-key";
    const final = `export const value = "${secret}";\n++ counter;\n`;
    await mkdir(join(repo, "src"), { recursive: true });
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: repo, windowsHide: true });
    await git("init", "-q");
    await writeFile(join(repo, filePath), baseline);
    await writeFile(join(repo, ".env"), "BASELINE=hidden\n");
    await writeFile(join(repo, "unrelated.ts"), "export const unrelated = 0;\n");
    await git("add", "--", filePath, ".env", "unrelated.ts");
    await git("-c", "user.name=ThoughtTour", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    await writeFile(join(repo, filePath), intermediate);
    await git("add", "--", filePath);
    await writeFile(join(repo, filePath), final);
    await writeFile(join(repo, newPath), `export const fresh = "${secret}";\n`);
    await writeFile(join(repo, "unrelated.ts"), "export const unrelated = 1;\n");
    await writeFile(join(repo, ".env"), "EXCLUDED=secret-file-content\n");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "outside.ts"), "export const escaped = true;\n");
    await symlink(outside, join(repo, "escape"), "junction");

    const srv = await startServer({ port: 0, configPath: join(root, "config.json"), dshHome: join(root, "dsh"), sessionsDir: join(root, "sessions") });
    const url = srv.url + "/api/session/net-diff";
    try {
      expect((await fetch(url)).status).toBe(404);
      const { state } = srv;
      await state.update({ actor: { source: "manual", apiKey: secret }, narrator: { enabled: false } });
      const session = await state.ensureIdleSession(repo);
      expect(await (await fetch(url)).json()).toEqual({
        sessionId: session.id, available: true, source: "git-head", diff: null, editedFiles: []
      });
      const inputs = [
        makeStep({ id: "stage-edit", phase: "edit", actionKind: "edit", targetFiles: [filePath], primaryFile: filePath,
          editDiff: buildStepEditDiffFromFileEdits([{ filePath, oldText: baseline, newText: intermediate }]) ?? undefined }),
        makeStep({ id: "worktree-edit", phase: "edit", actionKind: "edit", targetFiles: [filePath], primaryFile: filePath,
          editDiff: buildStepEditDiffFromFileEdits([{ filePath, oldText: intermediate, newText: final }]) ?? undefined }),
        makeStep({ id: "new-file", phase: "edit", actionKind: "write", targetFiles: [newPath], primaryFile: newPath }),
        makeStep({ id: "forbidden-files", phase: "edit", actionKind: "edit", targetFiles: [".env", "../outside/outside.ts", "escape/outside.ts"] })
      ];
      for (const step of inputs) state.addStep(session, step, false);
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const body = await response.text();
      const result = JSON.parse(body);
      expect(result).toMatchObject({ sessionId: session.id, available: true, source: "git-head", diff: {
        totalAdditions: 3, totalDeletions: 2,
        files: expect.arrayContaining([
          expect.objectContaining({ filePath, changeKind: "modify", additions: 2, deletions: 2 }),
          expect.objectContaining({ filePath: newPath, changeKind: "create", additions: 1, deletions: 0 })
        ])
      } });
      expect(result.editedFiles.sort()).toEqual([newPath, filePath]);
      expect(result.diff.unifiedDiff).toContain("-export const value = 0;");
      expect(result.diff.unifiedDiff).toContain("--- counter;");
      expect(result.diff.unifiedDiff).toContain("+++ counter;");
      expect(result.diff.unifiedDiff).toContain('+export const value = "[redacted]";');
      expect(result.diff.unifiedDiff).toContain('+export const fresh = "[redacted]";');
      for (const excluded of [secret, "export const value = 1;", ".env", "outside.ts", "EXCLUDED=", "unrelated.ts"]) {
        expect(body).not.toContain(excluded);
      }
    } finally {
      await srv.close();
    }
  }, 20_000);

  it("reports non-Git workspaces and supports an unborn Git worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-net-diff-no-head-"));
    tempRoots.push(root);
    const repo = join(root, "repo");
    await mkdir(repo);
    await writeFile(join(repo, "new.ts"), "export const newValue = 1;\n");
    const srv = await startServer({ port: 0, configPath: join(root, "config.json"), dshHome: join(root, "dsh"), sessionsDir: join(root, "sessions") });
    try {
      const session = await srv.state.ensureIdleSession(repo);
      srv.state.addStep(session, makeStep({ actionKind: "write", phase: "edit", targetFiles: ["new.ts"], primaryFile: "new.ts" }), false);
      const url = srv.url + "/api/session/net-diff";
      const nonGit = await fetch(url);
      expect(nonGit.status).toBe(200);
      expect(await nonGit.json()).toMatchObject({
        sessionId: session.id, available: false, source: "unavailable", diff: null, editedFiles: ["new.ts"]
      });
      await promisify(execFile)("git", ["init", "-q"], { cwd: repo, windowsHide: true });
      const unborn = await fetch(url);
      expect(unborn.status).toBe(200);
      expect(await unborn.json()).toMatchObject({
        sessionId: session.id, available: true, source: "git-worktree", diff: {
          files: [{ filePath: "new.ts", changeKind: "create", additions: 1 }]
        }
      });
    } finally {
      await srv.close();
    }
  });

  it("debounces live batches and Actor edits into one graph.ready event", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".state-graph-refresh-"));
    tempRoots.push(root);
    const repo = join(root, "repo");
    await mkdir(repo);
    await writeFile(join(repo, "entry.ts"), "export const original = 0;\n");
    const srv = await startServer({ port: 0, repoRoot: repo, configPath: join(root, "config.json"), dshHome: join(root, "dsh"), sessionsDir: join(root, "sessions") });
    let socket: WebSocket | undefined;
    try {
      const { state } = srv;
      await state.update({ narrator: { enabled: false } });
      const session = await state.ensureIdleSession(state.graph!.repoRoot);
      const events: ServerWsEvent[] = [];
      socket = new WebSocket(`${srv.url.replace("http://", "ws://")}/ws?role=web`);
      socket.on("message", (raw) => events.push(JSON.parse(String(raw)) as ServerWsEvent));
      await once(socket, "open");
      await vi.waitFor(() => expect(events.some(({ type }) => type === "session.state")).toBe(true));
      events.length = 0;
      await writeFile(join(repo, "new.ts"), "export const added = 1;\n");
      state.addStepsBatch(session, [makeStep({ id: "watch-write", actionKind: "write", phase: "edit", targetFiles: [], primaryFile: undefined,
        editDiff: buildStepEditDiffFromFileEdits([{ filePath: "new.ts", newText: "export const added = 1;\n" }]) ?? undefined })]);
      await writeFile(join(repo, "entry.ts"), 'import { added } from "./new.js";\nexport function updated() { return added; }\n');
      state.addStep(session, makeStep({ id: "actor-edit", actionKind: "edit", phase: "edit", targetFiles: [], primaryFile: "entry.ts" }));
      expect(events.filter(({ type }) => type === "graph.ready")).toHaveLength(0);
      await vi.waitFor(() => expect(events.filter(({ type }) => type === "graph.ready")).toHaveLength(1), { timeout: 4_000 });
      expect(events.find(({ type }) => type === "graph.ready")).toMatchObject({ type: "graph.ready", graph: {
        edges: [expect.objectContaining({ source: "entry.ts", target: "new.ts" })],
        nodes: expect.arrayContaining([
          expect.objectContaining({ id: "entry.ts", symbols: [expect.objectContaining({ name: "updated" })] }),
          expect.objectContaining({ id: "new.ts", symbols: [expect.objectContaining({ name: "added" })] })
        ])
      } });
      expect(session.activeStepIndex).toBe(0);
    } finally {
      socket?.close();
      await srv.close();
    }
  }, 10_000);

  it("distills external conversations, hands off to an ACP executor with pinned override, and reuses the pooled ACP session on follow-ups", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".state-handoff-fx-"));
    tempRoots.push(root);
    const repoRoot = join(root, "repo");
    const webDist = join(root, "web");
    const dshHome = join(root, "dsh");
    await Promise.all([
      mkdir(join(repoRoot, "src"), { recursive: true }),
      mkdir(webDist, { recursive: true }),
      mkdir(dshHome, { recursive: true })
    ]);
    await writeFile(join(repoRoot, "src", "entry.ts"), "export const entry = 'ok';\n");
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Ok</main>");

    const statefulAcp = join(root, "handoff-acp.mjs");
    await writeFile(
      statefulAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionNewCount = 0;
let turnCount = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    sessionNewCount++;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "handoff-s-" + sessionNewCount } });
  } else if (msg.method === "session/prompt") {
    turnCount++;
    const sid = msg.params?.sessionId;
    const text = "turn=" + turnCount + " sid=" + sid + " newCalls=" + sessionNewCount;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
rl.on("close", () => process.exit(0));
`,
      "utf8"
    );

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config/config.json"),
      dshHome,
      webDist
    });
    try {
      const scanRes = await fetch(srv.url + "/api/workspace/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoRoot })
      });
      expect(scanRes.status).toBe(200);

      const distillRes = await fetch(srv.url + "/api/conversations/distill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileName: "external.md",
          useLlm: false,
          content: [
            "# 交接 src/entry.ts 重构",
            "## User",
            "把 src/entry.ts 的逻辑补全",
            "## Assistant",
            "- [x] 已建立 src/entry.ts\n- [ ] 为 src/entry.ts 增加版本号导出"
          ].join("\n")
        })
      });
      expect(distillRes.status).toBe(200);
      const { plan } = (await distillRes.json()) as {
        plan: { title: string; tasks: Array<{ title: string }>; handoffPrompt: string };
      };
      expect(plan.title).toContain("src/entry.ts");
      expect(plan.tasks.some((t) => t.title.includes("版本号导出"))).toBe(true);

      const handoffRes = await fetch(srv.url + "/api/conversations/handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: plan.title,
          summary: "Imported context summary",
          prompt: plan.handoffPrompt,
          mode: "acp-agent",
          actorOverride: {
            source: "acp",
            acpAgentId: "custom",
            acpCommand: process.execPath,
            acpArgs: [statefulAcp],
            acpPermissionMode: "yolo"
          },
          persistAsDefault: false
        })
      });
      expect(handoffRes.status).toBe(202);

      let turn1Session: TourSession | null = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 80));
        const st = (await (await fetch(srv.url + "/api/state")).json()) as WorkbenchStateResponse;
        if (st.session && st.session.status !== "running") {
          turn1Session = st.session;
          break;
        }
      }
      expect(turn1Session?.status).toBe("completed");
      expect(turn1Session?.actorMessages?.some((m) => m.content.includes("turn=1 sid=handoff-s-1 newCalls=1"))).toBe(true);

      // Follow up on same session without setting global default config: should reuse pinned override & pooled session
      const followRes = await fetch(srv.url + "/api/chat/actor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Continue turn 2", reset: false })
      });
      expect(followRes.status).toBe(202);

      let turn2Session: TourSession | null = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 80));
        const st = (await (await fetch(srv.url + "/api/state")).json()) as WorkbenchStateResponse;
        if (st.session && st.session.status !== "running" && (st.session.steps.length ?? 0) >= 2) {
          turn2Session = st.session;
          break;
        }
      }
      expect(turn2Session?.status).toBe("completed");
      expect(turn2Session?.actorMessages?.some((m) => m.content.includes("turn=2 sid=handoff-s-1 newCalls=1"))).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it("isolates Dev vs Stable runtime defaults via parseCli and THOUGHT_TOUR_HOME", async () => {
    expect(parseCli(["--no-browser", "--no-scan"], {})).toMatchObject({
      port: 4318,
      browser: false,
      repoRoot: undefined
    });
    expect(parseCli(["--no-browser", "--no-scan"], {}).configPath).toBeUndefined();

    expect(parseCli(["open", ".", "--no-browser", "--dev"], {})).toMatchObject({
      port: 4319,
      browser: false,
      configPath: join(homedir(), ".thought-tour-dev", "config.json")
    });

    expect(
      parseCli(["open", ".", "--port", "4400", "--home", "/tmp/custom-tt-home"], {
        THOUGHT_TOUR_DEV: "1",
        THOUGHT_TOUR_PORT: "4500",
        THOUGHT_TOUR_HOME: "/tmp/env-tt-home"
      })
    ).toMatchObject({
      port: 4400,
      configPath: join(resolve("/tmp/custom-tt-home"), "config.json")
    });

    expect(
      parseCli(["--no-scan"], {
        THOUGHT_TOUR_PORT: "4500",
        THOUGHT_TOUR_HOME: "/tmp/env-tt-home"
      })
    ).toMatchObject({
      port: 4500,
      configPath: join(resolve("/tmp/env-tt-home"), "config.json")
    });

    const root = await mkdtemp(join(import.meta.dirname, ".state-home-"));
    tempRoots.push(root);
    const customHome = join(root, "dev-home");
    vi.stubEnv("THOUGHT_TOUR_HOME", customHome);
    const state = await WorkbenchState.create({ dshHome: join(root, "none-dsh") });
    await state.update({ narrator: { enabled: false } });
    expect((await stat(join(customHome, "config.json"))).isFile()).toBe(true);
    await state.newSession(
      {
        title: "Home test",
        task: "Check sessions dir",
        repoRoot: root,
        sourceKind: "open-cot-api",
        status: "completed"
      },
      [makeStep()]
    );
    await state.listSavedSessions();
    expect((await stat(join(customHome, "sessions"))).isDirectory()).toBe(true);
    await state.close();
  });

  it("marks unavailable ACP presets as ready when a custom acpCommand override is configured", () => {
    const unavailablePreset: AcpAgentPreset = {
      id: "antigravity",
      name: "Antigravity (agy)",
      vendor: "Google",
      description: "Antigravity",
      command: "agy",
      args: ["acp"],
      available: false,
      transport: "acp-stdio",
      supportsCot: true
    };
    const withDefaultCmd = summarizeEndpoint(
      {
        source: "acp",
        acpAgentId: "antigravity",
        acpCommand: "agy",
        acpArgs: ["acp"],
        acpPermissionMode: "read-only",
        apiKey: "",
        baseUrl: "",
        model: ""
      },
      [],
      [unavailablePreset]
    );
    expect(withDefaultCmd.hasApiKey).toBe(false);
    expect(withDefaultCmd.maskedApiKey).toBe("");

    const withCustomCmd = summarizeEndpoint(
      {
        source: "acp",
        acpAgentId: "antigravity",
        acpCommand: "/opt/custom/agy",
        acpArgs: ["acp"],
        acpPermissionMode: "read-only",
        apiKey: "",
        baseUrl: "",
        model: ""
      },
      [],
      [unavailablePreset]
    );
    expect(withCustomCmd.hasApiKey).toBe(true);
    expect(withCustomCmd.maskedApiKey).toBe("CLI Ready");
  });

  it("handles image/file attachments on chat endpoints, auto-reads workspace files, and blocks .env paths with 403", async () => {
    const root = await mkdtemp(join(import.meta.dirname, ".state-att-fx-"));
    tempRoots.push(root);
    const repoRoot = join(root, "repo");
    const webDist = join(root, "web");
    const dshHome = join(root, "dsh");
    await Promise.all([
      mkdir(join(repoRoot, "src"), { recursive: true }),
      mkdir(webDist, { recursive: true }),
      mkdir(dshHome, { recursive: true })
    ]);
    await writeFile(join(repoRoot, "src", "entry.ts"), "export const boot = () => 'ready';\n", "utf8");
    await writeFile(join(repoRoot, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>Ok</main>", "utf8");

    const srv = await startServer({
      port: 0,
      configPath: join(root, "config/config.json"),
      dshHome,
      webDist
    });
    const pngUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    try {
      const scanRes = await fetch(srv.url + "/api/workspace/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoRoot })
      });
      expect(scanRes.status).toBe(200);

      const secretRes = await fetch(srv.url + "/api/chat/narrator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "read env",
          attachments: [{ id: "att-sec", kind: "file", name: ".env", relPath: ".env" }]
        })
      });
      expect(secretRes.status).toBe(403);

      const narratorRes = await fetch(srv.url + "/api/chat/narrator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "",
          attachments: [
            { id: "att-img", kind: "image", name: "screen.png", mimeType: "image/png", dataUrl: pngUrl },
            { id: "att-ws", kind: "file", name: "entry.ts", relPath: "src/entry.ts" }
          ]
        })
      });
      expect(narratorRes.status).toBe(200);
      const narratorJson = (await narratorRes.json()) as { userMessage: ChatMessage; assistantMessage: ChatMessage };
      expect(narratorJson.userMessage.attachments).toHaveLength(2);
      expect(narratorJson.userMessage.attachments?.[0]).toMatchObject({ kind: "image", name: "screen.png", dataUrl: pngUrl });
      expect(narratorJson.userMessage.attachments?.[1]).toMatchObject({
        kind: "file",
        relPath: "src/entry.ts"
      });
      expect(narratorJson.userMessage.attachments?.[1]?.textContent).toContain("boot");

      const actorRes = await fetch(srv.url + "/api/chat/actor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "",
          mode: "local-guided",
          attachments: [{ id: "att-ws2", kind: "file", name: "entry.ts", relPath: "src/entry.ts" }]
        })
      });
      expect(actorRes.status).toBe(202);
      const actorJson = (await actorRes.json()) as { userMessage: ChatMessage };
      expect(actorJson.userMessage.attachments).toHaveLength(1);
      expect(actorJson.userMessage.attachments?.[0]?.relPath).toBe("src/entry.ts");

      // Wait briefly so background local-guided actor task finishes before srv.close()
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = (await (await fetch(srv.url + "/api/state")).json()) as WorkbenchStateResponse;
        if (st.session?.status !== "running") break;
      }

      const indexRes = await fetch(srv.url + "/");
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("cache-control")).toBe("no-store");
      expect(indexRes.headers.get("content-type")).toContain("text/html");

      const missingAssetRes = await fetch(srv.url + "/assets/DshDrawer-stale123.js");
      expect(missingAssetRes.status).toBe(404);
      expect(missingAssetRes.headers.get("content-type")).toContain("application/json");
    } finally {
      await srv.close();
    }
  });

  it("queues LLM step narration for ACP narrators with empty model and upgrades stale heuristic steps on load", async () => {
    const dir = await mkdtemp(join(import.meta.dirname, ".state-acp-narrator-"));
    tempRoots.push(dir);
    const repo = join(dir, "repo");
    const sessionsDir = join(dir, "sessions");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(join(repo, "src/entry.ts"), "/** Boot entry */\nexport function boot() { return runCore(); }\n");

    const sessionId = "acp-saved-01";
    await writeFile(
      join(sessionsDir, `${sessionId}.json`),
      JSON.stringify({
        id: sessionId,
        title: "ACP saved session",
        task: "Understand entry",
        sourceKind: "open-cot-api",
        repoRoot: repo,
        status: "completed",
        activeStepIndex: 0,
        liveFollow: false,
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
        steps: [
          {
            id: "step:0",
            index: 0,
            timestamp: "2026-12-08T00:00:00Z",
            phase: "read",
            actionKind: "read",
            toolName: "read_file",
            toolArgs: { path: "src/entry.ts", limit: 20 },
            toolSummary: "read_file src/entry.ts",
            toolOutputPreview: "1: /** Boot entry */\n2: export function boot() { return runCore(); }",
            rawReasoning: "The task is vague — the user's message is a working memory checkpoint and instructions.",
            targetFiles: ["src/entry.ts"],
            primaryFile: "src/entry.ts",
            focusRange: { startLine: 1, endLine: 2, symbolName: "boot" },
            blastRadiusFiles: [],
            narrator: {
              source: "heuristic",
              status: "ready",
              title: "步骤 1：精读 src/entry.ts",
              why: "The task is vague — the user's message is a working memory checkpoint and instructions.",
              whatFound: "读入并提取上下文：1: /** Boot entry */",
              pitfalls: ["静态工作区依赖图已截断，下游影响文件数可能不完整。"]
            }
          }
        ]
      })
    );

    const srv = await startServer({
      port: 0,
      repoRoot: repo,
      configPath: join(dir, "config.json"),
      dshHome: join(dir, "dsh"),
      sessionsDir
    });
    try {
      const cfgRes = await fetch(srv.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          narrator: {
            source: "acp",
            acpAgentId: "custom",
            acpCommand: "fake-acp-cli",
            model: "",
            enabled: true,
            language: "zh"
          }
        })
      });
      expect(cfgRes.status).toBe(200);

      const narratedSteps: number[] = [];
      vi.spyOn(srv.state.narrator, "narrateWithLlm").mockImplementation(async (note) => {
        narratedSteps.push(note.stepIndex);
        return {
          ...srv.state.narrator.narrateInstant(note),
          source: "llm",
          model: "acp-cli",
          title: "读 entry.ts：boot 入口调用 runCore"
        };
      });

      const loadRes = await fetch(`${srv.url}/api/sessions/${sessionId}/load`, { method: "POST" });
      expect(loadRes.status).toBe(200);
      const loaded = (await loadRes.json()) as { session: { steps: Array<{ narrator: { why: string; whatFound: string; pitfalls?: string[] } }> } };
      // Stale heuristic step was upgraded immediately on load
      expect(loaded.session.steps[0].narrator.why).not.toContain("working memory checkpoint");
      expect(loaded.session.steps[0].narrator.whatFound).not.toContain("读入并提取上下文");
      expect(loaded.session.steps[0].narrator.whatFound).toContain("boot");
      expect(loaded.session.steps[0].narrator.pitfalls).toBeUndefined();

      // ACP narrator with empty model automatically queued and executed LLM narration
      await vi.waitFor(() => expect(narratedSteps).toEqual([0]));
      await vi.waitFor(() => expect(srv.state.session?.steps[0]?.narrator.source).toBe("llm"));
    } finally {
      vi.restoreAllMocks();
      await srv.close();
    }
  });

  it("extracts bridgeClues + parallel turn flags in buildNarratorInput and normalizes stale noise primaryFile + shifted step numbers on loadSavedSession", async () => {
    const dir = await mkdtemp(join(import.meta.dirname, ".state-bridge-normalize-"));
    tempRoots.push(dir);
    const repo = join(dir, "repo");
    const sessionsDir = join(dir, "sessions");
    await mkdir(join(repo, "traceperf"), { recursive: true });
    await mkdir(join(repo, "tests"), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(repo, "traceperf.py"),
      "def cmd_skill(args):\n    from traceperf.orchestrator import Orchestrator, BatchOrchestrator\n    return Orchestrator()\n",
      "utf8"
    );
    const orchLines = ["class Orchestrator:", "    pass", ...Array.from({ length: 320 }, (_, i) => `# line ${i}`)];
    await writeFile(join(repo, "traceperf", "orchestrator.py"), orchLines.join("\n"), "utf8");
    await writeFile(
      join(repo, "tests", "test_orchestrator.py"),
      "class TestOrchestratorA:\n    pass\nclass TestOrchestratorB:\n    pass\n",
      "utf8"
    );

    const sharedReasoning = "Let me do parallel calls: read root traceperf.py and find Orchestrator class definition.";
    const sessionId = "bridge-norm-1";
    const savedSession: TourSession = {
      id: sessionId,
      title: "Bridge norm",
      task: "Analyze pipeline",
      sourceKind: "open-cot-api",
      repoRoot: repo,
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      steps: [
        {
          id: "step:0",
          index: 0,
          timestamp: "2026-12-08T00:00:00.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_file",
          toolArgs: { path: "traceperf.py", limit: 120 },
          toolSummary: "Read traceperf.py",
          toolOutputPreview: "1: def cmd_skill(args):\n2:     from traceperf.orchestrator import Orchestrator, BatchOrchestrator\n3:     return Orchestrator()",
          rawReasoning: sharedReasoning,
          targetFiles: ["traceperf.py"],
          primaryFile: "traceperf.py",
          focusRange: { startLine: 1, endLine: 3, symbolName: "cmd_skill" },
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Stale read",
            why: "old",
            whatFound: "old",
            nextStepUsage: "引出 #4（tests/test_orchestrator.py）检索定义",
            discardedHypothesis: "已排除“需提交代码修复或改动方案”的假设，确认本阶段聚焦只读梳理。"
          }
        },
        {
          id: "step:1",
          index: 1,
          timestamp: "2026-12-08T00:00:01.000Z",
          phase: "search",
          actionKind: "grep",
          toolName: "find_symbol",
          toolArgs: { name: "Orchestrator" },
          toolSummary: "Find symbol Orchestrator",
          toolOutputPreview: "traceperf/orchestrator.py:1-2 [class] Orchestrator\ntests/test_orchestrator.py:1-2 [class] TestOrchestratorA",
          rawReasoning: sharedReasoning,
          targetFiles: ["tests/test_orchestrator.py", "traceperf/orchestrator.py"],
          primaryFile: "tests/test_orchestrator.py",
          focusRange: { startLine: 1, endLine: 1 },
          searchHits: [
            { file: "traceperf/orchestrator.py", line: 1, preview: "1-2 [class] Orchestrator" },
            { file: "tests/test_orchestrator.py", line: 1, preview: "1-2 [class] TestOrchestratorA" }
          ],
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Stale find",
            why: "old",
            whatFound: "old",
            nextStepUsage: "引出 #9 traceperf/orchestrator.py；片段外符号 sleep"
          }
        }
      ]
    };
    await writeFile(join(sessionsDir, `${sessionId}.json`), JSON.stringify(savedSession, null, 2), "utf8");

    const srv = await startServer({
      port: 0,
      repoRoot: repo,
      configPath: join(dir, "config.json"),
      dshHome: join(dir, "dsh"),
      sessionsDir
    });
    try {
      const loadRes = await fetch(`${srv.url}/api/sessions/${sessionId}/load`, { method: "POST" });
      expect(loadRes.status).toBe(200);
      const loaded = (await loadRes.json()) as { session: TourSession; graph: CodeGraph | null };
      // Step #2's primaryFile was normalized from tests/test_orchestrator.py -> traceperf/orchestrator.py
      expect(loaded.session.steps[1].primaryFile).toBe("traceperf/orchestrator.py");
      // Both stale LLM notes (wrong #4/#9, noise primaryFile, meta discardedHypothesis) were refreshed
      expect(loaded.session.steps[0].narrator.source).toBe("heuristic");
      expect(loaded.session.steps[1].narrator.source).toBe("heuristic");
      expect(loaded.session.steps[0].narrator.nextStepUsage).toContain("L2: from traceperf.orchestrator import Orchestrator");
      expect(loaded.session.steps[0].narrator.nextStepUsage).toContain("#2");
      expect(loaded.session.steps[0].narrator.nextStepUsage).toContain("并行");

      const built = buildNarratorInput({
        session: loaded.session,
        step: loaded.session.steps[0],
        graph: loaded.graph,
        language: "zh"
      });
      expect(built.nextStepContext?.isParallelWithCurrent).toBe(true);
      expect(built.nextStepContext?.targetFileLineCount).toBeGreaterThan(300);
      expect(built.nextStepContext?.bridgeClues?.[0]).toContain("L2: from traceperf.orchestrator import Orchestrator");
    } finally {
      await srv.close();
    }
  });

  it("preserves follow-up turn steps across actorMessages boundaries and remaps stepRange on loadSavedSession", async () => {
    const dir = await mkdtemp(join(import.meta.dirname, ".state-turn-prune-"));
    tempRoots.push(dir);
    const repo = join(dir, "repo");
    const sessionsDir = join(dir, "sessions");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(join(repo, "src", "entry.ts"), "export function boot() {\n  return 1;\n}\n", "utf8");

    const sessionId = "turn-boundary-load-1";
    const savedSession: TourSession = {
      id: sessionId,
      title: "Multi-turn session",
      task: "Inspect boot",
      sourceKind: "local-guided",
      repoRoot: repo,
      status: "completed",
      activeStepIndex: 4,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:05.000Z",
      steps: [
        // Turn 1: 0 (read_file), 1 (within-turn duplicate read_file -> PRUNED), 2 (search_code)
        makeStep({
          id: "step:0",
          index: 0,
          toolName: "read_file",
          toolArgs: { path: "src/entry.ts", startLine: 1, limit: 20 },
          toolSummary: "Read src/entry.ts",
          toolOutputPreview: "1: export function boot() {",
          primaryFile: "src/entry.ts",
          targetFiles: ["src/entry.ts"],
          focusRange: { startLine: 1, endLine: 20 }
        }),
        makeStep({
          id: "step:1",
          index: 1,
          toolName: "read_file",
          toolArgs: { path: "src/entry.ts", startLine: 1, limit: 20 },
          toolSummary: "Duplicate read src/entry.ts",
          toolOutputPreview: "1: export function boot() {",
          primaryFile: "src/entry.ts",
          targetFiles: ["src/entry.ts"],
          focusRange: { startLine: 1, endLine: 20 }
        }),
        makeStep({
          id: "step:2",
          index: 2,
          phase: "search",
          actionKind: "grep",
          toolName: "search_code",
          toolArgs: { pattern: "boot" },
          toolSummary: "Search boot",
          toolOutputPreview: "src/entry.ts:1: export function boot() {",
          primaryFile: "src/entry.ts",
          targetFiles: ["src/entry.ts"]
        }),
        // Turn 2 starts at original index 3: repeated read_file matching Turn 1's step:0 -> KEPT across boundary;
        // step:4 duplicate within Turn 2 -> PRUNED; step:5 different tool -> KEPT
        makeStep({
          id: "step:3",
          index: 3,
          toolName: "read_file",
          toolArgs: { path: "src/entry.ts", startLine: 1, limit: 20 },
          toolSummary: "Follow-up read src/entry.ts",
          toolOutputPreview: "1: export function boot() {",
          primaryFile: "src/entry.ts",
          targetFiles: ["src/entry.ts"],
          focusRange: { startLine: 1, endLine: 20 }
        }),
        makeStep({
          id: "step:4",
          index: 4,
          toolName: "read_file",
          toolArgs: { path: "src/entry.ts", startLine: 1, limit: 20 },
          toolSummary: "Turn 2 duplicate read",
          toolOutputPreview: "1: export function boot() {",
          primaryFile: "src/entry.ts",
          targetFiles: ["src/entry.ts"],
          focusRange: { startLine: 1, endLine: 20 }
        }),
        makeStep({
          id: "step:5",
          index: 5,
          phase: "search",
          actionKind: "glob",
          toolName: "list_files",
          toolArgs: {},
          toolSummary: "List files in follow-up",
          toolOutputPreview: "src/entry.ts",
          primaryFile: undefined,
          targetFiles: []
        })
      ],
      actorMessages: [
        {
          id: "u1",
          channel: "actor",
          role: "user",
          content: "Inspect boot",
          timestamp: "2026-12-08T00:00:00.000Z"
        },
        {
          id: "a1",
          channel: "actor",
          role: "assistant",
          content: "Turn 1 summary",
          status: "ready",
          stepRange: { from: 0, to: 2 },
          timestamp: "2026-12-08T00:00:02.000Z"
        },
        {
          id: "u2",
          channel: "actor",
          role: "user",
          content: "Follow up",
          timestamp: "2026-12-08T00:00:03.000Z"
        },
        {
          id: "a2",
          channel: "actor",
          role: "assistant",
          content: "Turn 2 summary",
          status: "ready",
          stepRange: { from: 3, to: 5 },
          timestamp: "2026-12-08T00:00:05.000Z"
        }
      ],
      narratorMessages: [
        {
          id: "nq1",
          channel: "narrator",
          role: "user",
          content: "Explain search",
          contextStepIndex: 2,
          timestamp: "2026-12-08T00:00:02.500Z"
        },
        {
          id: "na1",
          channel: "narrator",
          role: "assistant",
          content: "Answer on step 6",
          contextStepIndex: 5,
          timestamp: "2026-12-08T00:00:05.500Z"
        }
      ]
    };
    await writeFile(join(sessionsDir, `${sessionId}.json`), JSON.stringify(savedSession, null, 2), "utf8");

    const srv = await startServer({
      port: 0,
      repoRoot: repo,
      configPath: join(dir, "config.json"),
      dshHome: join(dir, "dsh"),
      sessionsDir
    });
    try {
      const loadRes = await fetch(`${srv.url}/api/sessions/${sessionId}/load`, { method: "POST" });
      expect(loadRes.status).toBe(200);
      const loaded = (await loadRes.json()) as { session: TourSession };
      expect(loaded.session.filteredNoiseCount).toBe(2);
      expect(loaded.session.steps.map(({ id, index }) => [id, index])).toEqual([
        ["step:0", 0],
        ["step:2", 1],
        ["step:3", 2],
        ["step:5", 3]
      ]);
      expect(loaded.session.actorMessages).toMatchObject([
        { id: "u1" },
        { id: "a1", stepRange: { from: 0, to: 1 } },
        { id: "u2" },
        { id: "a2", stepRange: { from: 2, to: 3 } }
      ]);
      expect(loaded.session.narratorMessages).toMatchObject([
        { id: "nq1", contextStepIndex: 1 },
        { id: "na1", contextStepIndex: 3 }
      ]);
      // Active index 4 (pruned) snaps cleanly forward to kept index 3 ("step:5")
      expect(loaded.session.activeStepIndex).toBe(3);
    } finally {
      await srv.close();
    }
  });

  it("resets pending narration status on abort/load, broadcasts session.noise, strips oversized disk images, handles HEAD /, and validates narrate-batch", async () => {
    const dir = await mkdtemp(join(import.meta.dirname, ".state-hardening-"));
    tempRoots.push(dir);
    const repo = join(dir, "repo");
    const sessionsDir = join(dir, "sessions");
    const webDist = join(dir, "web");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(webDist, { recursive: true });
    await writeFile(join(repo, "src", "app.ts"), "export const x = 1;\n", "utf8");
    await writeFile(join(webDist, "index.html"), "<!doctype html><main>ThoughtTour</main>", "utf8");

    const pendingSessionId = "pending-heal-1";
    const pendingSession: TourSession = {
      id: pendingSessionId,
      title: "Pending heal",
      task: "Check app",
      sourceKind: "local-guided",
      repoRoot: repo,
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:01.000Z",
      steps: [
        makeStep({
          id: "step:0",
          index: 0,
          toolName: "read_file",
          toolArgs: { path: "src/app.ts", startLine: 1, limit: 10 },
          toolOutputPreview: "1: export const x = 1;",
          primaryFile: "src/app.ts",
          targetFiles: ["src/app.ts"],
          narrator: { source: "heuristic", status: "pending", title: "读取 app.ts", why: "检查", whatFound: "导出 x" }
        })
      ]
    };
    await writeFile(join(sessionsDir, `${pendingSessionId}.json`), JSON.stringify(pendingSession), "utf8");

    const srv = await startServer({
      port: 0,
      repoRoot: repo,
      configPath: join(dir, "config.json"),
      dshHome: join(dir, "dsh"),
      sessionsDir,
      webDist
    });
    const wsEvents: ServerWsEvent[] = [];
    let ws: WebSocket | undefined;
    let serverClosed = false;
    try {
      // 1. HEAD / returns 200 with Cache-Control: no-store and empty body
      const headRes = await fetch(`${srv.url}/`, { method: "HEAD" });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("cache-control")).toBe("no-store");
      expect(await headRes.text()).toBe("");

      // Configure manual narrator for abort test
      await fetch(srv.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          narrator: { source: "manual", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-fixture-narrator-key", model: "m", enabled: true }
        })
      });

      ws = new WebSocket(`${srv.url.replace("http://", "ws://")}/ws?role=web`);
      await once(ws, "open");
      ws.on("message", (raw) => {
        wsEvents.push(JSON.parse(String(raw)) as ServerWsEvent);
      });

      // 2. loadSavedSession heals persisted "pending" narrator status -> "ready"
      const loadRes = await fetch(`${srv.url}/api/sessions/${pendingSessionId}/load`, { method: "POST" });
      expect(loadRes.status).toBe(200);
      const loaded = (await loadRes.json()) as { session: TourSession };
      expect(loaded.session.steps[0].narrator.status).toBe("ready");

      // 3. Aborting in-flight narrate() resets status from "pending" back to "ready"
      let releaseNarration!: () => void;
      const hold = new Promise<void>((resolveHold) => {
        releaseNarration = resolveHold;
      });
      vi.spyOn(srv.state.narrator, "narrateWithLlm").mockImplementation(async (_input, _cfg, signal) => {
        await Promise.race([
          hold,
          new Promise<void>((resolveAbort) => signal?.addEventListener("abort", () => resolveAbort(), { once: true }))
        ]);
        return { ...pendingSession.steps[0].narrator, source: "llm", status: "ready" };
      });
      const abortController = new AbortController();
      const pendingNarrate = srv.state.narrate(srv.state.session!, 0, abortController.signal);
      await vi.waitFor(() => expect(srv.state.session?.steps[0].narrator.status).toBe("pending"));
      abortController.abort();
      releaseNarration();
      await pendingNarrate;
      expect(srv.state.session?.steps[0].narrator.status).toBe("ready");
      await vi.waitFor(() =>
        expect(wsEvents).toContainEqual({ type: "step.narration_status", stepIndex: 0, status: "ready" })
      );

      // 4. recordFilteredNoise broadcasts live session.noise
      srv.state.recordFilteredNoise(
        srv.state.session!,
        makeStep({ id: "noise-1", index: 1, toolName: "read_file" }),
        { reason: "loop-repeat", detail: "Repeated read" }
      );
      await vi.waitFor(() =>
        expect(wsEvents).toContainEqual(
          expect.objectContaining({
            type: "session.noise",
            filteredNoiseCount: 1,
            filteredNoiseBreakdown: { "loop-repeat": 1 }
          })
        )
      );

      // 5. narrate-batch validation rejects invalid undefined entries and >500 stepIndices
      const undefRes = await fetch(`${srv.url}/api/steps/narrate-batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stepIndices: [null] })
      });
      expect(undefRes.status).toBe(400);
      const hugeRes = await fetch(`${srv.url}/api/steps/narrate-batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stepIndices: Array.from({ length: 501 }, (_, i) => i) })
      });
      expect(hugeRes.status).toBe(400);

      // 6. Chat attachment persistence strips >256 KiB image dataUrl on disk while keeping memory & small images intact
      vi.spyOn(srv.state.narrator, "chat").mockResolvedValue({ content: "Image analyzed", source: "heuristic" });
      const bigDataUrl = "data:image/png;base64," + "A".repeat(270 * 1024);
      const smallDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const chatRes = await fetch(`${srv.url}/api/chat/narrator`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Compare images",
          attachments: [
            { id: "big-img", kind: "image", name: "big.png", mimeType: "image/png", size: 200000, dataUrl: bigDataUrl },
            { id: "small-img", kind: "image", name: "small.png", mimeType: "image/png", size: 100, dataUrl: smallDataUrl }
          ]
        })
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as { userMessage: ChatMessage };
      expect(chatJson.userMessage.attachments?.[0]?.dataUrl).toBe(bigDataUrl);
      expect(chatJson.userMessage.attachments?.[1]?.dataUrl).toBe(smallDataUrl);

      ws.close();
      ws = undefined;
      await srv.close();
      serverClosed = true;
      const persisted = JSON.parse(
        await readFile(join(sessionsDir, `${pendingSessionId}.json`), "utf8")
      ) as TourSession;
      const diskAtts = persisted.narratorMessages?.find((m) => m.id === chatJson.userMessage.id)?.attachments ?? [];
      expect(diskAtts[0]?.kind).toBe("image");
      expect(diskAtts[0]?.dataUrl).toBeUndefined();
      expect(diskAtts[0]?.truncated).toBe(true);
      expect(diskAtts[1]?.dataUrl).toBe(smallDataUrl);
    } finally {
      vi.restoreAllMocks();
      ws?.close();
      if (!serverClosed) {
        await srv.close();
      }
    }
  });

  it("serves GET /api/workspace/git-diff across scopes without an active session while blocking secrets and unsafe refs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thought-tour-ws-git-diff-"));
    const repo = join(dir, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    const runGit = promisify(execFile);
    const git = (...args: string[]) =>
      runGit("git", args, { cwd: repo, windowsHide: true }).then(({ stdout }) => stdout);

    await git("init");
    await git("config", "user.name", "Test User");
    await git("config", "user.email", "test@example.com");
    await writeFile(join(repo, "src/app.ts"), "export const version = 1;\n", "utf8");
    await git("add", "src/app.ts");
    await git("commit", "-m", "initial");

    // Second commit so HEAD~1..HEAD has real diff
    await writeFile(join(repo, "src/app.ts"), "export const version = 2;\n", "utf8");
    await git("add", "src/app.ts");
    await git("commit", "-m", "bump version");

    // Staged edit + unstaged edit + untracked text file + secret .env file
    await writeFile(join(repo, "src/app.ts"), "export const version = 3;\nexport const staged = true;\n", "utf8");
    await git("add", "src/app.ts");
    await writeFile(join(repo, "src/app.ts"), "export const version = 3;\nexport const staged = true;\nexport const unstaged = true;\n", "utf8");
    await writeFile(join(repo, "src/new-feature.ts"), "export const added = 'hello';\n", "utf8");
    await writeFile(join(repo, ".env"), "API_KEY=sk-super-secret-value\n", "utf8");

    const srv = await startServer({
      port: 0,
      repoRoot: repo,
      configPath: join(dir, "config.json"),
      dshHome: join(dir, "dsh"),
      sessionsDir: join(dir, "sessions")
    });
    try {
      // No active session — endpoint still works from workspace repoRoot!
      expect(srv.state.session).toBeNull();

      // 1. Default worktree scope: includes staged+unstaged + untracked, omits .env
      const wtRes = await fetch(`${srv.url}/api/workspace/git-diff`);
      expect(wtRes.status).toBe(200);
      const wt = (await wtRes.json()) as WorkspaceGitDiffResponse;
      expect(wt.available).toBe(true);
      expect(wt.scope).toBe("worktree");
      expect(wt.omittedSecretCount).toBeGreaterThanOrEqual(1);
      expect(wt.diff?.files.map((f) => f.filePath).sort()).toEqual(["src/app.ts", "src/new-feature.ts"]);
      expect(wt.diff?.unifiedDiff).not.toContain("sk-super-secret-value");

      // 2. Staged scope: only staged changes in src/app.ts
      const stagedRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=staged`);
      expect(stagedRes.status).toBe(200);
      const staged = (await stagedRes.json()) as WorkspaceGitDiffResponse;
      expect(staged.diff?.files.map((f) => f.filePath)).toEqual(["src/app.ts"]);
      expect(staged.diff?.unifiedDiff).toContain("staged = true");
      expect(staged.diff?.unifiedDiff).not.toContain("unstaged = true");

      // 3. Unstaged scope: unstaged hunk + untracked new file
      const unstagedRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=unstaged`);
      expect(unstagedRes.status).toBe(200);
      const unstaged = (await unstagedRes.json()) as WorkspaceGitDiffResponse;
      expect(unstaged.diff?.files.map((f) => f.filePath).sort()).toEqual(["src/app.ts", "src/new-feature.ts"]);
      expect(unstaged.diff?.unifiedDiff).toContain("unstaged = true");

      // 4. HEAD commit scope: version 1 -> 2
      const headRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=head`);
      expect(headRes.status).toBe(200);
      const head = (await headRes.json()) as WorkspaceGitDiffResponse;
      expect(head.diff?.files.map((f) => f.filePath)).toEqual(["src/app.ts"]);
      expect(head.diff?.unifiedDiff).toContain("-export const version = 1;");
      expect(head.diff?.unifiedDiff).toContain("+export const version = 2;");

      // 5. Custom ref range + option-injection guard
      const refRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=ref&ref=${encodeURIComponent("HEAD~1..HEAD")}`);
      expect(refRes.status).toBe(200);
      const refBody = (await refRes.json()) as WorkspaceGitDiffResponse;
      expect(refBody.available).toBe(true);
      expect(refBody.diff?.totalAdditions).toBe(1);

      const badRefRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=ref&ref=${encodeURIComponent("--output=/tmp/evil")}`);
      expect(badRefRes.status).toBe(400);

      const badScopeRes = await fetch(`${srv.url}/api/workspace/git-diff?scope=bogus`);
      expect(badScopeRes.status).toBe(400);
    } finally {
      await srv.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
