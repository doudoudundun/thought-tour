import type {
  CodeGraph,
  TourSession,
  TourStep,
  TrajectoryAntiPatternKind,
  TrajectoryBranchMetrics,
  TrajectoryDiffReport
} from "@thought-tour/shared";
import { analyzeTrajectoryDiagnostics } from "./diagnostics.js";

function stableArgsKey(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.map((v) => (typeof v === "string" ? v.trim() : v)));
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v !== undefined) sorted[k] = typeof v === "string" ? v.trim() : v;
    }
    return JSON.stringify(sorted);
  }
  return "";
}

function stepFingerprint(step: TourStep): string {
  return `${step.toolName ?? ""}\0${step.actionKind}\0${step.primaryFile ?? ""}\0${step.toolSummary}\0${stableArgsKey(step.toolArgs)}`;
}

function deriveModuleFallback(file: string): string {
  const parts = file.split("/");
  if (parts.length <= 1) return "root";
  if (
    (parts[0] === "packages" || parts[0] === "apps" || parts[0] === "src" || parts[0] === "services") &&
    parts.length >= 3
  ) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

interface BranchCollected {
  metrics: TrajectoryBranchMetrics;
  filesSet: Set<string>;
  modulesSet: Set<string>;
  antiPatternSet: Set<TrajectoryAntiPatternKind>;
}

function collectBranch(
  session: TourSession,
  divergenceStepIndex: number,
  moduleByFile: ReadonlyMap<string, string>,
  graph?: CodeGraph | null
): BranchCollected {
  const steps = session.steps;
  const diag = analyzeTrajectoryDiagnostics(steps, graph);
  const filesSet = new Set<string>();
  const modulesSet = new Set<string>();

  for (const step of steps) {
    const candidates = step.primaryFile ? [step.primaryFile, ...step.targetFiles] : step.targetFiles;
    for (const file of candidates) {
      if (!file) continue;
      filesSet.add(file);
      modulesSet.add(moduleByFile.get(file) ?? deriveModuleFallback(file));
    }
  }

  const antiPatternSet = new Set<TrajectoryAntiPatternKind>(diag.antiPatterns.map((a) => a.kind));
  const telemetry = session.telemetry;

  return {
    metrics: {
      sessionId: session.id,
      title: session.title,
      ...(session.actorModel ? { actorModel: session.actorModel } : {}),
      totalSteps: steps.length,
      postForkSteps: Math.max(0, steps.length - divergenceStepIndex),
      uniqueFiles: filesSet.size,
      uniqueModules: modulesSet.size,
      healthScore: diag.score,
      antiPatternCount: diag.antiPatterns.length,
      antiPatternKinds: [...antiPatternSet],
      duplicateCallCount: diag.duplicateCallCount,
      toolErrorCount: diag.toolErrorCount,
      promptTokens: telemetry?.promptTokens ?? 0,
      cachedTokens: telemetry?.cachedTokens ?? 0,
      completionTokens: telemetry?.completionTokens ?? 0,
      promptCacheHitRatio: telemetry?.promptCacheHitRatio ?? 0,
      ...(telemetry?.avgGroundingScore !== undefined ? { avgGroundingScore: telemetry.avgGroundingScore } : {})
    },
    filesSet,
    modulesSet,
    antiPatternSet
  };
}

function resolveDivergenceIndex(baseline: TourSession, candidate: TourSession): number {
  const limit = Math.min(baseline.steps.length, candidate.steps.length);
  if (candidate.forkOrigin?.parentSessionId === baseline.id) {
    return Math.max(0, Math.min(candidate.forkOrigin.forkedFromStepIndex, limit));
  }
  if (baseline.forkOrigin?.parentSessionId === candidate.id) {
    return Math.max(0, Math.min(baseline.forkOrigin.forkedFromStepIndex, limit));
  }
  for (let i = 0; i < limit; i++) {
    if (stepFingerprint(baseline.steps[i]) !== stepFingerprint(candidate.steps[i])) {
      return i;
    }
  }
  return limit;
}

/**
 * Computes a counterfactual trajectory comparison between a baseline session and a forked/candidate
 * session, quantifying health-score recovery, anti-pattern resolution, step/token deltas, and coverage shifts.
 */
export function computeTrajectoryDiff(
  baseline: TourSession,
  candidate: TourSession,
  graph?: CodeGraph | null
): TrajectoryDiffReport {
  const moduleByFile = new Map<string, string>(
    (graph?.nodes ?? []).map((n) => [n.id, n.moduleId])
  );
  const divergenceStepIndex = resolveDivergenceIndex(baseline, candidate);
  const sharedPrefixSteps = divergenceStepIndex;

  const base = collectBranch(baseline, divergenceStepIndex, moduleByFile, graph);
  const cand = collectBranch(candidate, divergenceStepIndex, moduleByFile, graph);

  const deltas = {
    stepsDelta: cand.metrics.totalSteps - base.metrics.totalSteps,
    postForkStepsDelta: cand.metrics.postForkSteps - base.metrics.postForkSteps,
    healthScoreDelta: cand.metrics.healthScore - base.metrics.healthScore,
    antiPatternDelta: cand.metrics.antiPatternCount - base.metrics.antiPatternCount,
    duplicateCallDelta: cand.metrics.duplicateCallCount - base.metrics.duplicateCallCount,
    promptTokensDelta: cand.metrics.promptTokens - base.metrics.promptTokens,
    completionTokensDelta: cand.metrics.completionTokens - base.metrics.completionTokens,
    uniqueFilesDelta: cand.metrics.uniqueFiles - base.metrics.uniqueFiles,
    uniqueModulesDelta: cand.metrics.uniqueModules - base.metrics.uniqueModules
  };

  const onlyInBaselineFiles = [...base.filesSet].filter((f) => !cand.filesSet.has(f)).sort();
  const onlyInCandidateFiles = [...cand.filesSet].filter((f) => !base.filesSet.has(f)).sort();
  const sharedFiles = [...cand.filesSet].filter((f) => base.filesSet.has(f)).sort();

  const onlyInBaselineModules = [...base.modulesSet].filter((m) => !cand.modulesSet.has(m)).sort();
  const onlyInCandidateModules = [...cand.modulesSet].filter((m) => !base.modulesSet.has(m)).sort();

  const resolvedAntiPatterns = [...base.antiPatternSet].filter((k) => !cand.antiPatternSet.has(k));
  const introducedAntiPatterns = [...cand.antiPatternSet].filter((k) => !base.antiPatternSet.has(k));

  let verdict: TrajectoryDiffReport["verdict"];
  if (
    introducedAntiPatterns.length === 0 &&
    ((deltas.healthScoreDelta > 0 && deltas.antiPatternDelta <= 0 && deltas.duplicateCallDelta <= 0) ||
      (deltas.healthScoreDelta === 0 &&
        deltas.antiPatternDelta <= 0 &&
        (deltas.duplicateCallDelta < 0 || (deltas.stepsDelta < 0 && deltas.uniqueModulesDelta >= 0))))
  ) {
    verdict = "improved";
  } else if (
    resolvedAntiPatterns.length === 0 &&
    deltas.antiPatternDelta >= 0 &&
    deltas.healthScoreDelta <= 0 &&
    (deltas.healthScoreDelta < 0 || introducedAntiPatterns.length > 0 || deltas.duplicateCallDelta > 0)
  ) {
    verdict = "regressed";
  } else if (
    deltas.healthScoreDelta === 0 &&
    deltas.antiPatternDelta === 0 &&
    deltas.duplicateCallDelta === 0 &&
    deltas.stepsDelta === 0 &&
    onlyInBaselineFiles.length === 0 &&
    onlyInCandidateFiles.length === 0
  ) {
    verdict = "equivalent";
  } else if (
    (deltas.healthScoreDelta > 0 || resolvedAntiPatterns.length > 0 || deltas.stepsDelta < 0) &&
    (deltas.healthScoreDelta < 0 ||
      introducedAntiPatterns.length > 0 ||
      deltas.duplicateCallDelta > 0 ||
      deltas.stepsDelta > 4)
  ) {
    verdict = "tradeoff";
  } else if (deltas.healthScoreDelta > 0) {
    verdict = "improved";
  } else if (deltas.healthScoreDelta < 0) {
    verdict = "regressed";
  } else {
    verdict = "tradeoff";
  }

  const summaryParts: string[] = [
    `自第 #${divergenceStepIndex + 1} 步分叉（共享前缀 ${sharedPrefixSteps} 步）`
  ];
  if (deltas.healthScoreDelta !== 0) {
    summaryParts.push(
      `健康分 ${base.metrics.healthScore} -> ${cand.metrics.healthScore} (${deltas.healthScoreDelta > 0 ? "+" : ""}${deltas.healthScoreDelta})`
    );
  } else {
    summaryParts.push(`健康分持平 (${cand.metrics.healthScore})`);
  }
  if (resolvedAntiPatterns.length) {
    summaryParts.push(`消除反模式 ${resolvedAntiPatterns.join("、")}`);
  }
  if (introducedAntiPatterns.length) {
    summaryParts.push(`新引入 ${introducedAntiPatterns.join("、")}`);
  }
  if (deltas.stepsDelta !== 0) {
    summaryParts.push(
      `总步数 ${deltas.stepsDelta > 0 ? `+${deltas.stepsDelta}` : deltas.stepsDelta} 步`
    );
  }
  if (onlyInCandidateFiles.length) {
    summaryParts.push(`新触达 ${onlyInCandidateFiles.length} 个文件`);
  }

  return {
    baselineSessionId: baseline.id,
    candidateSessionId: candidate.id,
    divergenceStepIndex,
    sharedPrefixSteps,
    baseline: base.metrics,
    candidate: cand.metrics,
    deltas,
    onlyInBaselineFiles,
    onlyInCandidateFiles,
    sharedFiles,
    onlyInBaselineModules,
    onlyInCandidateModules,
    resolvedAntiPatterns,
    introducedAntiPatterns,
    verdict,
    summary: summaryParts.join("，") + "。"
  };
}
