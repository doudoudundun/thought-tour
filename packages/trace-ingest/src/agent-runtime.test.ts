import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scanCodeGraph } from "@thought-tour/code-graph";
import type { LlmCallTelemetry, TourStep } from "@thought-tour/shared";
import {
  compactActorHistory,
  observeTool,
  PrefixStableContextManager,
  runLocalGuidedTask,
  runOpenCotTask,
  ToolCallGuard
} from "./index.js";

const dirs: string[] = [];

async function makeFixtureRepo(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".runtime-fixture-"));
  dirs.push(root);
  await mkdir(join(root, "src/core"), { recursive: true });
  await writeFile(
    join(root, "src/core/alpha.ts"),
    [
      "export function computeAlpha(n: number): number {",
      "  return n * 2;",
      "}",
      "// pad lines",
      "export function secondAlpha(): string {",
      '  return "alpha";',
      "}"
    ].join("\n")
  );
  await writeFile(
    join(root, "src/core/beta.ts"),
    [
      'import { computeAlpha } from "./alpha.js";',
      "export function computeBeta(n: number): number {",
      "  return computeAlpha(n) + 1;",
      "}"
    ].join("\n")
  );
  await writeFile(
    join(root, "src/entry.ts"),
    [
      'import { computeBeta } from "./core/beta.js";',
      "export function runEntry(): number {",
      "  return computeBeta(3);",
      "}"
    ].join("\n")
  );
  return root;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Agent runtime: PrefixStableContextManager, ToolCallGuard & OpenCoT runner", () => {
  it("preserves KV-cache prefix stability across epochs and beats legacy in-place compaction", () => {
    const manager = new PrefixStableContextManager({ hardBudgetChars: 5_000, keepRecentMessages: 4 });
    const history: Array<Record<string, unknown>> = [
      { role: "system", content: "System prompt" },
      { role: "user", content: "Trace computeAlpha callers" }
    ];

    let legacyStable = 0;
    let prevLegacy: Array<Record<string, unknown>> = [];

    for (let turn = 0; turn < 16; turn++) {
      history.push({ role: "assistant", content: null, tool_calls: [{ id: `c${turn}` }] });
      const content = `Finding_${turn}: symbol computeAlpha at src/core/alpha.ts ` + "z".repeat(950);
      history.push({ role: "tool", tool_call_id: `c${turn}`, content });

      manager.recordObservation({
        toolName: "read_symbol",
        files: ["src/core/alpha.ts"],
        symbolName: "computeAlpha",
        summary: `Read turn ${turn}`,
        outputPreview: content
      });
      manager.prepareMessages(history, false);

      const legacyView = compactActorHistory(history, false, 5_000);
      if (
        prevLegacy.length > 0 &&
        legacyView.length >= prevLegacy.length &&
        prevLegacy.every((item, idx) => JSON.stringify(item) === JSON.stringify(legacyView[idx]))
      ) {
        legacyStable++;
      }
      prevLegacy = legacyView;
    }

    const finalView = manager.prepareMessages(history, false);
    expect(finalView.some((m) => m.role === "user" && m.content === "Trace computeAlpha callers")).toBe(true);
    expect(finalView.some((m) => typeof m.content === "string" && m.content.includes("Working Memory Checkpoint"))).toBe(true);

    const stats = manager.getStats();
    expect(stats.epochCount).toBeGreaterThanOrEqual(1);
    expect(stats.prefixStableTurns).toBeGreaterThan(legacyStable);
    expect(stats.preservedFilesCount).toBe(1);
    expect(stats.preservedSymbolsCount).toBe(1);
  });

  it("caches identical read-only calls, catches doom loops, and flags sequential file paging", async () => {
    const guard = new ToolCallGuard();
    let invocations = 0;
    const rawRead = async () => {
      invocations++;
      return {
        phase: "read" as const,
        actionKind: "read" as const,
        summary: "Read file",
        output: "1: export const x = 1;",
        files: ["src/a.ts"]
      };
    };

    const first = await guard.run("read_file", { path: "src/a.ts", startLine: 1 }, rawRead);
    expect(first.cacheHit).toBe(false);
    expect(first.loopGuardTriggered).toBe(false);
    expect(first.observation.output).toBe("1: export const x = 1;");

    // Different key order still hits identical canonical cache key.
    const dup = await guard.run("read_file", { startLine: 1, path: "src/a.ts" }, rawRead);
    expect(invocations).toBe(1);
    expect(dup.cacheHit).toBe(true);
    expect(dup.loopGuardTriggered).toBe(true);
    expect(dup.observation.output).toContain("[Loop Guard: cached identical read_file call #2");

    // Sequential paging across different startLines on same file triggers paging advisory on 3rd distinct read.
    await guard.run("read_file", { path: "src/a.ts", startLine: 10 }, rawRead);
    const thirdDistinct = await guard.run("read_file", { path: "src/a.ts", startLine: 20 }, rawRead);
    expect(thirdDistinct.cacheHit).toBe(false);
    expect(thirdDistinct.loopGuardTriggered).toBe(true);
    expect(thirdDistinct.observation.output).toContain("Prefer read_symbol or find_references");
    expect(guard.getStats()).toMatchObject({ cacheHits: 1, duplicateCalls: 1, loopGuardsTriggered: 2 });
  });

  it("runs pack_context, executes multiple tool calls in deterministic order, intercepts duplicates, and emits telemetry", async () => {
    const repo = await makeFixtureRepo();
    const graph = await scanCodeGraph(repo);
    const packed = await observeTool("pack_context", { query: "computeAlpha", budgetTokens: 800 }, graph);
    expect(packed.actionKind).toBe("grep");
    expect(packed.output).toContain("src/core/alpha.ts");
    expect(packed.searchHits?.length).toBeGreaterThan(0);

    const completion = (message: object, usage?: object) =>
      new Response(JSON.stringify({ choices: [{ message }], usage }));

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        completion(
          {
            tool_calls: [
              { id: "t0", type: "function", function: { name: "pack_context", arguments: JSON.stringify({ query: "computeBeta" }) } },
              { id: "t1", type: "function", function: { name: "read_symbol", arguments: JSON.stringify({ name: "computeAlpha" }) } },
              { id: "t2", type: "function", function: { name: "read_symbol", arguments: JSON.stringify({ name: "computeAlpha" }) } }
            ]
          },
          { prompt_tokens: 420, completion_tokens: 90, prompt_tokens_details: { cached_tokens: 100 } }
        )
      )
      .mockResolvedValueOnce(
        completion(
          { content: "Confirmed computeBeta calls computeAlpha." },
          { prompt_tokens: 980, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 380 } }
        )
      );
    vi.stubGlobal("fetch", fetchMock);

    const telemetry: LlmCallTelemetry[] = [];
    const emitted: TourStep[] = [];
    const steps = await runOpenCotTask({
      task: "Trace computeBeta",
      repoRoot: repo,
      graph,
      onStep: (s) => {
        emitted.push(s);
      },
      onTelemetry: (entry) => {
        telemetry.push(entry);
      },
      endpoint: { baseUrl: "http://localhost/v1", apiKey: "fixture-key", model: "fixture-model" }
    });

    expect(steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(steps[0].transitionLabel).toBe("图谱召回");
    expect(steps[1].transitionLabel).toBe("精读 computeAlpha");
    expect(steps[2].toolOutputPreview).toContain("[Loop Guard:");
    expect(steps[3].assistantText).toBe("Confirmed computeBeta calls computeAlpha.");
    expect(emitted).toHaveLength(4);

    expect(telemetry).toHaveLength(2);
    expect(telemetry[0]).toMatchObject({
      role: "actor",
      promptTokens: 420,
      cachedTokens: 100,
      completionTokens: 90,
      toolCallCount: 3,
      cacheHits: 1,
      loopGuardsTriggered: 1,
      status: "ok"
    });
    expect(telemetry[1]).toMatchObject({
      role: "actor",
      promptTokens: 980,
      cachedTokens: 380,
      completionTokens: 45,
      toolCallCount: 0
    });
  });

  it("reconstructs frozen fork prefix, seeds loop-guard cache, and supports Responses API + local-guided forks", async () => {
    const repo = await makeFixtureRepo();
    const graph = await scanCodeGraph(repo, { cache: false });

    const prefixStep: TourStep = {
      id: "step:0",
      index: 0,
      timestamp: "2026-12-06T12:00:00Z",
      phase: "read",
      actionKind: "read",
      toolName: "read_symbol",
      toolArgs: { name: "computeAlpha" },
      toolSummary: "Read symbol computeAlpha in src/core/alpha.ts",
      toolOutputPreview: "1: export function computeAlpha(n: number): number { return n * 2; }",
      rawReasoning: "Check alpha first",
      targetFiles: ["src/core/alpha.ts"],
      primaryFile: "src/core/alpha.ts",
      blastRadiusFiles: ["src/core/beta.ts"],
      narrator: { source: "heuristic", status: "ready", title: "Alpha", why: "", whatFound: "" }
    };

    const requests: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push(parsed);
      const turn = requests.length - 1;
      if (turn === 0) {
        return new Response(
          JSON.stringify({
            output: [
              {
                type: "function_call",
                call_id: "resp_call_0",
                name: "read_symbol",
                arguments: JSON.stringify({ name: "computeAlpha" })
              },
              {
                type: "function_call",
                call_id: "resp_call_1",
                name: "find_references",
                arguments: JSON.stringify({ name: "computeAlpha" })
              }
            ],
            usage: { input_tokens: 500, output_tokens: 40, input_tokens_details: { cached_tokens: 200 } }
          })
        );
      }
      return new Response(
        JSON.stringify({
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Pivoted to computeBeta caller." }]
            }
          ],
          usage: { input_tokens: 650, output_tokens: 30, input_tokens_details: { cached_tokens: 450 } }
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const forkedSteps = await runOpenCotTask({
      task: "Trace computeAlpha callers",
      repoRoot: repo,
      graph,
      stepOffset: 1,
      forkPrefixSteps: [prefixStep],
      forkGuidance: "Inspect src/core/beta.ts callers instead of rereading alpha.",
      onStep: () => undefined,
      endpoint: {
        baseUrl: "http://localhost/v1",
        apiKey: "fixture-key",
        model: "fixture-responses",
        apiStyle: "openai-responses"
      }
    });

    expect(forkedSteps.map((s) => s.index)).toEqual([1, 2, 3]);
    expect(forkedSteps[0].toolOutputPreview).toContain("[Loop Guard: cached identical read_symbol call #2");
    expect(forkedSteps[1].toolName).toBe("find_references");
    expect(forkedSteps[2].assistantText).toBe("Pivoted to computeBeta caller.");

    const firstInput = requests[0].input as Array<Record<string, unknown>>;
    expect(firstInput.some((item) => item.type === "function_call" && item.name === "read_symbol")).toBe(true);
    expect(firstInput.some((item) => item.type === "function_call_output")).toBe(true);
    expect(
      firstInput.some(
        (item) => item.role === "user" && String(item.content).includes("[Time-Travel Fork at Step #2]")
      )
    ).toBe(true);

    const guidedForkSteps = await runLocalGuidedTask({
      task: "Trace computeAlpha callers",
      repoRoot: repo,
      graph,
      stepOffset: 1,
      forkPrefixSteps: [prefixStep],
      forkGuidance: "Inspect src/core/beta.ts",
      onStep: () => undefined
    });
    expect(guidedForkSteps[0].index).toBe(1);
    expect(guidedForkSteps[0].toolName).toBe("pack_context");
    expect(guidedForkSteps.some((s) => s.primaryFile === "src/core/beta.ts")).toBe(true);
  });
});
