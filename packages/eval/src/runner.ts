import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  distillMemoriesFromSession,
  estimateTokens,
  packGraphContext,
  recallRepoMemories,
  scanCodeGraph
} from "@thought-tour/code-graph";
import {
  analyzeTrajectoryDiagnostics,
  answerNarratorQuestion,
  computeTrajectoryDiff,
  generateLlmNarratorNote,
  loadDissectionSkills,
  resolveDissectionSkill,
  verifyNarratorNote,
  type NarratorLlmConfig
} from "@thought-tour/narrator";
import {
  buildSessionOtelTrace,
  estimateCallCostUsd,
  formatUsd,
  validateOtelTracePayload,
  type CodeGraph,
  type LlmCallTelemetry,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import {
  compactActorHistory,
  PrefixStableContextManager,
  runOpenCotTask
} from "@thought-tour/trace-ingest";
import { buildGroundingDataset, DIAGNOSTICS_CORPUS, GRAPH_RETRIEVAL_CASES } from "./datasets.js";
import { runGoldenTraceBenchmark, type GoldenTraceBenchmarkResult } from "./golden-traces.js";
import {
  runJudgeAndParetoBenchmark,
  runLiveMultiModelMatrix,
  type JudgeAndParetoBenchmarkResult,
  type LiveMatrixTarget,
  type LiveMultiModelMatrixResult
} from "./model-matrix.js";

export interface EvalReport {
  generatedAt: string;
  repoRoot: string;
  graphSummary: {
    filesIndexed: number;
    edgesCount: number;
    symbolEdgesCount: number;
    modulesCount: number;
  };
  compactionAblation: {
    turnsEvaluated: number;
    hardBudgetChars: number;
    epochRollovers: number;
    legacyPrefixStableRatio: number;
    newPrefixStableRatio: number;
    rawPeakChars: number;
    newFinalChars: number;
    avgCharReductionPct: number;
    legacyCriticalEntityRetention: number;
    newCriticalEntityRetention: number;
  };
  graphRetrievalAblation: {
    queriesEvaluated: number;
    literalRecallAt5: number;
    literalRecallAt8: number;
    literalMrr: number;
    naivePprRecallAt5: number;
    naivePprRecallAt8: number;
    naivePprMrr: number;
    pprRecallAt5: number;
    pprRecallAt8: number;
    pprMrr: number;
    avgBudgetUtilizationPct: number;
  };
  graphCacheBenchmark: {
    filesIndexed: number;
    coldScanMs: number;
    warmHitScanMs: number;
    warmSpeedupRatio: number;
    warmHitReusedFiles: number;
    warmHitReparsedFiles: number;
    graphEquivalent: boolean;
    partialTempFiles: number;
    partialScanMs: number;
    partialReusedFiles: number;
    partialReparsedFiles: number;
  };
  forkCounterfactualBenchmark: {
    divergenceStepIndex: number;
    parentHealthScore: number;
    forkedHealthScore: number;
    healthScoreDelta: number;
    parentSteps: number;
    forkedSteps: number;
    resolvedAntiPatterns: string[];
    prefixCacheHitsSaved: number;
    verdict: string;
  };
  groundingVerifier: {
    totalCases: number;
    precision: number;
    recall: number;
    f1: number;
    falsePositiveRate: number;
    cleanAvgScore: number;
    hallucinatedAvgScore: number;
  };
  trajectoryDiagnosticsAndRuntime: {
    antiPatternPrecision: number;
    antiPatternRecall: number;
    antiPatternF1: number;
    serialWallMs: number;
    parallelWallMs: number;
    parallelSpeedupRatio: number;
    toolCallsSavedByCache: number;
    loopGuardsTriggered: number;
  };
  selfRepairAndAgenticChat: {
    selfRepairCases: number;
    firstPassGroundingScore: number;
    postRepairGroundingScore: number;
    selfRepairRecoveryRate: number;
    agenticChatMultiHopPassRate: number;
    avgTtftMs: number;
    avgToolTracesPerChat: number;
  };
  goldenTraceBenchmark: GoldenTraceBenchmarkResult;
  memoryAndOtelBenchmark: {
    distilledEntries: number;
    freshRecallHitRate: number;
    staleInvalidatedCount: number;
    staleLeakRate: number;
    untouchedRetentionRate: number;
    otelValid: boolean;
    otelSpanCount: number;
    sessionCostUsd: number;
    sessionCacheSavingsUsd: number;
  };
  judgeAndParetoBenchmark: JudgeAndParetoBenchmarkResult;
  liveCheck?: {
    enabled: boolean;
    model?: string;
    noteGroundingScore?: number;
    noteRepairAttempts?: number;
    latencyMs?: number;
    error?: string;
  };
  liveMatrix?: LiveMultiModelMatrixResult;
}

function round(val: number, digits = 3): number {
  return Number(val.toFixed(digits));
}

function runCompactionAblation() {
  const hardBudgetChars = 48_000;
  const turnsEvaluated = 28;
  const manager = new PrefixStableContextManager({ hardBudgetChars, keepRecentMessages: 8 });
  const criticalEntities = [
    "apps/server/src/state.ts",
    "WorkbenchState",
    "apps/server/src/narration-scheduler.ts",
    "NarrationScheduler",
    "packages/code-graph/src/analyzer.ts",
    "computeBlastRadius"
  ];

  const rawHistory: Array<Record<string, unknown>> = [
    { role: "system", content: "Explore the repository carefully and verify all callers." },
    { role: "user", content: "Trace how WorkbenchState coordinates narration and blast radius" }
  ];

  let prevLegacy: Array<Record<string, unknown>> = [];
  let legacyPrefixStableTurns = 0;
  let totalRawChars = 0;
  let totalNewChars = 0;
  let finalLegacy: Array<Record<string, unknown>> = [];
  let finalNew: Array<Record<string, unknown>> = [];

  for (let t = 0; t < turnsEvaluated; t++) {
    const file = t % 3 === 0 ? "apps/server/src/state.ts" : t % 3 === 1 ? "apps/server/src/narration-scheduler.ts" : "packages/code-graph/src/analyzer.ts";
    const symbol = t % 3 === 0 ? "WorkbenchState" : t % 3 === 1 ? "NarrationScheduler" : "computeBlastRadius";
    rawHistory.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call_${t}`, type: "function", function: { name: "read_symbol", arguments: JSON.stringify({ name: symbol }) } }]
    });
    const filler = " line_body();".repeat(260);
    const content = `// Turn ${t} evidence for ${symbol} in ${file}\n` + filler + `\n// end ${symbol}`;
    rawHistory.push({ role: "tool", tool_call_id: `call_${t}`, content });

    manager.recordObservation({
      toolName: "read_symbol",
      files: [file],
      symbolName: symbol,
      summary: `Read symbol ${symbol} in ${file}`,
      outputPreview: content
    });

    const newView = manager.prepareMessages(rawHistory, false);
    const legacyView = compactActorHistory(rawHistory, false, hardBudgetChars);
    totalRawChars += JSON.stringify(rawHistory).length;
    totalNewChars += JSON.stringify(newView).length;

    if (
      prevLegacy.length > 0 &&
      legacyView.length >= prevLegacy.length &&
      prevLegacy.every((item, i) => JSON.stringify(item) === JSON.stringify(legacyView[i]))
    ) {
      legacyPrefixStableTurns++;
    }
    prevLegacy = legacyView;
    finalLegacy = legacyView;
    finalNew = newView;
  }

  const legacyText = JSON.stringify(finalLegacy);
  const newText = JSON.stringify(finalNew);
  const retained = (text: string) =>
    criticalEntities.filter((e) => text.includes(e)).length / criticalEntities.length;

  const stats = manager.getStats();
  const opportunities = Math.max(1, turnsEvaluated - 1);
  return {
    turnsEvaluated,
    hardBudgetChars,
    epochRollovers: stats.epochCount,
    legacyPrefixStableRatio: round(legacyPrefixStableTurns / opportunities),
    newPrefixStableRatio: round(stats.prefixStableTurns / opportunities),
    rawPeakChars: JSON.stringify(rawHistory).length,
    newFinalChars: newText.length,
    avgCharReductionPct: round(((totalRawChars - totalNewChars) / Math.max(1, totalRawChars)) * 100, 1),
    legacyCriticalEntityRetention: round(retained(legacyText)),
    newCriticalEntityRetention: round(retained(newText))
  };
}

function runGraphRetrievalAblation(graph: CodeGraph) {
  let sumLitR5 = 0;
  let sumLitR8 = 0;
  let sumLitMrr = 0;
  let sumNaiveR5 = 0;
  let sumNaiveR8 = 0;
  let sumNaiveMrr = 0;
  let sumPprR5 = 0;
  let sumPprR8 = 0;
  let sumPprMrr = 0;
  let sumBudgetUtil = 0;

  for (const c of GRAPH_RETRIEVAL_CASES) {
    const needle = c.literalNeedle.toLowerCase();
    // Baseline: literal path/symbol substring rank without PPR graph propagation or edge weights
    const literalRanked = graph.nodes
      .map((node) => {
        const hitPath = node.id.toLowerCase().includes(needle) ? 2 : 0;
        const hitSym = node.symbols.some((s) => s.name.toLowerCase().includes(needle)) ? 1 : 0;
        return { file: node.id, hits: hitPath + hitSym };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.file.localeCompare(b.file))
      .map((x) => x.file);

    const naivePacked = packGraphContext(graph, {
      query: c.query,
      focusFiles: c.focusFiles,
      budgetTokens: 2000,
      maxFiles: 10,
      hubDamping: false
    });
    const packed = packGraphContext(graph, {
      query: c.query,
      focusFiles: c.focusFiles,
      budgetTokens: 2000,
      maxFiles: 10,
      hubDamping: true
    });
    const naiveRanked = naivePacked.files.map((f) => f.file);
    const pprRanked = packed.files.map((f) => f.file);
    sumBudgetUtil += (packed.usedTokens / packed.budgetTokens) * 100;

    const evalList = (ranked: readonly string[]) => {
      const expected = new Set(c.expectedFiles);
      const top5 = ranked.slice(0, 5);
      const top8 = ranked.slice(0, 8);
      const r5 = top5.filter((f) => expected.has(f)).length / expected.size;
      const r8 = top8.filter((f) => expected.has(f)).length / expected.size;
      const firstIdx = ranked.findIndex((f) => expected.has(f));
      const mrr = firstIdx >= 0 ? 1 / (firstIdx + 1) : 0;
      return { r5, r8, mrr };
    };

    const lit = evalList(literalRanked);
    const naive = evalList(naiveRanked);
    const ppr = evalList(pprRanked);
    sumLitR5 += lit.r5;
    sumLitR8 += lit.r8;
    sumLitMrr += lit.mrr;
    sumNaiveR5 += naive.r5;
    sumNaiveR8 += naive.r8;
    sumNaiveMrr += naive.mrr;
    sumPprR5 += ppr.r5;
    sumPprR8 += ppr.r8;
    sumPprMrr += ppr.mrr;
  }

  const n = GRAPH_RETRIEVAL_CASES.length;
  return {
    queriesEvaluated: n,
    literalRecallAt5: round(sumLitR5 / n),
    literalRecallAt8: round(sumLitR8 / n),
    literalMrr: round(sumLitMrr / n),
    naivePprRecallAt5: round(sumNaiveR5 / n),
    naivePprRecallAt8: round(sumNaiveR8 / n),
    naivePprMrr: round(sumNaiveMrr / n),
    pprRecallAt5: round(sumPprR5 / n),
    pprRecallAt8: round(sumPprR8 / n),
    pprMrr: round(sumPprMrr / n),
    avgBudgetUtilizationPct: round(sumBudgetUtil / n, 1)
  };
}

async function runGraphCacheBenchmark(repoRoot: string) {
  const cacheDir = await mkdtemp(join(tmpdir(), "tt-eval-gcache-"));
  const partialRepo = await mkdtemp(join(tmpdir(), "tt-eval-pcache-"));
  try {
    const cachePath = join(cacheDir, "graph-cache.json");
    const t0 = performance.now();
    const cold = await scanCodeGraph(repoRoot, { cachePath });
    const coldScanMs = Math.max(1, Math.round(performance.now() - t0));

    const t1 = performance.now();
    const warm = await scanCodeGraph(repoRoot, { cachePath });
    const warmHitScanMs = Math.max(1, Math.round(performance.now() - t1));

    const graphEquivalent =
      JSON.stringify(cold.nodes) === JSON.stringify(warm.nodes) &&
      JSON.stringify(cold.edges) === JSON.stringify(warm.edges) &&
      JSON.stringify(cold.symbolEdges ?? []) === JSON.stringify(warm.symbolEdges ?? []) &&
      JSON.stringify(cold.modules) === JSON.stringify(warm.modules) &&
      JSON.stringify(cold.entryPoints) === JSON.stringify(warm.entryPoints) &&
      JSON.stringify(cold.blueprint ?? null) === JSON.stringify(warm.blueprint ?? null);

    const partialTempFiles = 60;
    await mkdir(join(partialRepo, "src"), { recursive: true });
    await Promise.all(
      Array.from({ length: partialTempFiles }, (_, idx) =>
        writeFile(
          join(partialRepo, `src/m${idx}.ts`),
          `export function fn${idx}(n: number): number { return n + ${idx}; }\n`
        )
      )
    );
    await scanCodeGraph(partialRepo);
    await writeFile(
      join(partialRepo, "src/m0.ts"),
      "export function fn0(n: number): number { return n * 2; }\nexport const editedFlag = true;\n"
    );
    const t2 = performance.now();
    const partial = await scanCodeGraph(partialRepo);
    const partialScanMs = Math.max(1, Math.round(performance.now() - t2));

    return {
      filesIndexed: cold.nodes.length,
      coldScanMs,
      warmHitScanMs,
      warmSpeedupRatio: round(coldScanMs / Math.max(1, warmHitScanMs), 2),
      warmHitReusedFiles: warm.cacheStats?.reusedFiles ?? 0,
      warmHitReparsedFiles: warm.cacheStats?.reparsedFiles ?? 0,
      graphEquivalent,
      partialTempFiles,
      partialScanMs,
      partialReusedFiles: partial.cacheStats?.reusedFiles ?? 0,
      partialReparsedFiles: partial.cacheStats?.reparsedFiles ?? 0
    };
  } finally {
    await Promise.all([
      rm(cacheDir, { recursive: true, force: true }),
      rm(partialRepo, { recursive: true, force: true })
    ]);
  }
}

async function runForkCounterfactualBenchmark(repoRoot: string, graph: CodeGraph) {
  const mkStep = (index: number, patch: Partial<TourStep>): TourStep => ({
    id: `fork-eval:${index}`,
    index,
    timestamp: "2026-12-06T12:00:00Z",
    phase: "read",
    actionKind: "read",
    toolSummary: `Step ${index}`,
    rawReasoning: "Trace server flow",
    targetFiles: [],
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: `Step ${index}`, why: "", whatFound: "" },
    ...patch
  });

  const prefixSteps: TourStep[] = [
    mkStep(0, {
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: {},
      toolSummary: "Inspect repository architecture overview",
      toolOutputPreview: "Repository overview"
    }),
    mkStep(1, {
      toolName: "read_symbol",
      toolArgs: { name: "WsClientHub" },
      toolSummary: "Read symbol WsClientHub in apps/server/src/ws-hub.ts",
      toolOutputPreview: "export class WsClientHub {}",
      targetFiles: ["apps/server/src/ws-hub.ts"],
      primaryFile: "apps/server/src/ws-hub.ts"
    }),
    mkStep(2, {
      phase: "search",
      actionKind: "grep",
      toolName: "pack_context",
      toolArgs: { query: "WebSocket credentials redaction" },
      toolSummary: "Pack graph context",
      toolOutputPreview: "apps/server/src/ws-hub.ts, apps/server/src/secrets.ts"
    })
  ];

  const badTailSteps: TourStep[] = [
    mkStep(3, {
      toolName: "read_file",
      toolArgs: { path: "apps/server/src/state.ts", startLine: 1 },
      primaryFile: "apps/server/src/state.ts",
      targetFiles: ["apps/server/src/state.ts"]
    }),
    mkStep(4, {
      toolName: "read_file",
      toolArgs: { path: "apps/server/src/state.ts", startLine: 1 },
      primaryFile: "apps/server/src/state.ts",
      targetFiles: ["apps/server/src/state.ts"]
    }),
    mkStep(5, {
      toolName: "read_file",
      toolArgs: { path: "apps/server/src/state.ts", startLine: 60 },
      primaryFile: "apps/server/src/state.ts",
      targetFiles: ["apps/server/src/state.ts"]
    }),
    mkStep(6, {
      toolName: "read_file",
      toolArgs: { path: "apps/server/src/state.ts", startLine: 120 },
      primaryFile: "apps/server/src/state.ts",
      targetFiles: ["apps/server/src/state.ts"]
    }),
    mkStep(7, {
      toolName: "read_file",
      toolArgs: { path: "apps/server/src/state.ts", startLine: 180 },
      primaryFile: "apps/server/src/state.ts",
      targetFiles: ["apps/server/src/state.ts"]
    })
  ];

  const parentSession: TourSession = {
    id: "eval-parent-session",
    title: "Parent session with anti-patterns",
    task: "Trace WebSocket redaction and state persistence",
    sourceKind: "open-cot-api",
    repoRoot,
    status: "completed",
    steps: [...prefixSteps, ...badTailSteps],
    activeStepIndex: 7,
    liveFollow: false,
    createdAt: "2026-12-06T12:00:00Z",
    updatedAt: "2026-12-06T12:01:00Z"
  };

  let turnIdx = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const turn = turnIdx++;
    const payload =
      turn === 0
        ? {
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    { id: "fk-0", type: "function", function: { name: "read_symbol", arguments: JSON.stringify({ name: "WsClientHub" }) } },
                    { id: "fk-1", type: "function", function: { name: "find_references", arguments: JSON.stringify({ name: "redact" }) } }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 480, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 260 } }
          }
        : {
            choices: [{ message: { content: "Confirmed SecretVault and WsClientHub integration cleanly without paging." } }],
            usage: { prompt_tokens: 680, completion_tokens: 28, prompt_tokens_details: { cached_tokens: 480 } }
          };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Fork eval server failed");

  const metrics: LlmCallTelemetry[] = [];
  let postForkSteps: TourStep[] = [];
  try {
    postForkSteps = await runOpenCotTask({
      task: parentSession.task,
      repoRoot,
      graph,
      stepOffset: prefixSteps.length,
      forkPrefixSteps: prefixSteps,
      forkGuidance: "Use find_references on redact instead of sequential read_file paging on state.ts.",
      onStep: () => undefined,
      onTelemetry: (m) => metrics.push(m),
      endpoint: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "eval-key", model: "eval-actor" }
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  const forkedSession: TourSession = {
    ...parentSession,
    id: "eval-fork-session",
    title: "Fork #4 · Clean pivot",
    forkOrigin: {
      parentSessionId: parentSession.id,
      parentTitle: parentSession.title,
      forkedFromStepIndex: prefixSteps.length,
      parentTotalSteps: parentSession.steps.length,
      createdAt: "2026-12-06T12:02:00Z"
    },
    steps: [...prefixSteps, ...postForkSteps]
  };

  const diff = computeTrajectoryDiff(parentSession, forkedSession, graph);
  return {
    divergenceStepIndex: diff.divergenceStepIndex,
    parentHealthScore: diff.baseline.healthScore,
    forkedHealthScore: diff.candidate.healthScore,
    healthScoreDelta: diff.deltas.healthScoreDelta,
    parentSteps: diff.baseline.totalSteps,
    forkedSteps: diff.candidate.totalSteps,
    resolvedAntiPatterns: diff.resolvedAntiPatterns,
    prefixCacheHitsSaved: metrics.reduce((sum, m) => sum + (m.cacheHits ?? 0), 0),
    verdict: diff.verdict
  };
}

function runGroundingBenchmark(graph: CodeGraph) {
  const { steps, cases } = buildGroundingDataset(graph);
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let cleanScoreSum = 0;
  let cleanCount = 0;
  let halScoreSum = 0;
  let halCount = 0;

  for (const c of cases) {
    const node = graph.nodes.find((n) => n.id === c.step.primaryFile);
    const report = verifyNarratorNote(c.note, {
      graph,
      steps,
      currentStep: c.step,
      definedSymbols: node?.symbols
    });

    if (c.label === "clean") {
      cleanCount++;
      cleanScoreSum += report.score;
      if (report.status === "flagged") fp++;
      else tn++;
    } else {
      halCount++;
      halScoreSum += report.score;
      if (report.status === "flagged") tp++;
      else fn++;
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    totalCases: cases.length,
    precision: round(precision),
    recall: round(recall),
    f1: round(f1),
    falsePositiveRate: round(fp / Math.max(1, fp + tn)),
    cleanAvgScore: round(cleanScoreSum / Math.max(1, cleanCount)),
    hallucinatedAvgScore: round(halScoreSum / Math.max(1, halCount))
  };
}

async function runRuntimeAndDiagnosticsBenchmark(graph: CodeGraph) {
  // 1. Offline anti-pattern detection precision/recall/F1
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const item of DIAGNOSTICS_CORPUS) {
    const health = analyzeTrajectoryDiagnostics(item.steps, graph);
    const detected = new Set(health.antiPatterns.map((a) => a.kind));
    const expected = new Set(item.expectedKinds);
    for (const k of detected) {
      if (expected.has(k)) tp++;
      else fp++;
    }
    for (const k of expected) {
      if (!detected.has(k)) fn++;
    }
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  // 2. End-to-end Actor Runtime benchmark (serial baseline vs parallel + loop guard) on a 50-file temp workspace
  const tempRoot = await mkdtemp(join(tmpdir(), "tt-eval-rt-"));
  let serialWallMs = 0;
  let parallelWallMs = 0;
  let toolCallsSavedByCache = 0;
  let loopGuardsTriggered = 0;

  try {
    await mkdir(join(tempRoot, "src"), { recursive: true });
    await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        writeFile(
          join(tempRoot, `src/mod${idx}.ts`),
          `export function worker${idx}(x: number) {\n  // token_${idx % 5}\n  return x + ${idx};\n}\n` +
            "// pad\n".repeat(40)
        )
      )
    );
    const benchGraph = await scanCodeGraph(tempRoot);

    const makeBatchCalls = (dupCall: boolean) => {
      const calls = [
        { id: "c0", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "token_0" }) } },
        { id: "c1", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "token_1" }) } },
        { id: "c2", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "token_2" }) } },
        { id: "c3", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "token_3" }) } },
        ...(dupCall
          ? [{ id: "c4", type: "function", function: { name: "search_code", arguments: JSON.stringify({ query: "token_0" }) } }]
          : [])
      ];
      return calls;
    };

    const runWithMode = async (parallel: boolean, guardEnabled: boolean) => {
      let reqIdx = 0;
      const server = createServer(async (req, res) => {
        for await (const _chunk of req) { /* drain */ }
        const idx = reqIdx++;
        const payload =
          idx === 0
            ? { choices: [{ message: { content: null, tool_calls: makeBatchCalls(guardEnabled) } }], usage: { prompt_tokens: 300, completion_tokens: 50 } }
            : { choices: [{ message: { content: "Completed scan." } }], usage: { prompt_tokens: 600, completion_tokens: 20 } };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Mock server failed");

      const metrics: LlmCallTelemetry[] = [];
      const t0 = performance.now();
      try {
        await runOpenCotTask({
          task: "Benchmark parallel read-only tools",
          repoRoot: tempRoot,
          graph: benchGraph,
          toolConcurrency: parallel ? 4 : 1,
          enableLoopGuard: guardEnabled,
          enablePrefixStableContext: true,
          onStep: () => undefined,
          onTelemetry: (m) => metrics.push(m),
          endpoint: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "eval-key", model: "eval-actor" }
        });
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
      const wallMs = Math.max(1, Math.round(performance.now() - t0));
      return { wallMs, metrics };
    };

    const serialRun = await runWithMode(false, false);
    const parallelRun = await runWithMode(true, true);
    serialWallMs = serialRun.wallMs;
    parallelWallMs = parallelRun.wallMs;
    toolCallsSavedByCache = parallelRun.metrics.reduce((s, m) => s + (m.cacheHits ?? 0), 0);
    loopGuardsTriggered = parallelRun.metrics.reduce((s, m) => s + (m.loopGuardsTriggered ?? 0), 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  return {
    antiPatternPrecision: round(precision),
    antiPatternRecall: round(recall),
    antiPatternF1: round(f1),
    serialWallMs,
    parallelWallMs,
    parallelSpeedupRatio: round(serialWallMs / Math.max(1, parallelWallMs), 2),
    toolCallsSavedByCache,
    loopGuardsTriggered
  };
}

async function runSelfRepairAndChatBenchmark(graph: CodeGraph) {
  const { steps } = buildGroundingDataset(graph);
  const firstStep = steps[0];
  const node0 = graph.nodes.find((n) => n.id === firstStep.primaryFile)!;
  const realSym = node0.symbols[0]?.name ?? "WsClientHub";

  // Mock SSE server simulating:
  // Calls 1-2: Note 1 (1st pass invalid path -> 2nd pass repaired valid path/symbol)
  // Calls 3-4: Note 2 (1st pass out-of-bounds line -> 2nd pass repaired line)
  // Calls 5-6: Note 3 (1st pass malformed JSON -> 2nd pass valid JSON)
  // Calls 7-8: Agentic Chat (Turn 1 parallel tool_calls -> Turn 2 grounded Markdown)
  let reqCount = 0;
  let firstPassScoreSum = 0;
  let postRepairScoreSum = 0;
  let recoveredCount = 0;
  const ttfts: number[] = [];

  const sendSse = async (res: import("node:http").ServerResponse, chunks: unknown[]) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    for (const ev of chunks) {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
      await new Promise((r) => setTimeout(r, 4));
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const server = createServer(async (req, res) => {
    for await (const _c of req) { /* drain */ }
    const turn = reqCount++;
    switch (turn) {
      case 0: {
        const bad = JSON.stringify({
          title: "错误引用模块",
          why: "定位入口",
          whatFound: `引用了 nonexistent/phantom.ts:12 和 \`phantomFn\``
        });
        firstPassScoreSum += verifyNarratorNote(
          { ...firstStep.narrator, whatFound: JSON.parse(bad).whatFound },
          { graph, currentStep: firstStep, definedSymbols: node0.symbols }
        ).score;
        await sendSse(res, [
          { choices: [{ delta: { content: bad } }], usage: { prompt_tokens: 400, completion_tokens: 50 } }
        ]);
        break;
      }
      case 1: {
        const good = JSON.stringify({
          title: "核对真实模块符号",
          why: `确认 ${firstStep.primaryFile}`,
          whatFound: `在 \`${firstStep.primaryFile}:${node0.symbols[0]?.startLine ?? 1}\` 定义了 \`${realSym}\``
        });
        await sendSse(res, [
          { choices: [{ delta: { content: good } }], usage: { prompt_tokens: 550, completion_tokens: 60 } }
        ]);
        break;
      }
      case 2: {
        const bad = JSON.stringify({
          title: "行号越界示例",
          why: "检查行数",
          whatFound: `定义在 \`${firstStep.primaryFile}:99999\``
        });
        firstPassScoreSum += verifyNarratorNote(
          { ...firstStep.narrator, whatFound: JSON.parse(bad).whatFound },
          { graph, currentStep: firstStep, definedSymbols: node0.symbols }
        ).score;
        await sendSse(res, [
          { choices: [{ delta: { content: bad } }], usage: { prompt_tokens: 410, completion_tokens: 45 } }
        ]);
        break;
      }
      case 3: {
        const good = JSON.stringify({
          title: "修复后的行号引用",
          why: `核查 ${firstStep.primaryFile}`,
          whatFound: `聚焦 \`${firstStep.primaryFile}:${node0.symbols[0]?.startLine ?? 1}\` 中的 \`${realSym}\``
        });
        await sendSse(res, [
          { choices: [{ delta: { content: good } }], usage: { prompt_tokens: 540, completion_tokens: 55 } }
        ]);
        break;
      }
      case 4: {
        firstPassScoreSum += 0;
        await sendSse(res, [
          { choices: [{ delta: { content: "{not-valid-json" } }], usage: { prompt_tokens: 390, completion_tokens: 20 } }
        ]);
        break;
      }
      case 5: {
        const good = JSON.stringify({
          title: "JSON 修复后输出",
          why: `读取 ${firstStep.primaryFile}`,
          whatFound: `确认了 \`${realSym}\``
        });
        await sendSse(res, [
          { choices: [{ delta: { content: good } }], usage: { prompt_tokens: 520, completion_tokens: 45 } }
        ]);
        break;
      }
      case 6: {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    { id: "chat-t0", type: "function", function: { name: "inspect_step", arguments: JSON.stringify({ stepIndex: 0 }) } },
                    { id: "chat-t1", type: "function", function: { name: "find_references", arguments: JSON.stringify({ name: realSym }) } }
                  ]
                }
              }
            ],
            usage: { prompt_tokens: 500, completion_tokens: 60 }
          })
        );
        break;
      }
      default: {
        const chatBody = `步骤 #1 检查了 \`${firstStep.primaryFile}:${node0.symbols[0]?.startLine ?? 1}\` 中的 \`${realSym}\`。`;
        await sendSse(res, [
          { choices: [{ delta: { content: chatBody } }], usage: { prompt_tokens: 720, completion_tokens: 70 } }
        ]);
        break;
      }
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock narrator server failed");
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  let chatToolTracesCount = 0;
  let chatPassed = false;
  try {
    const config = {
      enabled: true,
      language: "zh" as const,
      source: "manual" as const,
      baseUrl,
      apiKey: "eval-key",
      model: "eval-narrator",
      onTelemetry: (entry: LlmCallTelemetry) => {
        if (typeof entry.ttftMs === "number") ttfts.push(entry.ttftMs);
      }
    };

    for (let i = 0; i < 3; i++) {
      const note = await generateLlmNarratorNote(
        {
          task: "Understand server ws hub",
          stepIndex: 0,
          phase: "read",
          actionKind: "read",
          toolSummary: firstStep.toolSummary,
          rawReasoning: firstStep.rawReasoning,
          targetFiles: firstStep.targetFiles,
          primaryFile: firstStep.primaryFile,
          focusRange: firstStep.focusRange,
          toolOutputPreview: firstStep.toolOutputPreview,
          graph,
          definedSymbols: node0.symbols
        },
        config
      );
      const score = note.grounding?.score ?? 0;
      postRepairScoreSum += score;
      if (note.grounding?.status === "repaired" && score >= 0.8) recoveredCount++;
    }

    const skill = resolveDissectionSkill(await loadDissectionSkills(), "architecture-tour");
    const chatReply = await answerNarratorQuestion(
      {
        question: `说明 ${realSym} 的定义与调用情况`,
        skill,
        graph,
        allSteps: steps,
        activeStep: firstStep,
        recentSteps: steps.slice(0, 3),
        onDelta: () => undefined
      },
      config
    );
    chatToolTracesCount = chatReply.toolTraces?.length ?? 0;
    chatPassed = chatToolTracesCount === 2 && chatReply.grounding?.status === "verified";
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  return {
    selfRepairCases: 3,
    firstPassGroundingScore: round(firstPassScoreSum / 3),
    postRepairGroundingScore: round(postRepairScoreSum / 3),
    selfRepairRecoveryRate: round(recoveredCount / 3),
    agenticChatMultiHopPassRate: chatPassed ? 1 : 0,
    avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : 0,
    avgToolTracesPerChat: chatToolTracesCount
  };
}

