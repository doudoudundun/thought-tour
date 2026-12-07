import { estimateCallCostUsd, type LlmCallRole, type LlmCallTelemetry, type SessionTelemetrySummary } from "@thought-tour/shared";

const MAX_RETAINED_CALLS = 100;
const RECENT_CALLS_EXPOSED = 25;

function emptyRoleCounts(): Record<LlmCallRole, number> {
  return {
    actor: 0,
    narrator_step: 0,
    narrator_dossier: 0,
    narrator_chat: 0
  };
}

function percentile95(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return Math.round(sorted[idx]);
}

/**
 * Tracks per-session LLM telemetry (tokens, prompt-cache hit ratio, latency/TTFT percentiles,
 * grounding scores, self-repairs, and Loop Guard interventions).
 */
export class SessionTelemetryTracker {
  private calls: LlmCallTelemetry[] = [];
  private overflowCalls = 0;
  private overflowByRole = emptyRoleCounts();
  private overflowPromptTokens = 0;
  private overflowCachedTokens = 0;
  private overflowCompletionTokens = 0;
  private overflowReasoningTokens = 0;
  private overflowFallbackCount = 0;
  private overflowRepairCount = 0;
  private overflowCacheHits = 0;
  private overflowLoopGuards = 0;
  private overflowCostUsd = 0;
  private overflowCacheSavingsUsd = 0;

  reset(): void {
    this.calls = [];
    this.overflowCalls = 0;
    this.overflowByRole = emptyRoleCounts();
    this.overflowPromptTokens = 0;
    this.overflowCachedTokens = 0;
    this.overflowCompletionTokens = 0;
    this.overflowReasoningTokens = 0;
    this.overflowFallbackCount = 0;
    this.overflowRepairCount = 0;
    this.overflowCacheHits = 0;
    this.overflowLoopGuards = 0;
    this.overflowCostUsd = 0;
    this.overflowCacheSavingsUsd = 0;
  }

  restore(saved?: SessionTelemetrySummary): void {
    this.reset();
    if (!saved) return;
    this.calls = (saved.recentCalls ?? []).slice(-MAX_RETAINED_CALLS).map((c) => {
      if (c.estimatedCostUsd !== undefined && c.cacheSavingsUsd !== undefined) {
        return { ...c };
      }
      const computed = estimateCallCostUsd({
        model: c.model,
        promptTokens: c.promptTokens,
        cachedTokens: c.cachedTokens,
        completionTokens: c.completionTokens
      });
      return {
        ...c,
        estimatedCostUsd: c.estimatedCostUsd ?? computed.totalCostUsd,
        cacheSavingsUsd: c.cacheSavingsUsd ?? computed.cacheSavingsUsd
      };
    });

    const sumRecent = this.calls.reduce(
      (acc, c) => {
        acc.prompt += c.promptTokens;
        acc.cached += c.cachedTokens;
        acc.completion += c.completionTokens;
        acc.reasoning += c.reasoningTokens;
        acc.fallbacks += c.fallbackUsed ? 1 : 0;
        acc.repairs += c.repairAttempts;
        acc.cacheHits += c.cacheHits ?? 0;
        acc.guards += c.loopGuardsTriggered ?? 0;
        acc.costUsd += c.estimatedCostUsd ?? 0;
        acc.cacheSavingsUsd += c.cacheSavingsUsd ?? 0;
        acc.roles[c.role] += 1;
        return acc;
      },
      {
        prompt: 0,
        cached: 0,
        completion: 0,
        reasoning: 0,
        fallbacks: 0,
        repairs: 0,
        cacheHits: 0,
        guards: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        roles: emptyRoleCounts()
      }
    );

    if (saved.totalCalls > this.calls.length) {
      this.overflowCalls = saved.totalCalls - this.calls.length;
      for (const role of Object.keys(this.overflowByRole) as LlmCallRole[]) {
        this.overflowByRole[role] = Math.max(0, (saved.callsByRole?.[role] ?? 0) - sumRecent.roles[role]);
      }
      this.overflowPromptTokens = Math.max(0, saved.promptTokens - sumRecent.prompt);
      this.overflowCachedTokens = Math.max(0, saved.cachedTokens - sumRecent.cached);
      this.overflowCompletionTokens = Math.max(0, saved.completionTokens - sumRecent.completion);
      this.overflowReasoningTokens = Math.max(0, saved.reasoningTokens - sumRecent.reasoning);
      this.overflowFallbackCount = Math.max(0, saved.fallbackCount - sumRecent.fallbacks);
      this.overflowRepairCount = Math.max(0, saved.repairCount - sumRecent.repairs);
      this.overflowCacheHits = Math.max(0, saved.toolCacheHits - sumRecent.cacheHits);
      this.overflowLoopGuards = Math.max(0, saved.loopGuardsTriggered - sumRecent.guards);
      if (saved.estimatedCostUsd !== undefined) {
        this.overflowCostUsd = Math.max(0, saved.estimatedCostUsd - sumRecent.costUsd);
      }
      if (saved.cacheSavingsUsd !== undefined) {
        this.overflowCacheSavingsUsd = Math.max(0, saved.cacheSavingsUsd - sumRecent.cacheSavingsUsd);
      }
    }
  }

