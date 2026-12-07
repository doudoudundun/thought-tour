import { once } from "node:events";
import { createServer } from "node:http";
import {
  evaluateNoteDeterministic,
  evaluateNoteWithJudge,
  generateLlmNarratorNote,
  type NarratorLlmConfig
} from "@thought-tour/narrator";
import {
  estimateCallCostUsd,
  type CodeGraph,
  type JudgeRubricScore,
  type LlmCallTelemetry,
  type NarratorNote,
  type TourStep
} from "@thought-tour/shared";

export interface ParetoCandidate {
  model: string;
  overallQuality: number;
  estimatedCostUsd: number;
  p95LatencyMs: number;
}

export interface ParetoEvaluatedModel extends ParetoCandidate {
  provider: string;
  groundingScore: number;
  repairAttempts: number;
  cacheSavingsUsd: number;
  paretoOptimal: boolean;
}

export interface JudgeAndParetoBenchmarkResult {
  mode: "offline-reference";
  groundedJudgeScore: number;
  boilerplateJudgeScore: number;
  hallucinatedJudgeScore: number;
  monotonicSeparation: boolean;
  mockLlmJudgeAstCapped: boolean;
  mockLlmCappedFactuality: number;
  referenceModels: ParetoEvaluatedModel[];
  paretoModels: string[];
  totalReferenceSavingsUsd: number;
}

export interface LiveMatrixTarget {
  model: string;
  baseUrl: string;
  apiKey: string;
  apiStyle?: "openai-completions" | "openai-responses";
}

export interface LiveMatrixModelResult extends ParetoEvaluatedModel {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  promptCacheHitRatio: number;
  ttftMs?: number;
  judge: JudgeRubricScore;
  error?: string;
}

export interface LiveMultiModelMatrixResult {
  enabled: boolean;
  judgeModel: string;
  judgeSource: "llm" | "deterministic";
  evaluatedAt: string;
  casesPerModel: number;
  models: LiveMatrixModelResult[];
  paretoModels: string[];
  error?: string;
}

function round(val: number, digits = 3): number {
  return Number(val.toFixed(digits));
}

function dominates(a: ParetoCandidate, b: ParetoCandidate): boolean {
  const noWorse =
    a.overallQuality >= b.overallQuality &&
    a.estimatedCostUsd <= b.estimatedCostUsd &&
    a.p95LatencyMs <= b.p95LatencyMs;
  const strictlyBetter =
    a.overallQuality > b.overallQuality ||
    a.estimatedCostUsd < b.estimatedCostUsd ||
    a.p95LatencyMs < b.p95LatencyMs;
  return noWorse && strictlyBetter;
}

/**
 * Computes the non-dominated Pareto frontier maximizing `overallQuality` while
 * minimizing `estimatedCostUsd` and `p95LatencyMs`.
 */
export function computeParetoFrontier<T extends ParetoCandidate>(entries: readonly T[]): Set<string> {
  const optimal = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const candidate = entries[i];
    let dominated = false;
    for (let j = 0; j < entries.length; j++) {
      if (i === j) continue;
      if (dominates(entries[j], candidate)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) optimal.add(candidate.model);
  }
  return optimal;
}

/**
 * Benchmarks the 3D AST-capped evaluation Judge offline (ranking discrimination + local mock LLM
 * AST ceiling enforcement) alongside a deterministic 3-tier cost/quality/latency Pareto matrix.
 */
