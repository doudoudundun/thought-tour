import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatEvalMarkdown, runOfflineEvalSuite } from "./index.js";

describe("@thought-tour/eval benchmark suite", () => {
  it("runs all 10 AI Agent evaluation suites against ThoughtTour and satisfies quality thresholds", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const report = await runOfflineEvalSuite(repoRoot);

    expect(report.graphSummary.filesIndexed).toBeGreaterThan(20);
    expect(report.compactionAblation.newPrefixStableRatio).toBeGreaterThan(
      report.compactionAblation.legacyPrefixStableRatio
    );
    expect(report.compactionAblation.newCriticalEntityRetention).toBeGreaterThanOrEqual(
      report.compactionAblation.legacyCriticalEntityRetention
    );

    expect(report.graphRetrievalAblation.pprRecallAt8).toBeGreaterThan(
      report.graphRetrievalAblation.naivePprRecallAt8
    );
    expect(report.graphRetrievalAblation.pprMrr).toBeGreaterThan(
      report.graphRetrievalAblation.naivePprMrr
    );
    expect(report.graphRetrievalAblation.pprMrr).toBeGreaterThanOrEqual(0.9);

    expect(report.graphCacheBenchmark.graphEquivalent).toBe(true);
    expect(report.graphCacheBenchmark.warmHitReparsedFiles).toBe(0);
    expect(report.graphCacheBenchmark.warmHitReusedFiles).toBeGreaterThan(20);
    expect(report.graphCacheBenchmark.partialReparsedFiles).toBe(1);

    expect(report.groundingVerifier.f1).toBeGreaterThanOrEqual(0.9);
    expect(report.groundingVerifier.falsePositiveRate).toBeLessThanOrEqual(0.1);

    expect(report.trajectoryDiagnosticsAndRuntime.antiPatternF1).toBeGreaterThanOrEqual(0.9);
    expect(report.trajectoryDiagnosticsAndRuntime.toolCallsSavedByCache).toBe(1);
    expect(report.trajectoryDiagnosticsAndRuntime.loopGuardsTriggered).toBeGreaterThanOrEqual(1);

    expect(report.selfRepairAndAgenticChat.postRepairGroundingScore).toBeGreaterThan(
      report.selfRepairAndAgenticChat.firstPassGroundingScore
    );
    expect(report.selfRepairAndAgenticChat.selfRepairRecoveryRate).toBe(1);
    expect(report.selfRepairAndAgenticChat.agenticChatMultiHopPassRate).toBe(1);

    expect(report.forkCounterfactualBenchmark.verdict).toBe("improved");
    expect(report.forkCounterfactualBenchmark.healthScoreDelta).toBeGreaterThan(0);
    expect(report.forkCounterfactualBenchmark.prefixCacheHitsSaved).toBeGreaterThanOrEqual(1);

    expect(report.goldenTraceBenchmark.agentsCovered).toBe(4);
    expect(report.goldenTraceBenchmark.stepParseFidelity).toBe(1);
    expect(report.goldenTraceBenchmark.fileAttributionRecall).toBe(1);
    expect(report.goldenTraceBenchmark.antiPatternF1).toBe(1);

    expect(report.memoryAndOtelBenchmark.distilledEntries).toBeGreaterThanOrEqual(3);
    expect(report.memoryAndOtelBenchmark.freshRecallHitRate).toBe(1);
    expect(report.memoryAndOtelBenchmark.staleInvalidatedCount).toBe(2);
    expect(report.memoryAndOtelBenchmark.staleLeakRate).toBe(0);
    expect(report.memoryAndOtelBenchmark.untouchedRetentionRate).toBe(1);
    expect(report.memoryAndOtelBenchmark.otelValid).toBe(true);
    expect(report.memoryAndOtelBenchmark.otelSpanCount).toBe(6);

    expect(report.judgeAndParetoBenchmark.monotonicSeparation).toBe(true);
    expect(report.judgeAndParetoBenchmark.mockLlmJudgeAstCapped).toBe(true);
    expect(report.judgeAndParetoBenchmark.mockLlmCappedFactuality).toBe(2.5);
    expect(report.judgeAndParetoBenchmark.paretoModels.length).toBeGreaterThanOrEqual(2);

    const md = formatEvalMarkdown(report);
    expect(md).toContain("ThoughtTour Agent Engineering Evaluation Report");
    expect(md).toContain("Golden 4-Agent Trace Benchmark");
    expect(md).toContain("Cross-Session Hash-Invalidated Repo Memory & OpenTelemetry");
    expect(md).toContain("3D AST-Capped Evaluation Judge & Multi-Model Pareto Frontier");
  }, 30_000);
});