  record(entry: LlmCallTelemetry): SessionTelemetrySummary {
    const cost =
      entry.estimatedCostUsd !== undefined && entry.cacheSavingsUsd !== undefined
        ? { totalCostUsd: entry.estimatedCostUsd, cacheSavingsUsd: entry.cacheSavingsUsd }
        : estimateCallCostUsd({
            model: entry.model,
            promptTokens: entry.promptTokens,
            cachedTokens: entry.cachedTokens,
            completionTokens: entry.completionTokens
          });
    const enriched: LlmCallTelemetry = {
      ...entry,
      estimatedCostUsd: cost.totalCostUsd,
      cacheSavingsUsd: cost.cacheSavingsUsd
    };
    this.calls.push(enriched);
    while (this.calls.length > MAX_RETAINED_CALLS) {
      const evicted = this.calls.shift()!;
      this.overflowCalls += 1;
      this.overflowByRole[evicted.role] += 1;
      this.overflowPromptTokens += evicted.promptTokens;
      this.overflowCachedTokens += evicted.cachedTokens;
      this.overflowCompletionTokens += evicted.completionTokens;
      this.overflowReasoningTokens += evicted.reasoningTokens;
      if (evicted.fallbackUsed) this.overflowFallbackCount += 1;
      this.overflowRepairCount += evicted.repairAttempts;
      this.overflowCacheHits += evicted.cacheHits ?? 0;
      this.overflowLoopGuards += evicted.loopGuardsTriggered ?? 0;
      this.overflowCostUsd += evicted.estimatedCostUsd ?? 0;
      this.overflowCacheSavingsUsd += evicted.cacheSavingsUsd ?? 0;
    }
    return this.summary()!;
  }

  summary(): SessionTelemetrySummary | undefined {
    const totalCalls = this.overflowCalls + this.calls.length;
    if (totalCalls === 0) return undefined;

    const callsByRole: Record<LlmCallRole, number> = { ...this.overflowByRole };
    let promptTokens = this.overflowPromptTokens;
    let cachedTokens = this.overflowCachedTokens;
    let completionTokens = this.overflowCompletionTokens;
    let reasoningTokens = this.overflowReasoningTokens;
    let fallbackCount = this.overflowFallbackCount;
    let repairCount = this.overflowRepairCount;
    let toolCacheHits = this.overflowCacheHits;
    let loopGuardsTriggered = this.overflowLoopGuards;
    let estimatedCostUsd = this.overflowCostUsd;
    let cacheSavingsUsd = this.overflowCacheSavingsUsd;

    const latencies: number[] = [];
    const ttfts: number[] = [];
    const groundingScores: number[] = [];

    for (const c of this.calls) {
      callsByRole[c.role] += 1;
      promptTokens += c.promptTokens;
      cachedTokens += c.cachedTokens;
      completionTokens += c.completionTokens;
      reasoningTokens += c.reasoningTokens;
      if (c.fallbackUsed) fallbackCount += 1;
      repairCount += c.repairAttempts;
      toolCacheHits += c.cacheHits ?? 0;
      loopGuardsTriggered += c.loopGuardsTriggered ?? 0;
      estimatedCostUsd += c.estimatedCostUsd ?? 0;
      cacheSavingsUsd += c.cacheSavingsUsd ?? 0;
      latencies.push(c.latencyMs);
      if (typeof c.ttftMs === "number" && Number.isFinite(c.ttftMs)) {
        ttfts.push(c.ttftMs);
      }
      if (typeof c.groundingScore === "number" && Number.isFinite(c.groundingScore)) {
        groundingScores.push(c.groundingScore);
      }
    }

    const avgLatencyMs = latencies.length
      ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
      : 0;
    const p95LatencyMs = percentile95(latencies);
    const avgTtftMs = ttfts.length
      ? Math.round(ttfts.reduce((sum, v) => sum + v, 0) / ttfts.length)
      : undefined;
    const avgGroundingScore = groundingScores.length
      ? Number((groundingScores.reduce((sum, v) => sum + v, 0) / groundingScores.length).toFixed(3))
      : undefined;
    const promptCacheHitRatio =
      promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(3)) : 0;

    return {
      totalCalls,
      callsByRole,
      promptTokens,
      cachedTokens,
      completionTokens,
      reasoningTokens,
      promptCacheHitRatio,
      avgLatencyMs,
      p95LatencyMs,
      ...(avgTtftMs !== undefined ? { avgTtftMs } : {}),
      fallbackCount,
      repairCount,
      ...(avgGroundingScore !== undefined ? { avgGroundingScore } : {}),
      toolCacheHits,
      loopGuardsTriggered,
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      cacheSavingsUsd: Number(cacheSavingsUsd.toFixed(6)),
      recentCalls: this.calls.slice(-RECENT_CALLS_EXPOSED)
    };
  }
}
