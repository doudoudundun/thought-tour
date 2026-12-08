import { afterEach, describe, expect, it, vi } from "vitest";
import type { TourStep } from "@thought-tour/shared";
import {
  generateHeuristicSessionDossier,
  loadDissectionSkills,
  resolveDissectionSkill,
  synthesizeSessionDossier,
  type NarratorLlmConfig
} from "./index.js";

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-08T10:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_file",
    toolSummary: `Read step ${index}`,
    rawReasoning: `Inspecting step ${index}`,
    targetFiles: [],
    blastRadiusFiles: [],
    narrator: {
      source: "heuristic",
      status: "ready",
      title: `Step ${index}`,
      why: `Check step ${index}`,
      whatFound: `Observed step ${index}`
    },
    ...patch
  };
}

const llmConfig: NarratorLlmConfig = {
  enabled: true,
  source: "manual",
  baseUrl: "http://localhost/v1",
  apiKey: "fixture",
  model: "test-narrator",
  language: "zh",
  reasoningEffort: "medium"
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("session dossier quality", () => {
  it("prefers core modules and files over tests/runs/noise in dominantModule and keyFiles, falling back only when a stage is noise-only", () => {
    const steps: TourStep[] = [
      // Stage 0 (0..3): mixed tests + core traceperf files (noise has more entries, core must still win)
      makeStep(0, {
        actionKind: "read",
        primaryFile: "tests/test_orchestrator.py",
        targetFiles: ["tests/test_orchestrator.py", "fixtures/sample.json", "traceperf/orchestrator.py"]
      }),
      makeStep(1, {
        actionKind: "read",
        primaryFile: "runs/2026/capture_entry.py",
        targetFiles: ["runs/2026/capture_entry.py", "traceperf.py"]
      }),
      makeStep(2, {
        actionKind: "read",
        primaryFile: "traceperf/orchestrator.py",
        targetFiles: ["traceperf/orchestrator.py", "scripts/bench.py", "__tests__/helper.spec.ts"]
      }),
      makeStep(3, {
        actionKind: "read",
        primaryFile: "mocks/fake_runner.py",
        targetFiles: ["mocks/fake_runner.py", "tmp/out.log", "traceperf/orchestrator.py"]
      }),
      // Stage 1 (4..8): edit core module
      makeStep(4, { phase: "edit", actionKind: "edit", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py", "examples/demo.py"] }),
      makeStep(5, { phase: "edit", actionKind: "edit", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(6, { phase: "edit", actionKind: "edit", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(7, { phase: "edit", actionKind: "edit", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(8, { phase: "edit", actionKind: "edit", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      // Stage 2 (9..13): noise-only verify stage -> allowed to fall back to tests
      makeStep(9, { phase: "command", actionKind: "bash", primaryFile: "tests/test_collector.py", targetFiles: ["tests/test_collector.py", "spec/collector_spec.py"] }),
      makeStep(10, { phase: "command", actionKind: "bash", primaryFile: "tests/test_collector.py", targetFiles: ["tests/test_collector.py"] }),
      makeStep(11, { phase: "command", actionKind: "bash", primaryFile: "tests/test_collector.py", targetFiles: ["tests/test_collector.py"] }),
      makeStep(12, { phase: "command", actionKind: "bash", primaryFile: "tests/test_collector.py", targetFiles: ["tests/test_collector.py"] }),
      makeStep(13, { phase: "command", actionKind: "bash", primaryFile: "tests/test_collector.py", targetFiles: ["tests/test_collector.py"] })
    ];

    const dossier = generateHeuristicSessionDossier({
      session: { task: "Inspect traceperf core and run tests", steps },
      language: "zh"
    });

    const firstStage = dossier.phases[0];
    expect(firstStage.dominantModule).toBe("traceperf");
    expect(firstStage.title).not.toContain("tests");
    expect(firstStage.keyFiles).toContain("traceperf/orchestrator.py");
    expect(firstStage.keyFiles?.every((f) => !f.startsWith("tests/") && !f.startsWith("runs/"))).toBe(true);

    const noiseOnlyStage = dossier.phases.at(-1);
    expect(noiseOnlyStage?.dominantModule).toBe("tests");
    expect(noiseOnlyStage?.keyFiles).toEqual(["tests/test_collector.py", "spec/collector_spec.py"]);

    // Top-level dossier.keyFiles ranks core files ahead of noise files
    expect(dossier.keyFiles[0].file).toMatch(/^traceperf/);
  });

  it("generates distinct, informative stage titles across multi-stage read-only discovery sessions", () => {
    const steps: TourStep[] = [
      // Overview / layout
      makeStep(0, { phase: "search", actionKind: "glob", toolName: "get_repo_overview", primaryFile: "traceperf/README.md", targetFiles: ["traceperf/README.md"] }),
      makeStep(1, { phase: "search", actionKind: "glob", toolName: "list_files", primaryFile: "traceperf/cli.py", targetFiles: ["traceperf/cli.py", "traceperf/orchestrator.py"] }),
      makeStep(2, { phase: "search", actionKind: "glob", toolName: "list_files", primaryFile: "traceperf/metrics.py", targetFiles: ["traceperf/metrics.py"] }),
      // Entry & orchestration reads
      makeStep(3, { actionKind: "read", primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py", "traceperf/cli.py"] }),
      makeStep(4, { actionKind: "read", primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py"] }),
      makeStep(5, { actionKind: "read", primaryFile: "traceperf/cli.py", targetFiles: ["traceperf/cli.py"] }),
      makeStep(6, { actionKind: "read", primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py"] }),
      // Search & locate
      makeStep(7, { phase: "search", actionKind: "grep", toolName: "grep_search", toolArgs: { query: "emit_span" }, primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(8, { phase: "search", actionKind: "grep", toolName: "grep_search", toolArgs: { query: "emit_span" }, primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(9, { phase: "search", actionKind: "grep", toolName: "grep_search", toolArgs: { query: "emit_span" }, primaryFile: "traceperf/parser.py", targetFiles: ["traceperf/parser.py"] }),
      // Core implementation reads
      makeStep(10, { actionKind: "read", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py", "traceperf/parser.py"] }),
      makeStep(11, { actionKind: "read", primaryFile: "traceperf/parser.py", targetFiles: ["traceperf/parser.py"] }),
      makeStep(12, { actionKind: "read", primaryFile: "traceperf/collector.py", targetFiles: ["traceperf/collector.py"] }),
      makeStep(13, { actionKind: "read", primaryFile: "traceperf/reporter.py", targetFiles: ["traceperf/reporter.py"] }),
      // Final summary
      makeStep(14, { phase: "plan", actionKind: "summary", primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py"], assistantText: "Traceperf orchestrates spans from cli.py through collector.py to reporter.py." })
    ];

    const zhDossier = generateHeuristicSessionDossier({
      session: { task: "Understand traceperf pipeline", steps },
      language: "zh"
    });
    const zhTitles = zhDossier.phases.map((p) => p.title);
    expect(zhTitles.length).toBeGreaterThanOrEqual(4);
    expect(new Set(zhTitles).size).toBe(zhTitles.length);
    expect(zhTitles.every((t) => t !== "探索定位 · traceperf")).toBe(true);
    expect(zhTitles[0]).toContain("全局摸底");
    expect(zhTitles.some((t) => t.includes("orchestrator.py"))).toBe(true);

    const enDossier = generateHeuristicSessionDossier({
      session: { task: "Understand traceperf pipeline", steps },
      language: "en"
    });
    const enTitles = enDossier.phases.map((p) => p.title);
    expect(new Set(enTitles).size).toBe(enTitles.length);
    expect(enTitles.every((t) => t !== "Explore & locate · traceperf")).toBe(true);
    expect(enTitles[0]).toContain("Overview & layout");
  });

  it("filters meta-prompt and English CoT memory-chatter pivots while keeping genuine code exclusions", () => {
    const steps: TourStep[] = [
      // Noise / meta-only pivots that must be filtered out
      makeStep(0, {
        rawReasoning: "Actually memory says comparator read; but likely verified.",
        narrator: { source: "heuristic", status: "ready", title: "Step 0", why: "Check", whatFound: "Read", discardedHypothesis: "Actually memory says comparator read; but likely verified." }
      }),
      makeStep(1, {
        rawReasoning: "[Working Memory Checkpoint] Actually, the task is vague and uses read-only tools.",
        narrator: { source: "heuristic", status: "ready", title: "Step 1", why: "Check", whatFound: "Read", discardedHypothesis: "不转向代码改动，因为当前为只读探索且无明确用户问题。" }
      }),
      makeStep(2, {
        rawReasoning: "However, no explicit user question was given in the system-style instruction.",
        narrator: { source: "heuristic", status: "ready", title: "Step 2", why: "Check", whatFound: "Read" }
      }),
      makeStep(3, {
        rawReasoning: "Actually, let me check the rest of the code.",
        narrator: { source: "heuristic", status: "ready", title: "Step 3", why: "Check", whatFound: "Read" }
      }),
      // Genuine technical exclusions that must be preserved
      makeStep(4, {
        primaryFile: "traceperf/orchestrator.py",
        targetFiles: ["traceperf/orchestrator.py"],
        rawReasoning: "Actually, exclude runs/2026/capture_entry.py and case12.py; real dispatch lives in orchestrator.py.",
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Step 4",
          why: "Separate run artifacts",
          whatFound: "Found orchestrator dispatch",
          discardedHypothesis: "[Loop Guard: skipped duplicate] Excluded runs/2026/capture_entry.py and case12.py"
        }
      }),
      makeStep(5, {
        primaryFile: "traceperf/collector.py",
        targetFiles: ["traceperf/collector.py"],
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Step 5",
          why: "Filter test doubles",
          whatFound: "Found real collector",
          discardedHypothesis: "Excluded tests/ TestRunner and _FakeSpanCollector"
        }
      }),
      makeStep(6, {
        primaryFile: "store.ts",
        targetFiles: ["store.ts"],
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Step 6",
          why: "Check cache",
          whatFound: "Direct state handoff",
          discardedHypothesis: "Excluded stale cache branch"
        }
      }),
      makeStep(7, {
        primaryFile: "store.ts",
        targetFiles: ["store.ts"],
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Step 7",
          why: "Mid-run check",
          whatFound: "Updated path",
          discardedHypothesis: "Mid-run pivot at step 27"
        }
      })
    ];

    const dossier = generateHeuristicSessionDossier({
      session: { task: "Separate core from test harnesses", steps },
      language: "en"
    });

    const allPivotTexts = [
      ...dossier.pivots,
      ...(dossier.structuredPivots ?? []).map((p) => p.summary)
    ];

    expect(allPivotTexts.some((t) => /memory says|likely verified|task is vague|read-only tools|no explicit user question|只读探索|let me check/i.test(t))).toBe(false);
    expect(allPivotTexts.some((t) => /Loop Guard/i.test(t))).toBe(false);

    expect(dossier.pivots).toEqual([
      "Excluded runs/2026/capture_entry.py and case12.py",
      "Excluded tests/ TestRunner and _FakeSpanCollector",
      "Excluded stale cache branch",
      "Mid-run pivot at step 27"
    ]);
    expect(dossier.structuredPivots?.map((p) => p.stepIndex)).toEqual([4, 5, 6, 7]);
  });

  it("strips Markdown headings, table separators, pipe-table noise, and Loop Guard notices from dossier.summary and stage summaries", () => {
    const steps: TourStep[] = [
      makeStep(0, {
        primaryFile: "traceperf/orchestrator.py",
        targetFiles: ["traceperf/orchestrator.py"],
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Read orchestrator",
          why: "Inspect entry",
          whatFound: "[Loop Guard: trimmed repeated call] ## Entry\n| File | Role |\n|---|---|\n| orchestrator.py | Runner |\nOrchestrator starts all trace tasks."
        }
      }),
      makeStep(1, {
        phase: "plan",
        actionKind: "summary",
        primaryFile: "traceperf/orchestrator.py",
        targetFiles: ["traceperf/orchestrator.py"],
        assistantText: [
          "[Loop Guard: stopped duplicate read]",
          "## Architecture Overview",
          "",
          "| Layer | Primary modules | Role |",
          "|---|---|---|",
          "| Core | traceperf/orchestrator.py | Main pipeline |",
          "",
          "Layer | Backup modules",
          "--- | ---",
          "Aux | traceperf/metrics.py",
          "",
          "Traceperf executes benchmarks in traceperf/orchestrator.py and emits metrics via collector.py."
        ].join("\n"),
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "Summary",
          why: "Synthesize architecture",
          whatFound: "Summary table"
        }
      })
    ];

    const dossier = generateHeuristicSessionDossier({
      session: { task: "Summarize traceperf", steps },
      language: "en"
    });

    expect(dossier.summary).not.toContain("##");
    expect(dossier.summary).not.toContain("|---|");
    expect(dossier.summary).not.toContain("| Layer |");
    expect(dossier.summary).not.toContain("Backup modules");
    expect(dossier.summary).not.toContain("[Loop Guard:");
    expect(dossier.summary).toContain("Traceperf executes benchmarks in traceperf/orchestrator.py and emits metrics via collector.py.");

    const lastPhase = dossier.phases.at(-1);
    expect(lastPhase?.summary).not.toContain("|---|");
    expect(lastPhase?.summary).not.toContain("##");
    expect(lastPhase?.keyTakeaway).toContain("Traceperf executes benchmarks in traceperf/orchestrator.py");
  });

  it("instructs LLM in synthesizeSessionDossier to avoid repeated stage titles, filter meta-prompt pivots, and clean returned Markdown", async () => {
    const steps: TourStep[] = [
      makeStep(0, { primaryFile: "traceperf/orchestrator.py", targetFiles: ["traceperf/orchestrator.py"] })
    ];

    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
      const payload = JSON.parse(String(init.body));
      const systemPrompt = String(payload.messages[0].content);
      expect(systemPrompt).toContain("distinct, concrete title");
      expect(systemPrompt).toContain("tests/, runs/, scripts/");
      expect(systemPrompt).toContain("working memory checkpoint");
      expect(systemPrompt).toContain("clean prose");

      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              goal: "Understand traceperf",
              summary: "## Overview\n| Col | Val |\n|---|---|\n| Core | orchestrator |\n\nCore loop lives in traceperf/orchestrator.py.",
              phases: [{
                title: "剖析 orchestrator.py",
                startStep: 0,
                endStep: 0,
                summary: "## Phase 1\n| A | B |\n|---|---|\nVerified orchestrator dispatch."
              }],
              pivots: [
                "Working memory checkpoint folded 3 items",
                "Excluded runs/case1/capture_entry.py"
              ],
              keyFiles: [{ file: "traceperf/orchestrator.py", role: "core" }],
              structuredPivots: [
                { stepIndex: 0, summary: "Actually memory says comparator read; but likely verified." },
                { stepIndex: 0, summary: "Excluded runs/case1/capture_entry.py" }
              ]
            })
          }
        }]
      }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const skill = resolveDissectionSkill(await loadDissectionSkills(), "architecture-tour");
    const result = await synthesizeSessionDossier({ session: { task: "Understand traceperf", steps }, skill }, llmConfig);
    expect(result.source).toBe("llm");
    expect(result.summary).toBe("Core loop lives in traceperf/orchestrator.py.");
    expect(result.phases[0].summary).toBe("Verified orchestrator dispatch.");
    expect(result.pivots).toEqual(["Excluded runs/case1/capture_entry.py"]);
    expect(result.structuredPivots).toEqual([{ stepIndex: 0, summary: "Excluded runs/case1/capture_entry.py" }]);
  });
});