export async function runJudgeAndParetoBenchmark(graph: CodeGraph): Promise<JudgeAndParetoBenchmarkResult> {
  const hubNode =
    graph.nodes.find((n) => n.id === "apps/server/src/ws-hub.ts") ??
    graph.nodes.find((n) => n.symbols.length > 0) ??
    graph.nodes[0];
  const primarySym = hubNode.symbols[0];
  const symName = primarySym?.name ?? "WsClientHub";
  const startLine = primarySym?.startLine ?? 1;
  const endLine = Math.min(hubNode.lineCount || 40, primarySym?.endLine ?? 20);

  const step0: TourStep = {
    id: "judge-eval:0",
    index: 0,
    timestamp: "2026-12-06T12:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_symbol",
    toolArgs: { name: symName },
    toolSummary: `Read ${hubNode.id}`,
    toolOutputPreview: `${startLine}: export class ${symName} {}`,
    rawReasoning: `Inspecting ${symName} in ${hubNode.id}`,
    targetFiles: [hubNode.id],
    primaryFile: hubNode.id,
    focusRange: { startLine, endLine, symbolName: symName },
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: "Step", why: "", whatFound: "" }
  };
  const step1: TourStep = {
    ...step0,
    id: "judge-eval:1",
    index: 1,
    primaryFile: "apps/server/src/state.ts",
    targetFiles: ["apps/server/src/state.ts"]
  };
  const ctx = {
    graph,
    currentStep: step0,
    steps: [step0, step1],
    definedSymbols: hubNode.symbols.slice(0, 8)
  };

  const groundedNote: NarratorNote = {
    source: "llm",
    status: "ready",
    title: `精读 ${hubNode.label} 的 ${symName}`,
    why: `承接任务目标，确认 ${hubNode.id} 对客户端广播与脱敏的封装边界。`,
    whatFound: `在 \`${hubNode.id}:${startLine}\` 定义了 \`${symName}\`，负责跟踪 WebSocket 角色并脱敏广播事件。`,
    nextStepUsage: `供 #2 中的 \`apps/server/src/state.ts\` 创建并持有 \`${symName}\` 实例进行广播分发。`,
    pitfalls: [`修改 \`${symName}\` 广播载荷或角色计数逻辑前，需同步核对 state.ts 调用点与 WS 事件契约。`],
    focusHint: `重点查看 \`${hubNode.id}:${startLine}-${endLine}\` 与角色计数逻辑`,
    architectureNote: `${hubNode.id} 位于 server 通信边界层，将密钥隔离在 SecretVault 之后。`,
    discardedHypothesis: "排除了直接在 server.ts 内联遍历连接池的做法"
  };

  const boilerplateNote: NarratorNote = {
    source: "llm",
    status: "ready",
    title: "读取代码文件",
    why: "了解逻辑",
    whatFound: "该文件实现了一些辅助类和通信逻辑，提供基础功能。",
    pitfalls: ["注意空指针"]
  };

  const hallucinatedNote: NarratorNote = {
    source: "llm",
    status: "ready",
    title: "误判虚拟网关",
    why: "检查并不存在的路由",
    whatFound: "调用了 `apps/server/src/phantom-gateway.ts:99` 中的 `nonexistentRouterHook`。",
    focusHint: `定位到 ${hubNode.id}:99999`
  };

  const gScore = evaluateNoteDeterministic(groundedNote, ctx);
  const bScore = evaluateNoteDeterministic(boilerplateNote, ctx);
  const hScore = evaluateNoteDeterministic(hallucinatedNote, ctx);

  // Mock lenient LLM Judge returning 5/5/5 for the hallucinated note -> AST ceiling must enforce <= 2.5
  let mockLlmJudgeAstCapped = false;
  let mockLlmCappedFactuality = 5;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                factuality: 5,
                architecturalDepth: 4.8,
                actionability: 4.9,
                rationale: "Lenient judge score prior to AST cap"
              })
            }
          }
        ],
        usage: { prompt_tokens: 320, completion_tokens: 45 }
      })
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Mock judge server failed");

  try {
    const capped = await evaluateNoteWithJudge(hallucinatedNote, ctx, {
      enabled: true,
      language: "zh",
      source: "manual",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: "eval-judge-key",
      model: "mock-lenient-judge"
    });
    mockLlmJudgeAstCapped = Boolean(capped.factualityCappedByAst);
    mockLlmCappedFactuality = capped.factuality;
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // Deterministic 3-tier reference matrix using live Pricing Registry (explicitly labeled offline-reference)
  const specs = [
    {
      model: "deepseek-chat",
      provider: "deepseek",
      overallQuality: 4.25,
      groundingScore: 0.94,
      repairAttempts: 1,
      p95LatencyMs: 980,
      promptTokens: 8_400,
      cachedTokens: 6_200,
      completionTokens: 920
    },
    {
      model: "gpt-4.1-mini",
      provider: "openai",
      overallQuality: 4.52,
      groundingScore: 0.98,
      repairAttempts: 0,
      p95LatencyMs: 640,
      promptTokens: 8_400,
      cachedTokens: 6_200,
      completionTokens: 880
    },
    {
      model: "claude-sonnet-4",
      provider: "anthropic",
      overallQuality: 4.86,
      groundingScore: 1.0,
      repairAttempts: 0,
      p95LatencyMs: 1_520,
      promptTokens: 8_400,
      cachedTokens: 6_200,
      completionTokens: 960
    }
  ];

  const priced = specs.map((spec) => {
    const cost = estimateCallCostUsd({
      model: spec.model,
      promptTokens: spec.promptTokens,
      cachedTokens: spec.cachedTokens,
      completionTokens: spec.completionTokens
    });
    return {
      model: spec.model,
      provider: spec.provider,
      overallQuality: spec.overallQuality,
      groundingScore: spec.groundingScore,
      repairAttempts: spec.repairAttempts,
      p95LatencyMs: spec.p95LatencyMs,
      estimatedCostUsd: cost.totalCostUsd,
      cacheSavingsUsd: cost.cacheSavingsUsd
    };
  });

  const frontier = computeParetoFrontier(priced);
  const referenceModels: ParetoEvaluatedModel[] = priced.map((row) => ({
    ...row,
    paretoOptimal: frontier.has(row.model)
  }));

  return {
    mode: "offline-reference",
    groundedJudgeScore: gScore.overall,
    boilerplateJudgeScore: bScore.overall,
    hallucinatedJudgeScore: hScore.overall,
    monotonicSeparation: gScore.overall > bScore.overall && bScore.overall > hScore.overall,
    mockLlmJudgeAstCapped,
    mockLlmCappedFactuality,
    referenceModels,
    paretoModels: referenceModels.filter((m) => m.paretoOptimal).map((m) => m.model),
    totalReferenceSavingsUsd: Number(
      referenceModels.reduce((sum, m) => sum + m.cacheSavingsUsd, 0).toFixed(6)
    )
  };
}

