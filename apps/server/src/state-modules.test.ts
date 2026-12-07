import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  buildSessionOtelTrace,
  estimateCallCostUsd,
  validateOtelTracePayload,
  type ChatMessage,
  type CodeGraph,
  type ServerWsEvent,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { ChatStreamBuffer } from "./chat-stream.js";
import { buildNarratorInput } from "./narration-scheduler.js";
import { SecretVault } from "./secrets.js";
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
  afterEach(() => {
    vi.useRealTimers();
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
});
