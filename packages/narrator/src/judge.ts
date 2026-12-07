import type { GroundingReport, JudgeRubricScore, NarratorNote } from "@thought-tour/shared";
import { extractJsonObject, requestNarratorWithMeta, type NarratorLlmConfig } from "./model.js";
import { verifyNarratorNote, type VerifyNoteContext } from "./verifier.js";

function clampScore(value: number, min = 1, max = 5): number {
  return Math.max(min, Math.min(max, Number(value.toFixed(2))));
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

function weightedOverall(factuality: number, architecturalDepth: number, actionability: number): number {
  return round3(0.45 * factuality + 0.3 * architecturalDepth + 0.25 * actionability);
}

const GENERIC_PITFALL_PATTERNS = [
  /注意空指针/,
  /注意边界条件/,
  /避免出错/,
  /check null/i,
  /handle errors? properly/i,
  /be careful/i
];

function collectContextSymbols(ctx: VerifyNoteContext): string[] {
  const syms = new Set<string>();
  for (const s of ctx.definedSymbols ?? []) {
    if (s.name.length >= 3) syms.add(s.name);
  }
  const primary = ctx.currentStep?.primaryFile;
  if (primary && ctx.graph) {
    const node = ctx.graph.nodes.find((n) => n.id === primary);
    for (const s of node?.symbols ?? []) {
      if (s.name.length >= 3) syms.add(s.name);
    }
  }
  return [...syms];
}

function scoreFromGrounding(
  note: NarratorNote,
  ctx: VerifyNoteContext,
  grounding: GroundingReport
): JudgeRubricScore {
  const hasHighSeverity = grounding.issues.some((i) => i.severity === "high");

  // 1. Factuality (1..5): bound tightly by AST/Trace grounding verification
  let factuality = 1 + 4 * grounding.score;
  if (hasHighSeverity) {
    factuality = Math.min(factuality, 2.5);
  } else if (grounding.issues.length > 0) {
    factuality = Math.min(factuality, 4.0);
  }
  factuality = clampScore(factuality);

  // 2. Architectural Depth (1..5): real AST symbol grounding, structural framing, pitfalls, tradeoffs
  const contextSymbols = collectContextSymbols(ctx);
  const combinedBody = [note.whatFound, note.architectureNote, note.nextStepUsage]
    .filter(Boolean)
    .join("\n");
  const matchedSymbols = contextSymbols.filter((sym) => combinedBody.includes(sym)).length;

  let depth = 1.4;
  if (matchedSymbols >= 2) depth += 1.2;
  else if (matchedSymbols === 1) depth += 0.65;

  if (note.architectureNote && note.architectureNote.trim().length >= 16) {
    depth += 0.9;
  }
  const pitfalls = (note.pitfalls ?? []).filter((p) => p.trim().length >= 14);
  if (pitfalls.length > 0) {
    const allGeneric = pitfalls.every((p) => GENERIC_PITFALL_PATTERNS.some((re) => re.test(p)));
    depth += allGeneric ? 0.25 : 0.9;
  }
  if (note.discardedHypothesis?.trim() || note.socraticQuestion?.trim()) {
    depth += 0.55;
  }
  if (hasHighSeverity) {
    depth = Math.min(depth, 3.2);
  }
  const architecturalDepth = clampScore(depth);

  // 3. Actionability (1..5): line anchors in focusHint, clear nextStepUsage, structured concise whatFound
  let actionability = 1.4;
  const focusHint = note.focusHint?.trim() ?? "";
  if (focusHint.length >= 10) {
    const hasLineAnchor = /(?:L\d+|:\d+|\d+\s*[-–~]\s*\d+|行|[\w-]+\.[a-z]{1,4})/i.test(focusHint);
    actionability += hasLineAnchor ? 1.2 : 0.5;
  }
  if (note.nextStepUsage && note.nextStepUsage.trim().length >= 12) {
    actionability += 1.0;
  }
  const whatLen = note.whatFound.trim().length;
  if (whatLen >= 16 && whatLen <= 220) {
    actionability += 0.85;
  } else if (whatLen > 220) {
    actionability += 0.4;
  }
  if (note.why.trim().length >= 10) {
    actionability += 0.55;
  }
  if (hasHighSeverity) {
    actionability = Math.min(actionability, 3.5);
  }
  actionability = clampScore(actionability);

  const overall = weightedOverall(factuality, architecturalDepth, actionability);
  const rationale = [
    `AST grounding=${grounding.score.toFixed(2)} (${grounding.status}, issues=${grounding.issues.length})`,
    `matchedSymbols=${matchedSymbols}`,
    `pitfalls=${pitfalls.length}`
  ].join("; ");

  return {
    factuality,
    architecturalDepth,
    actionability,
    overall,
    source: "deterministic",
    rationale,
    ...(hasHighSeverity ? { factualityCappedByAst: true } : {})
  };
}

/**
 * Evaluates a NarratorNote across Factuality, Architectural Depth, and Actionability
 * using deterministic AST verification and structural rubric heuristics.
 */
export function evaluateNoteDeterministic(
  note: NarratorNote,
  ctx: VerifyNoteContext
): JudgeRubricScore {
  const grounding = verifyNarratorNote(note, ctx);
  return scoreFromGrounding(note, ctx, grounding);
}

/**
 * Evaluates a NarratorNote with an optional LLM-as-a-Judge endpoint while enforcing
 * a hard AST Factuality ceiling when `verifyNarratorNote` detects high-severity hallucinations.
 */
export async function evaluateNoteWithJudge(
  note: NarratorNote,
  ctx: VerifyNoteContext,
  judgeConfig?: NarratorLlmConfig,
  signal?: AbortSignal
): Promise<JudgeRubricScore> {
  const grounding = verifyNarratorNote(note, ctx);
  const deterministic = scoreFromGrounding(note, ctx, grounding);

  if (!judgeConfig?.enabled || (!judgeConfig.customTransport && (!judgeConfig.baseUrl.trim() || !judgeConfig.model.trim()))) {
    return deterministic;
  }

  const systemPrompt = [
    "You are a strict AI Engineering Quality Judge for ThoughtTour code walkthrough notes.",
    "Score the note on a 1.0 to 5.0 scale across three orthogonal dimensions:",
    "1. factuality (weight 0.45): accuracy of file paths, symbol names, line numbers, and step references against the AST grounding check.",
    "2. architecturalDepth (weight 0.30): concrete symbol/dependency reasoning, blast radius, pitfalls, and hypothesis pivots.",
    "3. actionability (weight 0.25): clear line/file reading focus, concrete next-step handoff, and concise scannable structure.",
    'Respond with strict JSON only: {"factuality": number, "architecturalDepth": number, "actionability": number, "rationale": string}.'
  ].join("\n");

  const userPayload = {
    step: ctx.currentStep
      ? {
          index: ctx.currentStep.index + 1,
          primaryFile: ctx.currentStep.primaryFile,
          focusRange: ctx.currentStep.focusRange,
          toolSummary: ctx.currentStep.toolSummary
        }
      : null,
    definedSymbols: (ctx.definedSymbols ?? []).slice(0, 12).map((s) => `${s.name}:${s.startLine}-${s.endLine}`),
    note: {
      title: note.title,
      why: note.why,
      whatFound: note.whatFound,
      nextStepUsage: note.nextStepUsage,
      pitfalls: note.pitfalls,
      focusHint: note.focusHint,
      architectureNote: note.architectureNote,
      discardedHypothesis: note.discardedHypothesis
    },
    objectiveAstGrounding: grounding
  };

  try {
    const resp = await requestNarratorWithMeta(
      judgeConfig,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(userPayload) }
      ],
      signal
    );
    if (!resp.text) return deterministic;
    const obj = extractJsonObject(resp.text);
    if (!obj) return deterministic;

    const rawFactuality = Number(obj.factuality);
    const rawDepth = Number(obj.architecturalDepth);
    const rawActionability = Number(obj.actionability);
    if (
      !Number.isFinite(rawFactuality) ||
      !Number.isFinite(rawDepth) ||
      !Number.isFinite(rawActionability)
    ) {
      return deterministic;
    }

    const hasHighSeverity = grounding.issues.some((i) => i.severity === "high");
    const clampedRawFactuality = clampScore(rawFactuality);
    const factuality = hasHighSeverity ? Math.min(clampedRawFactuality, 2.5) : clampedRawFactuality;
    const architecturalDepth = clampScore(rawDepth);
    const actionability = clampScore(rawActionability);
    const factualityCappedByAst = hasHighSeverity && clampedRawFactuality > 2.5;

    return {
      factuality,
      architecturalDepth,
      actionability,
      overall: weightedOverall(factuality, architecturalDepth, actionability),
      source: "llm",
      model: judgeConfig.model,
      rationale:
        typeof obj.rationale === "string" && obj.rationale.trim()
          ? obj.rationale.trim().slice(0, 300)
          : deterministic.rationale,
      ...(factualityCappedByAst ? { factualityCappedByAst: true } : {})
    };
  } catch {
    return deterministic;
  }
}
