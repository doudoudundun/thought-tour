import { describe, expect, it } from "vitest";
import { classifyStepNoise, pruneNoiseSteps, type TourStep } from "@thought-tour/shared";

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-08T00:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolArgs: { path: "src/app.ts", startLine: 1, limit: 50 },
    toolSummary: "read_file src/app.ts",
    toolOutputPreview: "1: export function main() {}",
    rawReasoning: "Inspect entry point.",
    targetFiles: ["src/app.ts"],
    primaryFile: "src/app.ts",
    focusRange: { startLine: 1, endLine: 50 },
    blastRadiusFiles: [],
    narrator: {
      source: "heuristic",
      status: "ready",
      title: `Step ${index + 1}`,
      why: "Check code",
      whatFound: "Found main"
    },
    ...patch
  };
}

describe("step-hygiene: pruneNoiseSteps and classifyStepNoise", () => {
  it("filters Loop Guard repeats, duplicate reads, subsumed ranges, redundant symbol lookups, hallucinated path errors, and meta empty-spins while keeping normal exploration & negative searches", () => {
    const steps: TourStep[] = [
      // 0: valid overview
      makeStep(0, {
        phase: "search",
        actionKind: "glob",
        toolName: "get_repo_overview",
        toolArgs: {},
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: "Repository: demo (20 indexed files, 2 modules)"
      }),
      // 1: Loop Guard repeat of overview -> REMOVED (loop-repeat)
      makeStep(1, {
        phase: "search",
        actionKind: "glob",
        toolName: "get_repo_overview",
        toolArgs: {},
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: "[Loop Guard: cached identical get_repo_overview call #2 — do not repeat]\nRepository: demo"
      }),
      // 2: Hallucinated non-existent file read -> REMOVED (hallucination)
      makeStep(2, {
        toolName: "read_file",
        toolArgs: { path: "src/does_not_exist.ts" },
        primaryFile: "src/does_not_exist.ts",
        toolOutputPreview: "Error: ENOENT: no such file or directory, open 'src/does_not_exist.ts'"
      }),
      // 3: Legitimate 0-hit search ruling out a hypothesis -> KEPT!
      makeStep(3, {
        phase: "search",
        actionKind: "grep",
        toolName: "search_code",
        toolArgs: { query: "legacyAuthToken" },
        primaryFile: undefined,
        targetFiles: [],
        searchHits: [],
        focusRange: undefined,
        toolOutputPreview: "No matches found for legacyAuthToken"
      }),
      // 4: Legitimate read of a candidate file that turns out NOT to be the right place -> KEPT!
      makeStep(4, {
        toolName: "read_file",
        toolArgs: { path: "src/candidate.ts", startLine: 1, limit: 80 },
        primaryFile: "src/candidate.ts",
        focusRange: { startLine: 1, endLine: 80 },
        rawReasoning: "Actually, candidate.ts only formats logs; let's rule it out and inspect core.ts instead.",
        toolOutputPreview: "1: export function formatLog() {}"
      }),
      // 5: Read core.ts L100-220 -> KEPT!
      makeStep(5, {
        toolName: "read_file",
        toolArgs: { path: "src/core.ts", startLine: 100, limit: 120 },
        primaryFile: "src/core.ts",
        focusRange: { startLine: 100, endLine: 220 },
        toolOutputPreview: "100: export function aggregate() { return 1; }"
      }),
      // 6: Strictly subsumed re-read of core.ts L120-180 -> REMOVED (loop-repeat)
      makeStep(6, {
        toolName: "read_file",
        toolArgs: { path: "src/core.ts", startLine: 120, limit: 60 },
        primaryFile: "src/core.ts",
        focusRange: { startLine: 120, endLine: 180 },
        toolOutputPreview: "120: return 1;"
      }),
      // 7: Redundant find_symbol for aggregate already read inside L100-220 -> REMOVED (loop-repeat)
      makeStep(7, {
        phase: "search",
        actionKind: "grep",
        toolName: "find_symbol",
        toolArgs: { name: "aggregate" },
        primaryFile: "src/core.ts",
        focusRange: { startLine: 100, endLine: 100 },
        toolOutputPreview: "src/core.ts:100-150 [function] aggregate"
      }),
      // 8: Empty meta-checkpoint spinning thought -> REMOVED (empty-spin)
      makeStep(8, {
        phase: "plan",
        actionKind: "thought",
        toolName: undefined,
        toolArgs: undefined,
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: undefined,
        rawReasoning: "The task is vague — the user's message is a working memory checkpoint and instructions."
      }),
      // 9: Edit core.ts -> KEPT and resets read coverage!
      makeStep(9, {
        phase: "edit",
        actionKind: "edit",
        toolName: "edit_file",
        toolArgs: { path: "src/core.ts" },
        primaryFile: "src/core.ts",
        focusRange: { startLine: 120, endLine: 130 },
        toolOutputPreview: "Updated src/core.ts"
      }),
      // 10: Re-read core.ts L120-180 AFTER edit -> KEPT (post-edit verification)!
      makeStep(10, {
        toolName: "read_file",
        toolArgs: { path: "src/core.ts", startLine: 120, limit: 60 },
        primaryFile: "src/core.ts",
        focusRange: { startLine: 120, endLine: 180 },
        toolOutputPreview: "120: return 2;"
      })
    ];

    const result = pruneNoiseSteps(steps);
    expect(result.removedCount).toBe(5);
    expect(result.removedByReason).toEqual({
      "loop-repeat": 3,
      hallucination: 1,
      "empty-spin": 1,
      "history-context": 0
    });
    expect(result.steps.map((s) => s.id)).toEqual([
      "step:0",
      "step:3",
      "step:4",
      "step:5",
      "step:9",
      "step:10"
    ]);
    expect(result.steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(result.indexMap[1]).toBe(1);
    expect(result.indexMap[10]).toBe(5);
  });

  it("leaves synthetic test steps without toolName/preview untouched", () => {
    const s0 = makeStep(0, { toolName: undefined, toolArgs: undefined, toolOutputPreview: undefined });
    const s1 = makeStep(1, { toolName: undefined, toolArgs: undefined, toolOutputPreview: undefined });
    expect(classifyStepNoise(s1, [s0])).toBeNull();
    expect(pruneNoiseSteps([s0, s1]).removedCount).toBe(0);
  });

  it("resets read/tool history at turnBoundaryIndices while still pruning within-turn noise and reporting keptOriginalIndices", () => {
    const steps: TourStep[] = [
      // Turn 1 (0..1): valid list_files + read_file
      makeStep(0, {
        phase: "search",
        actionKind: "glob",
        toolName: "list_files",
        toolArgs: {},
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: "src/app.ts"
      }),
      makeStep(1, {
        toolName: "read_file",
        toolArgs: { path: "src/app.ts", startLine: 1, limit: 50 },
        primaryFile: "src/app.ts",
        focusRange: { startLine: 1, endLine: 50 },
        toolOutputPreview: "1: export function main() {}"
      }),
      // Turn 2 starts at index 2: legitimate follow-up list_files & read_file matching Turn 1 -> KEPT
      makeStep(2, {
        phase: "search",
        actionKind: "glob",
        toolName: "list_files",
        toolArgs: {},
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: "src/app.ts"
      }),
      makeStep(3, {
        toolName: "read_file",
        toolArgs: { path: "src/app.ts", startLine: 1, limit: 50 },
        primaryFile: "src/app.ts",
        focusRange: { startLine: 1, endLine: 50 },
        toolOutputPreview: "1: export function main() {}"
      }),
      // Turn 2 duplicate read within the same turn -> REMOVED
      makeStep(4, {
        toolName: "read_file",
        toolArgs: { path: "src/app.ts", startLine: 1, limit: 50 },
        primaryFile: "src/app.ts",
        focusRange: { startLine: 1, endLine: 50 },
        toolOutputPreview: "1: export function main() {}"
      }),
      // Turn 2 Loop Guard repeat -> REMOVED
      makeStep(5, {
        toolName: "search_code",
        actionKind: "grep",
        phase: "search",
        toolArgs: { pattern: "main" },
        primaryFile: undefined,
        targetFiles: [],
        focusRange: undefined,
        toolOutputPreview: "[Loop Guard: cached identical search_code call #2]\nsrc/app.ts:1: main"
      }),
      // Turn 2 hallucinated path error -> REMOVED
      makeStep(6, {
        toolName: "read_file",
        toolArgs: { path: "src/missing.ts" },
        primaryFile: "src/missing.ts",
        focusRange: undefined,
        toolOutputPreview: "Error: ENOENT: no such file or directory, open 'src/missing.ts'"
      })
    ];

    const result = pruneNoiseSteps(steps, { turnBoundaryIndices: new Set([2]) });
    expect(result.removedCount).toBe(3);
    expect(result.removedByReason).toEqual({
      "loop-repeat": 2,
      hallucination: 1,
      "empty-spin": 0,
      "history-context": 0
    });
    expect(result.steps.map((s) => s.id)).toEqual(["step:0", "step:1", "step:2", "step:3"]);
    expect(result.steps.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(result.keptOriginalIndices).toEqual([0, 1, 2, 3]);
  });
});