/**
 * Executes real multi-model `--live` evaluations across configured endpoints, scoring each
 * response with the 3D AST-capped Judge, calculating real USD costs & KV-cache savings, and
 * marking the live Cost/Quality/Latency Pareto frontier.
 */
export async function runLiveMultiModelMatrix(
  graph: CodeGraph,
  targets: readonly LiveMatrixTarget[],
  judgeConfig?: NarratorLlmConfig
): Promise<LiveMultiModelMatrixResult> {
  if (!targets.length) {
    return {
      enabled: false,
      judgeModel: judgeConfig?.model || "deterministic-ast",
      judgeSource: judgeConfig?.enabled ? "llm" : "deterministic",
      evaluatedAt: new Date().toISOString(),
      casesPerModel: 0,
      models: [],
      paretoModels: [],
      error: "No live evaluation models configured."
    };
  }

  const candidates = [
    graph.nodes.find((n) => n.id === "apps/server/src/ws-hub.ts") ??
      graph.nodes.find((n) => n.symbols.length > 0) ??
      graph.nodes[0],
    graph.nodes.find((n) => n.id === "packages/code-graph/src/context-packer.ts") ??
      graph.nodes.filter((n) => n.symbols.length > 0)[1] ??
      graph.nodes[0]
  ];

  const results: LiveMatrixModelResult[] = [];
  for (const target of targets) {
    const telemetry: LlmCallTelemetry[] = [];
    const groundingScores: number[] = [];
    const judgeScores: JudgeRubricScore[] = [];
    let repairAttempts = 0;
    let modelError: string | undefined;

    for (let idx = 0; idx < candidates.length; idx++) {
      const node = candidates[idx];
      const sym = node.symbols[0];
      const step: TourStep = {
        id: `live:${target.model}:${idx}`,
        index: idx,
        timestamp: new Date().toISOString(),
        phase: "read",
        actionKind: "read",
        toolName: "read_symbol",
        toolArgs: { name: sym?.name ?? node.label },
        toolSummary: `Read ${node.id}`,
        toolOutputPreview: `${sym?.startLine ?? 1}: ${sym?.signature ?? sym?.name ?? node.label}`,
        rawReasoning: `Checking ${sym?.name ?? node.label} in ${node.id}`,
        targetFiles: [node.id],
        primaryFile: node.id,
        focusRange: sym ? { startLine: sym.startLine, endLine: sym.endLine, symbolName: sym.name } : undefined,
        blastRadiusFiles: [],
        narrator: { source: "heuristic", status: "ready", title: "Step", why: "", whatFound: "" }
      };

      try {
        const note = await generateLlmNarratorNote(
          {
            task: `Explain core responsibilities of ${node.id}`,
            stepIndex: idx,
            phase: "read",
            actionKind: "read",
            toolSummary: step.toolSummary,
            rawReasoning: step.rawReasoning,
            targetFiles: step.targetFiles,
            primaryFile: step.primaryFile,
            focusRange: step.focusRange,
            toolOutputPreview: step.toolOutputPreview,
            graph,
            definedSymbols: node.symbols.slice(0, 8)
          },
          {
            enabled: true,
            source: "manual",
            language: "zh",
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            model: target.model,
            apiStyle: target.apiStyle,
            onTelemetry: (entry) => telemetry.push(entry)
          }
        );

        groundingScores.push(note.grounding?.score ?? 1);
        repairAttempts += note.grounding?.repairAttempts ?? 0;

        const judgeScore = await evaluateNoteWithJudge(
          note,
          {
            graph,
            currentStep: step,
            steps: [step],
            definedSymbols: node.symbols.slice(0, 8)
          },
          judgeConfig
        );
        judgeScores.push(judgeScore);
      } catch (err) {
        modelError = err instanceof Error ? err.message : String(err);
      }
    }

    const promptTokens = telemetry.reduce((s, t) => s + t.promptTokens, 0);
    const cachedTokens = telemetry.reduce((s, t) => s + t.cachedTokens, 0);
    const completionTokens = telemetry.reduce((s, t) => s + t.completionTokens, 0);
    const latencies = telemetry.map((t) => t.latencyMs).sort((a, b) => a - b);
    const p95LatencyMs = latencies.length
      ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)]
      : 0;
    const ttfts = telemetry.map((t) => t.ttftMs).filter((v): v is number => typeof v === "number");
    const avgTtftMs = ttfts.length ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : undefined;

    const cost = estimateCallCostUsd({
      model: target.model,
      promptTokens,
      cachedTokens,
      completionTokens
    });

    const avgJudge: JudgeRubricScore = judgeScores.length
      ? {
          factuality: round(judgeScores.reduce((s, j) => s + j.factuality, 0) / judgeScores.length, 2),
          architecturalDepth: round(
            judgeScores.reduce((s, j) => s + j.architecturalDepth, 0) / judgeScores.length,
            2
          ),
          actionability: round(judgeScores.reduce((s, j) => s + j.actionability, 0) / judgeScores.length, 2),
          overall: round(judgeScores.reduce((s, j) => s + j.overall, 0) / judgeScores.length, 3),
          source: judgeScores[0].source,
          model: judgeScores[0].model,
          rationale: judgeScores.map((j) => j.rationale).join(" | ").slice(0, 280),
          ...(judgeScores.some((j) => j.factualityCappedByAst) ? { factualityCappedByAst: true } : {})
        }
      : {
          factuality: 1,
          architecturalDepth: 1,
          actionability: 1,
          overall: 1,
          source: "deterministic",
          rationale: modelError || "No successful evaluation"
        };

    const avgGrounding = groundingScores.length
      ? round(groundingScores.reduce((s, g) => s + g, 0) / groundingScores.length, 3)
      : 0;

    results.push({
      model: target.model,
      provider: "live",
      overallQuality: avgJudge.overall,
      groundingScore: avgGrounding,
      repairAttempts,
      p95LatencyMs,
      estimatedCostUsd: cost.totalCostUsd,
      cacheSavingsUsd: cost.cacheSavingsUsd,
      paretoOptimal: false,
      promptTokens,
      cachedTokens,
      completionTokens,
      promptCacheHitRatio: promptTokens > 0 ? round(cachedTokens / promptTokens, 3) : 0,
      ...(avgTtftMs !== undefined ? { ttftMs: avgTtftMs } : {}),
      judge: avgJudge,
      ...(modelError ? { error: modelError } : {})
    });
  }

  const frontier = computeParetoFrontier(results.filter((r) => !r.error));
  for (const r of results) {
    r.paretoOptimal = frontier.has(r.model);
  }

  return {
    enabled: true,
    judgeModel: judgeConfig?.enabled ? judgeConfig.model : "deterministic-ast",
    judgeSource: judgeConfig?.enabled ? "llm" : "deterministic",
    evaluatedAt: new Date().toISOString(),
    casesPerModel: candidates.length,
    models: results,
    paretoModels: results.filter((r) => r.paretoOptimal).map((r) => r.model)
  };
}