async function runMemoryAndOtelBenchmark() {
  const tempRoot = await mkdtemp(join(tmpdir(), "tt-eval-memotel-"));
  try {
    await mkdir(join(tempRoot, "src"), { recursive: true });
    await writeFile(join(tempRoot, "package.json"), JSON.stringify({ name: "eval-memotel-fx" }));
    await writeFile(
      join(tempRoot, "src/alpha.ts"),
      "export interface CoreContract { id: string }\nexport function verifyCore(id: string): CoreContract { return { id }; }\n"
    );
    await writeFile(
      join(tempRoot, "src/ephem.ts"),
      'import { verifyCore } from "./alpha.js";\nexport const runEphem = () => verifyCore("e");\n'
    );
    await writeFile(
      join(tempRoot, "src/beta.ts"),
      'import { verifyCore } from "./alpha.js";\nexport const runBeta = () => verifyCore("b");\n'
    );
    await writeFile(
      join(tempRoot, "src/gamma.ts"),
      'import { verifyCore } from "./alpha.js";\nexport const runGamma = () => verifyCore("g");\n'
    );

    const benchGraph = await scanCodeGraph(tempRoot, { cache: false });
    const cost1 = estimateCallCostUsd({ model: "gpt-4.1-mini", promptTokens: 4000, cachedTokens: 2500, completionTokens: 220 });
    const cost2 = estimateCallCostUsd({ model: "claude-sonnet-4", promptTokens: 2000, cachedTokens: 1200, completionTokens: 160 });

    const session: TourSession = {
      id: "eval-mem-otel-session",
      title: "Evaluate cross-session memory & OTel export",
      task: "Verify verifyCore invariants",
      sourceKind: "open-cot-api",
      repoRoot: tempRoot,
      actorModel: "gpt-4.1-mini",
      narratorModel: "claude-sonnet-4",
      status: "completed",
      activeStepIndex: 2,
      liveFollow: false,
      createdAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:00:10.000Z",
      steps: [
        {
          id: "mo:0",
          index: 0,
          timestamp: "2026-12-06T12:00:01.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_symbol",
          toolSummary: "Read verifyCore in src/alpha.ts",
          rawReasoning: "Inspect verifyCore",
          targetFiles: ["src/alpha.ts"],
          primaryFile: "src/alpha.ts",
          focusRange: { startLine: 2, endLine: 2, symbolName: "verifyCore" },
          blastRadiusFiles: ["src/beta.ts", "src/ephem.ts", "src/gamma.ts"],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Verify alpha hub",
            why: "Check CoreContract",
            whatFound: "verifyCore defines CoreContract factory",
            pitfalls: ["Do not alter CoreContract without checking callers"],
            grounding: { status: "verified", score: 1, checkedClaims: 1, verifiedClaims: 1, repairAttempts: 0, issues: [] }
          }
        },
        {
          id: "mo:1",
          index: 1,
          timestamp: "2026-12-06T12:00:02.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_symbol",
          toolSummary: "Read runEphem in src/ephem.ts",
          rawReasoning: "Check ephem",
          targetFiles: ["src/ephem.ts"],
          primaryFile: "src/ephem.ts",
          focusRange: { startLine: 2, endLine: 2, symbolName: "runEphem" },
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Check ephem adapter",
            why: "Inspect ephem usage",
            whatFound: "runEphem delegates to verifyCore",
            pitfalls: ["runEphem passes static ID 'e'"],
            grounding: { status: "verified", score: 1, checkedClaims: 1, verifiedClaims: 1, repairAttempts: 0, issues: [] }
          }
        },
        {
          id: "mo:2",
          index: 2,
          timestamp: "2026-12-06T12:00:03.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_symbol",
          toolSummary: "Read runBeta in src/beta.ts",
          rawReasoning: "Check beta",
          targetFiles: ["src/beta.ts"],
          primaryFile: "src/beta.ts",
          focusRange: { startLine: 2, endLine: 2, symbolName: "runBeta" },
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Check beta adapter",
            why: "Inspect beta usage",
            whatFound: "runBeta delegates to verifyCore",
            pitfalls: ["runBeta passes static ID 'b'"],
            grounding: { status: "verified", score: 1, checkedClaims: 1, verifiedClaims: 1, repairAttempts: 0, issues: [] }
          }
        }
      ],
      dossier: {
        source: "llm",
        status: "ready",
        skillId: "architecture-tour",
        generatedAt: "2026-12-06T12:00:05.000Z",
        stepCount: 3,
        goal: "Verify CoreContract hub invariants",
        summary: "alpha.ts is the central verified hub.",
        phases: [],
        pivots: [],
        keyFiles: [{ file: "src/alpha.ts", role: "Central CoreContract hub" }],
        hypotheses: [
          {
            id: "h-alpha",
            claim: "verifyCore in src/alpha.ts enforces CoreContract schema across callers",
            status: "confirmed",
            evidenceSteps: [0]
          }
        ],
        diagnostics: {
          score: 96,
          duplicateCallCount: 0,
          duplicateCallRatio: 0,
          blindPagingCount: 0,
          unverifiedHubEdits: 0,
          toolErrorCount: 0,
          antiPatterns: []
        }
      },
      telemetry: {
        totalCalls: 2,
        callsByRole: { actor: 1, narrator_step: 1, narrator_dossier: 0, narrator_chat: 0 },
        promptTokens: 6000,
        cachedTokens: 3700,
        completionTokens: 380,
        reasoningTokens: 0,
        promptCacheHitRatio: 0.617,
        avgLatencyMs: 210,
        p95LatencyMs: 280,
        fallbackCount: 0,
        repairCount: 0,
        avgGroundingScore: 1,
        toolCacheHits: 1,
        loopGuardsTriggered: 0,
        estimatedCostUsd: Number((cost1.totalCostUsd + cost2.totalCostUsd).toFixed(6)),
        cacheSavingsUsd: Number((cost1.cacheSavingsUsd + cost2.cacheSavingsUsd).toFixed(6)),
        recentCalls: [
          {
            id: "mo-c1",
            role: "actor",
            model: "gpt-4.1-mini",
            timestamp: "2026-12-06T12:00:04.000Z",
            latencyMs: 140,
            promptTokens: 4000,
            cachedTokens: 2500,
            completionTokens: 220,
            reasoningTokens: 0,
            retries: 0,
            repairAttempts: 0,
            fallbackUsed: false,
            estimatedCostUsd: cost1.totalCostUsd,
            cacheSavingsUsd: cost1.cacheSavingsUsd,
            status: "ok"
          },
          {
            id: "mo-c2",
            role: "narrator_step",
            model: "claude-sonnet-4",
            timestamp: "2026-12-06T12:00:05.000Z",
            latencyMs: 280,
            promptTokens: 2000,
            cachedTokens: 1200,
            completionTokens: 160,
            reasoningTokens: 0,
            retries: 0,
            repairAttempts: 0,
            fallbackUsed: false,
            groundingScore: 1,
            estimatedCostUsd: cost2.totalCostUsd,
            cacheSavingsUsd: cost2.cacheSavingsUsd,
            status: "ok"
          }
        ]
      }
    };

    const distilled = await distillMemoriesFromSession(tempRoot, session, benchGraph);
    const freshRecall = await recallRepoMemories(tempRoot, {
      query: "verifyCore CoreContract",
      focusFiles: ["src/alpha.ts"],
      graph: benchGraph
    });
    const freshHit = distilled.totalActive > 0 ? freshRecall.active.length / distilled.totalActive : 0;

    // Modify src/ephem.ts & delete src/beta.ts -> validate exact stale pruning without leaking
    await writeFile(join(tempRoot, "src/ephem.ts"), "export const changedEphem = true;\n");
    await rm(join(tempRoot, "src/beta.ts"));
    const afterChange = await recallRepoMemories(tempRoot, { graph: benchGraph });

    const untouchedBefore = distilled.entries.filter((e) => e.anchors.every((a) => a.file === "src/alpha.ts")).length;
    const untouchedAfter = afterChange.active.filter((e) => e.anchors.every((a) => a.file === "src/alpha.ts")).length;
    const leaked = afterChange.active.filter((e) =>
      e.anchors.some((a) => a.file === "src/ephem.ts" || a.file === "src/beta.ts")
    ).length;

    const otelPayload = buildSessionOtelTrace(session);
    const otelReport = validateOtelTracePayload(otelPayload);

    return {
      distilledEntries: distilled.totalActive,
      freshRecallHitRate: round(freshHit),
      staleInvalidatedCount: afterChange.stale.length,
      staleLeakRate: afterChange.stale.length > 0 ? round(leaked / afterChange.stale.length) : 0,
      untouchedRetentionRate: untouchedBefore > 0 ? round(untouchedAfter / untouchedBefore) : 1,
      otelValid: otelReport.valid,
      otelSpanCount: otelReport.spanCount,
      sessionCostUsd: session.telemetry!.estimatedCostUsd!,
      sessionCacheSavingsUsd: session.telemetry!.cacheSavingsUsd!
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

export interface RunEvalSuiteOptions {
  live?: boolean;
  models?: string[];
  judgeModel?: string;
}

export async function runOfflineEvalSuite(
  repoRoot: string,
  options: RunEvalSuiteOptions = {}
): Promise<EvalReport> {
  const graph = await scanCodeGraph(repoRoot, { cache: false });
  const compactionAblation = runCompactionAblation();
  const graphRetrievalAblation = runGraphRetrievalAblation(graph);
  const graphCacheBenchmark = await runGraphCacheBenchmark(repoRoot);
  const groundingVerifier = runGroundingBenchmark(graph);
  const trajectoryDiagnosticsAndRuntime = await runRuntimeAndDiagnosticsBenchmark(graph);
  const selfRepairAndAgenticChat = await runSelfRepairAndChatBenchmark(graph);
  const forkCounterfactualBenchmark = await runForkCounterfactualBenchmark(repoRoot, graph);
  const goldenTraceBenchmark = await runGoldenTraceBenchmark(graph);
  const memoryAndOtelBenchmark = await runMemoryAndOtelBenchmark();
  const judgeAndParetoBenchmark = await runJudgeAndParetoBenchmark(graph);

  let liveCheck: EvalReport["liveCheck"];
  let liveMatrix: LiveMultiModelMatrixResult | undefined;
  if (options.live) {
    const baseUrl = process.env.EVAL_BASE_URL?.trim();
    const apiKey = process.env.EVAL_API_KEY?.trim() ?? "";
    const defaultModel = process.env.EVAL_MODEL?.trim();
    const envModels = (process.env.EVAL_MODELS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const requestedModels = options.models?.length ? options.models : envModels.length ? envModels : defaultModel ? [defaultModel] : [];

    let matrixTargets: LiveMatrixTarget[] = [];
    const matrixJson = process.env.EVAL_MATRIX_JSON?.trim();
    if (matrixJson) {
      try {
        const parsed = JSON.parse(matrixJson) as unknown;
        if (Array.isArray(parsed)) {
          matrixTargets = parsed.filter(
            (item): item is LiveMatrixTarget =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as LiveMatrixTarget).model === "string" &&
              typeof (item as LiveMatrixTarget).baseUrl === "string" &&
              typeof (item as LiveMatrixTarget).apiKey === "string"
          );
        }
      } catch {
        // Ignore malformed EVAL_MATRIX_JSON and fall back to single-endpoint env vars
      }
    }
    if (!matrixTargets.length && baseUrl && requestedModels.length) {
      matrixTargets = requestedModels.map((m) => ({ model: m, baseUrl, apiKey }));
    }

    if (!matrixTargets.length) {
      liveCheck = { enabled: false, error: "Set EVAL_BASE_URL and EVAL_MODEL (or EVAL_MODELS / EVAL_MATRIX_JSON) to enable live evaluation." };
    } else {
      const model = matrixTargets[0].model;
      const node = graph.nodes.find((n) => n.symbols.length > 0) ?? graph.nodes[0];
      const sym = node.symbols[0];
      const telemetry: LlmCallTelemetry[] = [];
      const note = await generateLlmNarratorNote(
        {
          task: `Explain ${node.id}`,
          stepIndex: 0,
          phase: "read",
          actionKind: "read",
          toolSummary: `Read ${node.id}`,
          rawReasoning: `Checking ${sym?.name ?? node.label}`,
          targetFiles: [node.id],
          primaryFile: node.id,
          focusRange: sym ? { startLine: sym.startLine, endLine: sym.endLine, symbolName: sym.name } : undefined,
          toolOutputPreview: `${sym?.startLine ?? 1}: ${sym?.signature ?? sym?.name ?? node.label}`,
          graph,
          definedSymbols: node.symbols.slice(0, 8)
        },
        {
          enabled: true,
          source: "manual",
          language: "zh",
          baseUrl: matrixTargets[0].baseUrl,
          apiKey: matrixTargets[0].apiKey,
          model,
          apiStyle: matrixTargets[0].apiStyle,
          onTelemetry: (entry) => telemetry.push(entry)
        }
      );
      liveCheck = {
        enabled: true,
        model,
        noteGroundingScore: note.grounding?.score,
        noteRepairAttempts: note.grounding?.repairAttempts,
        latencyMs: telemetry[0]?.latencyMs
      };

      const judgeModel = options.judgeModel ?? process.env.EVAL_JUDGE_MODEL?.trim();
      const judgeConfig: NarratorLlmConfig | undefined =
        judgeModel && baseUrl
          ? {
              enabled: true,
              source: "manual",
              language: "zh",
              baseUrl,
              apiKey,
              model: judgeModel
            }
          : undefined;
      liveMatrix = await runLiveMultiModelMatrix(graph, matrixTargets, judgeConfig);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    repoRoot,
    graphSummary: {
      filesIndexed: graph.nodes.length,
      edgesCount: graph.edges.length,
      symbolEdgesCount: graph.symbolEdges?.length ?? 0,
      modulesCount: graph.modules.length
    },
    compactionAblation,
    graphRetrievalAblation,
    graphCacheBenchmark,
    groundingVerifier,
    trajectoryDiagnosticsAndRuntime,
    selfRepairAndAgenticChat,
    forkCounterfactualBenchmark,
    goldenTraceBenchmark,
    memoryAndOtelBenchmark,
    judgeAndParetoBenchmark,
    ...(liveCheck ? { liveCheck } : {}),
    ...(liveMatrix ? { liveMatrix } : {})
  };
}

export function formatEvalMarkdown(report: EvalReport): string {
  const c = report.compactionAblation;
  const g = report.graphRetrievalAblation;
  const gc = report.graphCacheBenchmark;
  const v = report.groundingVerifier;
  const d = report.trajectoryDiagnosticsAndRuntime;
  const s = report.selfRepairAndAgenticChat;
  const fk = report.forkCounterfactualBenchmark;
  const gt = report.goldenTraceBenchmark;
  const mo = report.memoryAndOtelBenchmark;
  const jp = report.judgeAndParetoBenchmark;

  const lines = [
    "# ThoughtTour Agent Engineering Evaluation Report",
    "",
    `- Generated At: \`${report.generatedAt}\``,
    `- Evaluated Repository: \`${report.repoRoot}\` (${report.graphSummary.filesIndexed} files, ${report.graphSummary.edgesCount} import edges, ${report.graphSummary.symbolEdgesCount} AST symbol edges, ${report.graphSummary.modulesCount} modules)`,
    "",
    "## 1. Context Compaction Ablation (Legacy Truncation vs. Prefix-Stable Working Memory)",
    "",
    "| Metric | Legacy `compactActorHistory` | New `PrefixStableContextManager` |",
    "| --- | ---: | ---: |",
    `| Prompt Prefix Stability Ratio (${c.turnsEvaluated} turns) | ${(c.legacyPrefixStableRatio * 100).toFixed(1)}% | ${(c.newPrefixStableRatio * 100).toFixed(1)}% |`,
    `| Critical Entity Retention | ${(c.legacyCriticalEntityRetention * 100).toFixed(1)}% | ${(c.newCriticalEntityRetention * 100).toFixed(1)}% |`,
    `| Discrete Epoch Rollovers | continuous mutation | ${c.epochRollovers} |`,
    `| Avg Prompt Char Reduction vs Uncompressed | baseline | ${c.avgCharReductionPct.toFixed(1)}% |`,
    "",
    "## 2. Graph Context Packing 3-Way Ablation (Literal vs. Naive PPR vs. Hub-Damped PPR)",
    "",
    `| Metric (${g.queriesEvaluated} architecture queries) | Literal Substring Search | Naive PPR (\`hubDamping: false\`) | Hub-Damped PPR (\`packGraphContext\`) |`,
    "| --- | ---: | ---: | ---: |",
    `| Recall@5 | ${(g.literalRecallAt5 * 100).toFixed(1)}% | ${(g.naivePprRecallAt5 * 100).toFixed(1)}% | ${(g.pprRecallAt5 * 100).toFixed(1)}% |`,
    `| Recall@8 | ${(g.literalRecallAt8 * 100).toFixed(1)}% | ${(g.naivePprRecallAt8 * 100).toFixed(1)}% | ${(g.pprRecallAt8 * 100).toFixed(1)}% |`,
    `| Mean Reciprocal Rank (MRR) | ${g.literalMrr.toFixed(3)} | ${g.naivePprMrr.toFixed(3)} | ${g.pprMrr.toFixed(3)} |`,
    `| Token Budget Utilization | n/a | n/a | ${g.avgBudgetUtilizationPct.toFixed(1)}% (<= 2000 tok) |`,
    "",
    "## 3. Incremental CodeGraph Persistent Cache (`mtime + size + sha256`)",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Full Repo Cold vs. Warm Hit Scan (${gc.filesIndexed} files) | ${gc.coldScanMs}ms -> ${gc.warmHitScanMs}ms (${gc.warmSpeedupRatio}x) |`,
    `| Warm Hit File Reuse / Re-parse | ${gc.warmHitReusedFiles} / ${gc.warmHitReparsedFiles} reparsed |`,
    `| Cold vs. Warm Graph Output Equivalence | ${gc.graphEquivalent ? "100% identical (nodes/edges/symbolEdges/blueprint)" : "MISMATCH"} |`,
    `| Partial Edit Benchmark (1 of ${gc.partialTempFiles} files edited) | ${gc.partialReusedFiles} reused / ${gc.partialReparsedFiles} reparsed (${gc.partialScanMs}ms) |`,
    "",
    "## 4. AST & Trace Grounding Verifier Benchmark",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Labeled Cases (Clean / Hallucinated) | ${v.totalCases} (10 / 10) |`,
    `| Detection Precision / Recall / F1 | ${(v.precision * 100).toFixed(1)}% / ${(v.recall * 100).toFixed(1)}% / ${v.f1.toFixed(3)} |`,
    `| False Positive Rate on Clean Notes | ${(v.falsePositiveRate * 100).toFixed(1)}% |`,
    `| Avg Grounding Score (Clean vs. Hallucinated) | ${v.cleanAvgScore.toFixed(3)} vs. ${v.hallucinatedAvgScore.toFixed(3)} |`,
    "",
    "## 5. Trajectory Diagnostics & Parallel / Loop-Guard Runtime",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Anti-Pattern Detection (Precision / Recall / F1) | ${(d.antiPatternPrecision * 100).toFixed(1)}% / ${(d.antiPatternRecall * 100).toFixed(1)}% / ${d.antiPatternF1.toFixed(3)} |`,
    `| Parallel vs. Serial Tool Batch Wall Time | ${d.parallelWallMs}ms vs. ${d.serialWallMs}ms (${d.parallelSpeedupRatio}x) |`,
    `| Duplicate Calls Saved / Loop Guards Triggered | ${d.toolCallsSavedByCache} / ${d.loopGuardsTriggered} |`,
    "",
    "## 6. Self-Repair & Agentic Tool-Using Narrator Chat E2E",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| First-Pass vs. Post-Repair Grounding Score | ${s.firstPassGroundingScore.toFixed(3)} -> ${s.postRepairGroundingScore.toFixed(3)} |`,
    `| 1-Shot Self-Repair Recovery Rate (${s.selfRepairCases} cases) | ${(s.selfRepairRecoveryRate * 100).toFixed(1)}% |`,
    `| Agentic Multi-Hop Chat Pass Rate / Avg Tool Calls | ${(s.agenticChatMultiHopPassRate * 100).toFixed(1)}% / ${s.avgToolTracesPerChat} |`,
    `| Streaming First-Token Latency (Mock SSE TTFT) | ${s.avgTtftMs}ms |`,
    "",
    "## 7. Step-Level Time-Travel Fork & Counterfactual Trajectory Diff",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Fork Divergence Step Index (Frozen Prefix) | Step #${fk.divergenceStepIndex + 1} (${fk.divergenceStepIndex} frozen prefix steps) |`,
    `| Parent vs. Forked Trajectory Health Score | ${fk.parentHealthScore} -> ${fk.forkedHealthScore} (+${fk.healthScoreDelta}) |`,
    `| Parent vs. Forked Steps / Verdict | ${fk.parentSteps} -> ${fk.forkedSteps} steps (${fk.verdict}) |`,
    `| Resolved Anti-Patterns | ${fk.resolvedAntiPatterns.join(", ") || "none"} |`,
    `| Frozen Prefix Tool Calls Served from Seeded Cache | ${fk.prefixCacheHitsSaved} |`,
    "",
    "## 8. Golden 4-Agent Trace Benchmark (DSH / Claude Code / Codex / Gemini CLI)",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Coding Agent Sources / Golden Traces Evaluated | ${gt.agentsCovered} agents / ${gt.totalCases} cases |`,
    `| Step Parse Fidelity / File Attribution Recall | ${(gt.stepParseFidelity * 100).toFixed(1)}% / ${(gt.fileAttributionRecall * 100).toFixed(1)}% |`,
    `| End-to-End Anti-Pattern Precision / Recall / F1 | ${(gt.antiPatternPrecision * 100).toFixed(1)}% / ${(gt.antiPatternRecall * 100).toFixed(1)}% / ${gt.antiPatternF1.toFixed(3)} |`,
    "",
    "## 9. Cross-Session Hash-Invalidated Repo Memory & OpenTelemetry `gen_ai.*` Export",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Distilled Grounded Entries / Fresh Recall Hit Rate | ${mo.distilledEntries} / ${(mo.freshRecallHitRate * 100).toFixed(1)}% |`,
    `| Stale Invalidations on Edit+Delete / Stale Leak Rate | ${mo.staleInvalidatedCount} / ${(mo.staleLeakRate * 100).toFixed(1)}% |`,
    `| Untouched Anchor Retention Rate | ${(mo.untouchedRetentionRate * 100).toFixed(1)}% |`,
    `| OTLP \`gen_ai.*\` Conformance / Validated Spans | ${mo.otelValid ? "PASS" : "FAIL"} (${mo.otelSpanCount} spans) |`,
    `| Priced Session Cost / KV-Cache Savings | ${formatUsd(mo.sessionCostUsd)} / ${formatUsd(mo.sessionCacheSavingsUsd)} |`,
    "",
    `## 10. 3D AST-Capped Evaluation Judge & Multi-Model Pareto Frontier (\`${jp.mode}\`)`,
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| 3D Judge Monotonic Separation (Grounded > Boilerplate > Hallucinated) | ${jp.groundedJudgeScore.toFixed(3)} > ${jp.boilerplateJudgeScore.toFixed(3)} > ${jp.hallucinatedJudgeScore.toFixed(3)} (${jp.monotonicSeparation ? "PASS" : "FAIL"}) |`,
    `| Mock Lenient 5.0 Judge Capped by AST Grounding | ${jp.mockLlmJudgeAstCapped ? "YES" : "NO"} (capped factuality = ${jp.mockLlmCappedFactuality.toFixed(1)}) |`,
    `| Offline Reference Pareto-Optimal Models | ${jp.paretoModels.join(", ")} |`,
    `| Offline Reference Combined Cache Savings | ${formatUsd(jp.totalReferenceSavingsUsd)} |`
  ];

  if (report.liveMatrix?.enabled) {
    lines.push(
      "",
      `## Live Multi-Model Evaluation Matrix (Judge: \`${report.liveMatrix.judgeModel}\`, ${report.liveMatrix.judgeSource})`,
      "",
      "| Model | 3D Quality | Grounding | Repairs | P95 Latency | Est. Cost | Cache Savings | Pareto |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |"
    );
    for (const m of report.liveMatrix.models) {
      lines.push(
        `| ${m.model} | ${m.overallQuality.toFixed(3)} | ${m.groundingScore.toFixed(3)} | ${m.repairAttempts} | ${m.p95LatencyMs}ms | ${formatUsd(m.estimatedCostUsd)} | ${formatUsd(m.cacheSavingsUsd)} | ${m.paretoOptimal ? "YES" : "no"} |`
      );
    }
  }

  lines.push("", `_Note: token estimates use \`estimateTokens\`: ${estimateTokens("benchmark")} baseline units._`);
  return lines.join("\n");
}
