import { describe, expect, it } from "vitest";
import { aggregateSessionChanges, type CodeGraph, type StepFileEditDiff, type TourSession, type TourStep } from "@thought-tour/shared";
import {
  analyzeStepContractBridge,
  buildFallbackNextStepUsage,
  buildSelectionOccurrenceQuery,
  computeFocusSweepWindow,
  computeImportantFileMap,
  describeStepAction,
  extractCodeBridgeBookmarks,
  extractExcludedStepFiles,
  extractMentionedFiles,
  extractStepEvidence,
  extractStepPitfalls,
  findAllMatchesInLines,
  findAllSelectionOccurrencesInLines,
  findHighlightIntervals,
  findSelectionOccurrenceIntervals,
  formatScannablePoints,
  formatStepAction,
  getHighlightedStepFiles,
  getNextStepDirection,
  getNextStepLink,
  getPriorStepAnchor,
  getStepFileSearchContext,
  getUpcomingFileMap,
  highlightQuerySegments,
  highlightSyntaxTokens,
  parseDependencyResult,
  parseDiffLines,
  parseGlobFileGroups,
  parseGlobFiles,
  parseSearchResultGroups,
  pickPreferredStepFile,
  sanitizeDiscardedHypothesis,
  resolveAutoToolPaneLayout,
  resolveCodeFindKeyAction,
  tokenizeResultMentions,
  tokenizeRichHighlights
} from "./stepPresentation.js";

function makeStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `step:${index}`,
    index,
    timestamp: "2026-12-05T00:00:00Z",
    phase: "search",
    actionKind: "glob",
    toolName: "list_files",
    toolArgs: {},
    toolSummary: "List workspace files",
    rawReasoning: "",
    targetFiles: [],
    blastRadiusFiles: [],
    narrator: {
      source: "llm",
      status: "ready",
      title: `步骤 ${index + 1}：探索步骤`,
      why: "定位入口文件",
      whatFound: "找到入口文件"
    },
    ...patch
  };
}

describe("stepPresentation", () => {
  it("formats a delegated step with its label and child counts", () => {
    const step = makeStep(0, {
      actionKind: "delegate",
      phase: "delegate",
      toolName: "spawn_agent",
      delegation: { runId: "child-1", label: "检查接口", childStepCount: 5, editedFiles: ["src/api.ts"] }
    });

    expect(formatStepAction(step)).toMatchObject({
      verb: "委派子任务",
      targetLabel: "检查接口",
      scopeMetric: "5 步 · 1 文件"
    });
    expect(describeStepAction(step)).toMatchObject({ verb: "委派子任务", accent: "delegate" });

    const toolSummary = "委派接口检查";
    expect(formatStepAction({ ...step, toolSummary, delegation: { runId: "child-1", status: "running" } }))
      .toMatchObject({ targetLabel: toolSummary, scopeMetric: "运行中" });
  });

  it("formats edit and write diff stats and rolls up the same changes for the session overview", () => {
    const editedFile: StepFileEditDiff = {
      filePath: "src/editor.ts",
      changeKind: "modify",
      additions: 2,
      deletions: 1,
      hunks: [{
        oldStart: 7, oldLines: 1, newStart: 7, newLines: 2,
        lines: [
          { kind: "del", oldLine: 7, text: "close();" },
          { kind: "add", newLine: 7, text: "flush();" },
          { kind: "add", newLine: 8, text: "close();" }
        ]
      }]
    };
    const newFile: StepFileEditDiff = {
      filePath: "src/flush.ts",
      changeKind: "create",
      additions: 1,
      deletions: 0,
      hunks: [{
        oldStart: 0, oldLines: 0, newStart: 1, newLines: 1,
        lines: [{ kind: "add", newLine: 1, text: "export const flush = () => {};" }]
      }]
    };
    const edit = makeStep(0, {
      actionKind: "edit",
      toolName: "apply_patch",
      editDiff: { files: [editedFile, newFile], totalAdditions: 3, totalDeletions: 1 }
    });
    const write = makeStep(1, {
      actionKind: "write",
      toolName: "write_file",
      editDiff: { files: [newFile], totalAdditions: 1, totalDeletions: 0 }
    });

    expect(formatStepAction(edit)).toMatchObject({
      targetFile: "src/editor.ts",
      scopeMetric: "2 文件 · +3 / -1",
      diffStats: { additions: 3, deletions: 1, fileCount: 2 }
    });
    expect(describeStepAction(write)).toMatchObject({
      scopeMetric: "+1 / -0 行",
      diffStats: { additions: 1, deletions: 0, fileCount: 1 }
    });
    expect(aggregateSessionChanges([edit, write, makeStep(2)])).toMatchObject({
      totalFiles: 2,
      totalEditSteps: 2,
      totalAdditions: 4,
      totalDeletions: 1,
      files: [
        { filePath: "src/editor.ts", changeKind: "modify", stepIndices: [0] },
        { filePath: "src/flush.ts", changeKind: "create", stepIndices: [0, 1], reasons: [
          { stepIndex: 0, title: "探索步骤", summary: "找到入口文件" },
          { stepIndex: 1, title: "探索步骤", summary: "找到入口文件" }
        ] }
      ]
    });
  });

  it("preserves passed verification and resolves failure locations for older command steps", () => {
    const passed = makeStep(0, {
      actionKind: "bash",
      toolName: "run_command",
      commandVerification: {
        status: "passed", kind: "test", command: "pnpm test", exitCode: 0,
        summary: "测试通过", passedCount: 12, failedCount: 0
      }
    });
    const failed = makeStep(1, {
      actionKind: "bash",
      toolName: "run_command",
      toolSummary: "pnpm typecheck",
      toolOutputPreview: "src/editor.ts(7,3): error TS2345: Argument type mismatch\nCommand exited with code 1"
    });

    expect(formatStepAction(passed).verification).toEqual(passed.commandVerification);
    expect(describeStepAction(failed).verification).toMatchObject({
      status: "failed",
      kind: "typecheck",
      exitCode: 1,
      failedCount: 1,
      failureLocations: [{ file: "src/editor.ts", line: 7, column: 3 }]
    });
  });

  it("formats action summaries for glob, grep, find_symbol, read, and deps steps", () => {
    const globFiles = Array.from({ length: 51 }, (_, i) => `packages/pkg-${i % 3}/src/f${i}.ts`).join("\n");
    expect(formatStepAction(makeStep(0, { toolOutputPreview: globFiles }))).toEqual({
      toolLabel: "list_files",
      targetLabel: "工作区目录",
      statLabel: "51 个文件"
    });
    expect(
      formatStepAction(
        makeStep(0, { toolArgs: { path: "apps/server" }, toolOutputPreview: "apps/server/src/server.ts" })
      )
    ).toEqual({
      toolLabel: "list_files",
      targetLabel: "apps/server",
      statLabel: "1 个文件"
    });

    expect(
      formatStepAction(
        makeStep(1, {
          actionKind: "grep",
          toolName: "search_code",
          toolArgs: { query: "ThoughtTour", path: "apps" },
          searchHits: [
            { file: "apps/server/src/server.ts", line: 31 },
            { file: "apps/server/src/server.ts", line: 189 },
            { file: "apps/vscode-extension/src/extension.ts", line: 172 },
            { file: "apps/vscode-extension/src/extension.ts", line: 244 }
          ]
        })
      )
    ).toEqual({
      toolLabel: "search_code",
      targetLabel: '"ThoughtTour" · apps',
      statLabel: "4 处命中 · 2 文件"
    });

    expect(
      formatStepAction(
        makeStep(2, {
          actionKind: "grep",
          toolName: "find_symbol",
          toolArgs: { name: "buildExplorationGraph" },
          searchHits: []
        })
      )
    ).toEqual({
      toolLabel: "find_symbol",
      targetLabel: '"buildExplorationGraph"',
      statLabel: "0 处命中"
    });

    expect(
      formatStepAction(
        makeStep(3, {
          phase: "read",
          actionKind: "read",
          toolName: "read_file",
          primaryFile: "apps/server/src/server.ts",
          focusRange: { startLine: 10, endLine: 50, symbolName: "startServer" }
        })
      )
    ).toEqual({
      toolLabel: "read_file",
      targetLabel: "apps/server/src/server.ts",
      targetFile: "apps/server/src/server.ts",
      targetLine: 10,
      rangeLabel: "L10–50",
      symbolLabel: "startServer",
      statLabel: "41 行"
    });

    expect(
      formatStepAction(
        makeStep(4, {
          phase: "read",
          actionKind: "deps",
          toolName: "inspect_dependencies",
          primaryFile: "apps/server/src/state.ts",
          discoveredFiles: [
            { file: "apps/server/src/state.ts", role: "focus" },
            { file: "packages/shared/src/types.ts", role: "dependency", reason: "直接依赖" },
            { file: "packages/narrator/src/index.ts", role: "dependency", reason: "直接依赖" }
          ]
        })
      )
    ).toEqual({
      toolLabel: "inspect_dependencies",
      targetLabel: "apps/server/src/state.ts",
      targetFile: "apps/server/src/state.ts",
      statLabel: "2 关联依赖"
    });
  });

  it("extracts module-bucketed chips for large glob outputs and direct chips for small glob outputs", () => {
    const manyFiles = [
      ...Array.from({ length: 8 }, (_, i) => `apps/web/src/f${i}.ts`),
      "apps/web/src/App.tsx",
      ...Array.from({ length: 5 }, (_, i) => `packages/narrator/src/n${i}.ts`),
      "packages/narrator/src/index.ts",
      "apps/server/src/server.ts",
      "apps/server/src/state.ts",
      "packages/shared/src/types.ts",
      "packages/code-graph/src/analyzer.ts",
      "packages/trace-ingest/src/open-cot-runner.ts",
      "README.md"
    ];

    const large = extractStepEvidence(
      makeStep(0, { toolOutputPreview: manyFiles.join("\n") })
    );
    expect(large.rawLineCount).toBe(manyFiles.length);
    expect(large.overflowCount).toBe(1);
    expect(large.chips).toHaveLength(6);
    expect(large.chips[0]).toMatchObject({
      label: "apps/web",
      meta: "9 文件",
      file: "apps/web/src/App.tsx",
      tone: "teal"
    });
    expect(large.chips[1]).toMatchObject({
      label: "packages/narrator",
      meta: "6 文件",
      file: "packages/narrator/src/index.ts",
      tone: "teal"
    });

    const smallFiles = [
      "apps/server/src/server.ts",
      "apps/server/src/state.ts",
      "packages/shared/src/types.ts"
    ];
    const small = extractStepEvidence(
      makeStep(0, { toolOutputPreview: smallFiles.join("\n") })
    );
    expect(small.overflowCount).toBe(0);
    expect(small.chips.map((c) => c.file)).toEqual(smallFiles);
    expect(small.chips[0]).toMatchObject({
      label: "server.ts",
      meta: "server/src",
      tone: "teal"
    });
  });

  it("deduplicates grep hits per file and extracts read, deps, and fallback evidence cleanly", () => {
    const grepEvidence = extractStepEvidence(
      makeStep(1, {
        actionKind: "grep",
        toolName: "search_code",
        searchHits: [
          { file: "apps/server/src/state.ts", line: 788, preview: "addStep(" },
          { file: "apps/vscode-extension/src/extension.ts", line: 172, preview: "a" },
          { file: "apps/vscode-extension/src/extension.ts", line: 244, preview: "b" },
          { file: "apps/vscode-extension/src/extension.ts", line: 380, preview: "c" },
          { file: "apps/web/src/hooks/useWorkbench.ts", line: 20, preview: "ws" },
          { file: "apps/server/src/cli.ts", line: 10 },
          { file: "packages/shared/src/types.ts", line: 1 },
          { file: "apps/web/src/App.tsx", line: 1 }
        ]
      })
    );
    expect(grepEvidence.overflowCount).toBe(1);
    expect(grepEvidence.chips).toHaveLength(5);
    expect(grepEvidence.chips[0]).toMatchObject({
      label: "extension.ts:172",
      meta: "×3",
      file: "apps/vscode-extension/src/extension.ts",
      line: 172,
      tone: "teal"
    });

    const readEvidence = extractStepEvidence(
      makeStep(2, {
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        primaryFile: "apps/server/src/server.ts",
        focusRange: { startLine: 250, endLine: 310, symbolName: "startServer" },
        discoveredFiles: [
          { file: "apps/server/src/server.ts", role: "focus" },
          { file: "apps/server/src/state.ts", role: "dependency", reason: "状态读写" }
        ],
        toolOutputPreview: "250: const graph = state.graph;\n251: if (!graph) return;",
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "精读 server.ts",
          why: "",
          whatFound: ""
        }
      })
    );
    expect(readEvidence.resultText).toContain("250: const graph = state.graph;");
    expect(readEvidence.chips[0]).toMatchObject({
      label: "server.ts",
      meta: "L250–310 · startServer",
      file: "apps/server/src/server.ts",
      line: 250,
      tone: "emerald"
    });
    expect(readEvidence.chips[1]).toMatchObject({
      label: "state.ts",
      meta: "状态读写",
      tone: "neutral"
    });

    const depsEvidence = extractStepEvidence(
      makeStep(3, {
        phase: "read",
        actionKind: "deps",
        primaryFile: "apps/server/src/state.ts",
        discoveredFiles: [
          { file: "apps/server/src/state.ts", role: "focus" },
          { file: "packages/shared/src/types.ts", role: "dependency", reason: "直接依赖" }
        ]
      })
    );
    expect(depsEvidence.chips).toHaveLength(1);
    expect(depsEvidence.chips[0]).toMatchObject({
      label: "types.ts",
      meta: "直接依赖",
      tone: "violet"
    });
  });

  it("returns prior step anchor only after step 0", () => {
    const session: TourSession = {
      id: "s1",
      title: "test",
      task: "test",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 1,
      liveFollow: false,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      steps: [
        makeStep(0, {
          narrator: {
            source: "llm",
            status: "ready",
            title: "步骤 1：扫描仓库入口",
            why: "先看结构",
            whatFound: "确认存在 server.ts 与 App.tsx。"
          }
        }),
        makeStep(1)
      ]
    };

    expect(getPriorStepAnchor(null, 1)).toBeNull();
    expect(getPriorStepAnchor(session, 0)).toBeNull();
    expect(getPriorStepAnchor(session, 1)).toEqual({
      stepIndex: 0,
      title: "扫描仓库入口",
      whatFound: "确认存在 server.ts 与 App.tsx。"
    });
  });

  it("resolves automatic tool pane layout per actionKind and code file availability", () => {
    expect(resolveAutoToolPaneLayout(null, false)).toBe("collapsed");
    expect(resolveAutoToolPaneLayout(makeStep(0, { actionKind: "glob" }), false, false)).toBe("expanded");
    expect(resolveAutoToolPaneLayout(makeStep(0, { actionKind: "glob" }), false, true)).toBe("split");
    expect(resolveAutoToolPaneLayout(makeStep(0, { actionKind: "glob" }), true)).toBe("split");
    expect(resolveAutoToolPaneLayout(makeStep(1, { actionKind: "grep" }), false)).toBe("split");
    expect(resolveAutoToolPaneLayout(makeStep(2, { actionKind: "deps" }), false)).toBe("split");
    expect(resolveAutoToolPaneLayout(makeStep(3, { actionKind: "read" }), false)).toBe("collapsed");
    expect(
      resolveAutoToolPaneLayout(
        makeStep(4, { actionKind: "bash", toolOutputPreview: "diff" }),
        false,
        false
      )
    ).toBe("expanded");
    expect(
      resolveAutoToolPaneLayout(
        makeStep(4, { actionKind: "bash", primaryFile: "a.ts", toolOutputPreview: "diff" }),
        false
      )
    ).toBe("split");
    expect(
      resolveAutoToolPaneLayout(
        makeStep(5, { actionKind: "thought", toolOutputPreview: "", assistantText: "" }),
        false
      )
    ).toBe("collapsed");
  });

  it("computes next step direction and earliest upcoming file badges", () => {
    const session: TourSession = {
      id: "s-dir",
      title: "dir",
      task: "dir",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      steps: [
        makeStep(0, { actionKind: "glob" }),
        makeStep(1, {
          actionKind: "grep",
          toolName: "search_code",
          toolArgs: { query: "startServer" },
          primaryFile: "apps/server/src/server.ts",
          targetFiles: ["apps/server/src/server.ts", "apps/server/src/cli.ts"],
          narrator: {
            source: "llm",
            status: "ready",
            title: "步骤 2：搜索 startServer",
            why: "承接目录结构，定位服务启动入口。",
            whatFound: "命中两处。"
          }
        }),
        makeStep(2, {
          phase: "read",
          actionKind: "read",
          toolName: "read_file",
          primaryFile: "apps/server/src/state.ts",
          targetFiles: ["apps/server/src/state.ts", "apps/server/src/server.ts"]
        })
      ]
    };

    expect(getNextStepDirection(session, 2)).toBeNull();
    expect(getNextStepDirection(session, 0)).toMatchObject({
      stepIndex: 1,
      title: "搜索 startServer",
      toolLabel: "search_code",
      reason: "承接目录结构，定位服务启动入口。"
    });

    const upcoming = getUpcomingFileMap(session, 0);
    expect(upcoming.get("apps/server/src/server.ts")).toEqual({
      stepIndex: 1,
      isImmediateNext: true,
      label: "下一步 #2"
    });
    expect(upcoming.get("apps/server/src/state.ts")).toEqual({
      stepIndex: 2,
      isImmediateNext: false,
      label: "后续 #3"
    });
  });

  it("parses glob groups, grouped search hits, safe highlight segments, deps, and diff lines", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-05T00:00:00Z",
      totalFiles: 3,
      truncated: false,
      entryPoints: ["apps/server/src/cli.ts"],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "apps/server/src/cli.ts",
          label: "cli.ts",
          moduleId: "apps/server",
          language: "typescript",
          lineCount: 60,
          inDegree: 0,
          outDegree: 1,
          pageRank: 0.5,
          isEntryPoint: true,
          symbols: [],
          x: 0,
          y: 0
        }
      ]
    };

    const globGroups = parseGlobFileGroups(
      makeStep(0, {
        toolOutputPreview: [
          "apps/server/src/state.ts",
          "apps/server/src/cli.ts",
          "packages/shared/src/types.ts"
        ].join("\n")
      }),
      graph
    );
    expect(globGroups[0].group).toBe("apps/server");
    expect(globGroups[0].files[0]).toMatchObject({
      path: "apps/server/src/cli.ts",
      name: "src/cli.ts",
      isEntry: true,
      lineCount: 60
    });

    const parsedSearch = parseSearchResultGroups(
      makeStep(1, {
        actionKind: "grep",
        toolName: "search_code",
        toolArgs: { query: "foo(bar)[" },
        searchHits: [],
        toolOutputPreview: [
          "b.ts:20: call foo(bar)[0]",
          "a.ts:10: import FOO(BAR)[1]",
          "b.ts:45: return foo(bar)[2]"
        ].join("\n")
      })
    );
    expect(parsedSearch.totalHits).toBe(3);
    expect(parsedSearch.groups.map((g) => g.file)).toEqual(["b.ts", "a.ts"]);

    expect(highlightQuerySegments("import FOO(BAR)[1];", "foo(bar)[")).toEqual([
      { text: "import ", match: false },
      { text: "FOO(BAR)[", match: true },
      { text: "1];", match: false }
    ]);
    expect(highlightQuerySegments("plain text", "")).toEqual([
      { text: "plain text", match: false }
    ]);

    const deps = parseDependencyResult(
      makeStep(2, {
        actionKind: "deps",
        toolOutputPreview: [
          "Dependencies: packages/shared/src/types.ts",
          "Direct importers: apps/server/src/server.ts",
          "Affected importers: none in graph"
        ].join("\n"),
        blastRadiusFiles: ["apps/server/src/cli.ts"]
      })
    );
    expect(deps).toEqual({
      upstream: ["packages/shared/src/types.ts"],
      directImporters: ["apps/server/src/server.ts"],
      affectedImporters: ["apps/server/src/cli.ts"]
    });

    const diff = parseDiffLines(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "@@ -1,2 +1,2 @@",
        "-oldLine()",
        "+newLine()",
        " unchanged()"
      ].join("\n")
    );
    expect(diff.map((d) => [d.kind, d.file])).toEqual([
      ["file", "src/a.ts"],
      ["hunk", undefined],
      ["del", undefined],
      ["add", undefined],
      ["context", undefined]
    ]);
  });

  it("extracts bounded file mentions, computes importance tiers, picks preferred step files, and tokenizes result mentions", () => {
    const candidateFiles = [
      "apps/server/src/server.ts",
      "apps/server/src/server.tsx",
      "apps/server/src/cli.ts",
      "apps/web/src/App.tsx",
      "apps/web/src/main.tsx",
      "packages/narrator/src/index.ts",
      "packages/shared/src/index.ts",
      "packages/narrator/src/helper.ts",
      "packages/shared/src/helper.ts",
      "apps/vscode-extension/src/extension.ts"
    ];

    const mentioned = extractMentionedFiles(
      [
        "确认存在 apps/server/src/server.ts、cli.ts，apps/web/src/App.tsx 和 packages/narrator 的 helper.ts。",
        "不要误伤 index.ts。"
      ],
      candidateFiles
    );
    expect(mentioned.has("apps/server/src/server.ts")).toBe(true);
    expect(mentioned.has("apps/server/src/server.tsx")).toBe(false);
    expect(mentioned.has("apps/server/src/cli.ts")).toBe(true);
    expect(mentioned.has("apps/web/src/App.tsx")).toBe(true);
    expect(mentioned.has("packages/narrator/src/helper.ts")).toBe(true);
    expect(mentioned.has("packages/shared/src/helper.ts")).toBe(false);
    expect(mentioned.has("packages/narrator/src/index.ts")).toBe(false);

    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-05T00:00:00Z",
      totalFiles: candidateFiles.length,
      truncated: false,
      entryPoints: ["apps/server/src/cli.ts", "apps/web/src/main.tsx"],
      modules: [],
      edges: [],
      nodes: []
    };

    const step0 = makeStep(0, {
      actionKind: "glob",
      primaryFile: undefined,
      narrator: {
        source: "llm",
        status: "ready",
        title: "步骤 1：扫描仓库入口",
        why: "先确认整体文件分布",
        whatFound: "确认存在 apps/server/src/server.ts、cli.ts，apps/web/src/App.tsx。"
      }
    });
    const session: TourSession = {
      id: "s-imp",
      title: "imp",
      task: "imp",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      steps: [
        step0,
        makeStep(1, {
          actionKind: "grep",
          toolName: "search_code",
          primaryFile: "apps/vscode-extension/src/extension.ts",
          targetFiles: ["apps/vscode-extension/src/extension.ts"]
        }),
        makeStep(2, {
          actionKind: "read",
          toolName: "read_file",
          primaryFile: "packages/narrator/src/index.ts",
          targetFiles: ["packages/narrator/src/index.ts"]
        })
      ]
    };

    const map = computeImportantFileMap(session, step0, graph, candidateFiles);
    expect(map.get("apps/vscode-extension/src/extension.ts")).toMatchObject({
      tier: "next",
      score: 100,
      badge: "下一步 #2",
      stepIndex: 1
    });
    expect(map.get("apps/server/src/server.ts")).toMatchObject({
      tier: "key",
      score: 80,
      badge: "本步重点",
      mentioned: true
    });
    expect(map.get("packages/narrator/src/index.ts")).toMatchObject({
      tier: "upcoming",
      score: 70,
      badge: "后续 #3",
      stepIndex: 2
    });
    expect(map.get("apps/web/src/main.tsx")).toMatchObject({
      tier: "entry",
      score: 30,
      badge: "入口",
      isEntry: true
    });

    const highlighted = getHighlightedStepFiles(session, step0, graph, candidateFiles, 4);
    expect(highlighted.map((item) => item.file)).toEqual([
      "apps/vscode-extension/src/extension.ts",
      "apps/server/src/cli.ts",
      "apps/server/src/server.ts",
      "apps/web/src/App.tsx"
    ]);

    expect(pickPreferredStepFile(session, step0, graph, candidateFiles)).toBe(
      "apps/server/src/cli.ts"
    );
    expect(
      pickPreferredStepFile(
        session,
        makeStep(0, {
          actionKind: "glob",
          primaryFile: undefined,
          narrator: { source: "heuristic", status: "ready", title: "扫描", why: "x", whatFound: "" }
        }),
        graph,
        candidateFiles
      )
    ).toBe("apps/vscode-extension/src/extension.ts");

    expect(
      tokenizeResultMentions(
        "确认存在 apps/server/src/server.ts、cli.ts 与 server.tsx 片段。",
        candidateFiles
      )
    ).toEqual([
      { text: "确认存在 " },
      { text: "apps/server/src/server.ts", file: "apps/server/src/server.ts" },
      { text: "、" },
      { text: "cli.ts", file: "apps/server/src/cli.ts" },
      { text: " 与 " },
      { text: "server.tsx", file: "apps/server/src/server.tsx" },
      { text: " 片段。" }
    ]);
  });

  it("extracts per-file search context and overlays inline search highlights across syntax tokens", () => {
    const grepStep = makeStep(1, {
      actionKind: "grep",
      toolName: "search_code",
      toolArgs: { query: "ThoughtTour" },
      searchHits: [
        { file: "apps/server/src/server.ts", line: 189, preview: "Promise<ThoughtTourServer>" },
        { file: "apps/server/src/server.ts", line: 31, preview: "export interface ThoughtTourServer {" },
        { file: "apps/server/src/server.ts", line: 189, preview: "duplicate line" },
        { file: "apps/server/src/cli.ts", line: 47, preview: "ThoughtTour is running" }
      ]
    });

    const ctx = getStepFileSearchContext(grepStep, "apps/server/src/server.ts");
    expect(ctx.query).toBe("ThoughtTour");
    expect(ctx.allowWhitespaceFallback).toBe(false);
    expect(ctx.hitLines).toEqual([31, 189]);
    expect(ctx.hitLineSet.has(31)).toBe(true);
    expect(ctx.hitLineSet.has(189)).toBe(true);
    expect(ctx.totalStepHits).toBe(4);
    expect(ctx.totalStepFiles).toBe(2);

    // Fallback parsing from toolOutputPreview + pattern whitespace fallback
    const patternStep = makeStep(2, {
      actionKind: "grep",
      toolName: "search_code",
      toolArgs: { pattern: "websocket narrator" },
      searchHits: [],
      toolOutputPreview: "apps/server/src/server.ts:42: attach websocket and narrator\n"
    });
    const patCtx = getStepFileSearchContext(patternStep, "apps/server/src/server.ts");
    expect(patCtx.allowWhitespaceFallback).toBe(true);
    expect(patCtx.hitLines).toEqual([42]);

    // Safe alternation and whitespace fallback intervals
    expect(findHighlightIntervals("const ws = new WebSocket();", "ws|WebSocket")).toEqual([
      { start: 6, end: 8 },
      { start: 15, end: 24 }
    ]);
    expect(
      highlightQuerySegments("attach websocket and narrator", "websocket narrator", true)
    ).toEqual([
      { text: "attach ", match: false },
      { text: "websocket", match: true },
      { text: " and ", match: false },
      { text: "narrator", match: true }
    ]);

    // Cross-token highlight slicing preserves token kinds cleanly
    const tokens = [
      { kind: "kw", text: "export" },
      { kind: "plain", text: " " },
      { kind: "kw", text: "interface" },
      { kind: "plain", text: " " },
      { kind: "type", text: "ThoughtTourServer" }
    ];
    expect(highlightSyntaxTokens(tokens, "ThoughtTour")).toEqual([
      { kind: "kw", text: "export", match: false },
      { kind: "plain", text: " ", match: false },
      { kind: "kw", text: "interface", match: false },
      { kind: "plain", text: " ", match: false },
      { kind: "type", text: "ThoughtTour", match: true },
      { kind: "type", text: "Server", match: false }
    ]);

    expect(highlightSyntaxTokens(tokens, "interface Thought")).toEqual([
      { kind: "kw", text: "export", match: false },
      { kind: "plain", text: " ", match: false },
      { kind: "kw", text: "interface", match: true },
      { kind: "plain", text: " ", match: true },
      { kind: "type", text: "Thought", match: true },
      { kind: "type", text: "TourServer", match: false }
    ]);
  });

  it("analyzes contract bridge symbols between consecutive steps and derives fallback handoff & pitfalls", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-05T00:00:00Z",
      totalFiles: 2,
      truncated: true,
      entryPoints: ["apps/server/src/server.ts"],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "packages/shared/src/types.ts",
          label: "types.ts",
          moduleId: "packages/shared",
          language: "typescript",
          lineCount: 450,
          inDegree: 0,
          outDegree: 0,
          pageRank: 0.9,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "LanguageKind", kind: "type", startLine: 1, endLine: 11, exported: true },
            { name: "CodeGraph", kind: "interface", startLine: 62, endLine: 72, exported: true },
            { name: "TourStep", kind: "interface", startLine: 136, endLine: 156, exported: true },
            { name: "TourSession", kind: "interface", startLine: 219, endLine: 239, exported: true },
            { name: "CodeGraphExtra", kind: "interface", startLine: 300, endLine: 310, exported: true }
          ]
        }
      ]
    };

    const step2 = makeStep(2, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "packages/shared/src/types.ts",
      focusRange: { startLine: 1, endLine: 120, symbolName: "LanguageKind" },
      blastRadiusFiles: Array.from({ length: 12 }, (_, i) => `f${i}.ts`),
      narrator: {
        source: "llm",
        status: "ready",
        title: "步骤 3：精读共享类型",
        why: "核对契约",
        whatFound: "确认 CodeGraph。"
      }
    });

    const step3 = makeStep(3, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "apps/server/src/server.ts",
      focusRange: { startLine: 1, endLine: 120, symbolName: "ServerOptions" },
      toolOutputPreview:
        'import type { ChatMessage, CodeGraph, TourSession, TourStep } from "@thought-tour/shared";'
    });

    const session: TourSession = {
      id: "s-bridge",
      title: "bridge",
      task: "bridge",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 2,
      liveFollow: false,
      createdAt: "2026-12-05T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      steps: [makeStep(0), makeStep(1), step2, step3]
    };

    const bridge = analyzeStepContractBridge(session, step2, graph);
    expect(bridge).not.toBeNull();
    expect(bridge?.nextStepIndex).toBe(3);
    expect(bridge?.nextStepFile).toBe("apps/server/src/server.ts");
    expect(bridge?.usedInNext.map((s) => s.name)).toEqual(["CodeGraph"]);
    expect(bridge?.neededOutsideRange.map((s) => s.name)).toEqual(["TourStep", "TourSession"]);
    expect(bridge?.usedInNext.some((s) => s.name === "CodeGraphExtra")).toBe(false);

    const fallbackUsage = buildFallbackNextStepUsage(bridge, step2);
    expect(fallbackUsage).toContain("CodeGraph(L62)");
    expect(fallbackUsage).toContain("TourStep(L136)");
    expect(fallbackUsage).toContain("server.ts");

    const derivedPitfalls = extractStepPitfalls(step2, graph, bridge);
    expect(derivedPitfalls).toHaveLength(1);
    expect(derivedPitfalls[0]).toContain("L1–120");
    expect(derivedPitfalls[0]).toContain("TourStep(L136)");

    const editDerivedPitfalls = extractStepPitfalls(
      makeStep(2, { ...step2, actionKind: "edit", phase: "edit" }),
      graph,
      bridge
    );
    expect(editDerivedPitfalls).toHaveLength(2);
    expect(editDerivedPitfalls[1]).toContain("12 个文件");

    const stepWithExplicitPitfalls = makeStep(2, {
      ...step2,
      narrator: {
        ...step2.narrator,
        pitfalls: ["显式坑点 A", "显式坑点 B", "显式坑点 A", "静态工作区依赖图已截断，下游影响文件数可能不完整。"]
      }
    });
    expect(extractStepPitfalls(stepWithExplicitPitfalls, graph, bridge)).toEqual([
      "显式坑点 A",
      "显式坑点 B"
    ]);
  });

  it("supports whole-word syntax token highlights, scannable point formatting, and rich symbol/field hover tokens", () => {
    const lineTokens = [
      { kind: "prop", text: "lineCount" },
      { kind: "op", text: ":" },
      { kind: "plain", text: " " },
      { kind: "type", text: "number" },
      { kind: "plain", text: " " },
      { kind: "com", text: "// line" }
    ];
    expect(highlightSyntaxTokens(lineTokens, "line", false, true)).toEqual([
      { kind: "prop", text: "lineCount", match: false },
      { kind: "op", text: ":", match: false },
      { kind: "plain", text: " ", match: false },
      { kind: "type", text: "number", match: false },
      { kind: "plain", text: " ", match: false },
      { kind: "com", text: "// ", match: false },
      { kind: "com", text: "line", match: true }
    ]);

    const blocks = formatScannablePoints(
      "读完 types.ts 第 1~120 行：CodeNode 内置 x、y（坐标必填）；FocusRange 含可选 symbolName。"
    );
    expect(blocks).toEqual({
      lead: "读完 types.ts 第 1~120 行",
      points: ["CodeNode 内置 x、y（坐标必填）", "FocusRange 含可选 symbolName"]
    });

    const singleLong = formatScannablePoints(
      "CodeNode 定义了文件节点的几何坐标、核心度评分与全量符号列表，CodeEdge 描述内部模块间的导入导出依赖流向，CodeModule 聚合包级模块边框范围并服务分块渲染，CodeGraph 汇总全图拓扑结构、入口列表与截断状态标识"
    );
    expect(singleLong.points.length).toBeGreaterThanOrEqual(3);

    const fileLines = [
      "export interface CodeNode {", // 1
      "  id: string;", // 2
      "  x: number;", // 3
      "  y: number;", // 4
      "}", // 5
      "export interface FocusRange {", // 6
      "  startLine: number;", // 7
      "  symbolName?: string;", // 8
      "}", // 9
      "export interface DiscoveredFileSignal {", // 10
      "  file: string;", // 11
      "  line?: number;", // 12
      "}" // 13
    ].join("\n");

    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-05T00:00:00Z",
      totalFiles: 2,
      truncated: false,
      entryPoints: [],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "packages/shared/src/types.ts",
          label: "types.ts",
          moduleId: "packages/shared",
          language: "typescript",
          lineCount: 13,
          inDegree: 0,
          outDegree: 0,
          pageRank: 0.9,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "CodeNode", kind: "interface", startLine: 1, endLine: 5, exported: true },
            { name: "FocusRange", kind: "interface", startLine: 6, endLine: 9, exported: true },
            {
              name: "DiscoveredFileSignal",
              kind: "interface",
              startLine: 10,
              endLine: 13,
              exported: true
            }
          ]
        }
      ]
    };

    const segments = tokenizeRichHighlights(
      "在 types.ts 中使用 HTTP 与 CodeNode.x / y，以及 FocusRange 里的 symbolName 和 DiscoveredFileSignal.line。",
      {
        candidateFiles: ["packages/shared/src/types.ts"],
        targetFile: "packages/shared/src/types.ts",
        graph,
        fileContent: fileLines,
        focusRange: { startLine: 1, endLine: 13 }
      }
    );

    expect(segments.find((s) => s.text === "types.ts")).toMatchObject({
      file: "packages/shared/src/types.ts",
      kind: "file"
    });
    // HTTP is a stopword and must NOT be highlighted
    expect(segments.find((s) => s.text === "HTTP")).toBeUndefined();
    expect(segments.find((s) => s.text === "CodeNode.x")).toMatchObject({
      kind: "field",
      hoverTarget: {
        file: "packages/shared/src/types.ts",
        line: 3,
        term: "x",
        kind: "field"
      }
    });
    expect(segments.find((s) => s.text === "y")).toMatchObject({
      kind: "field",
      hoverTarget: {
        file: "packages/shared/src/types.ts",
        line: 4,
        term: "y",
        kind: "field"
      }
    });
    expect(segments.find((s) => s.text === "FocusRange")).toMatchObject({
      kind: "symbol",
      hoverTarget: {
        file: "packages/shared/src/types.ts",
        line: 6,
        endLine: 9,
        term: "FocusRange",
        kind: "symbol"
      }
    });
    expect(segments.find((s) => s.text === "symbolName")).toMatchObject({
      kind: "field",
      hoverTarget: {
        file: "packages/shared/src/types.ts",
        line: 8,
        term: "symbolName",
        kind: "field"
      }
    });
    expect(segments.find((s) => s.text === "DiscoveredFileSignal.line")).toMatchObject({
      kind: "field",
      hoverTarget: {
        file: "packages/shared/src/types.ts",
        line: 12,
        term: "line",
        kind: "field"
      }
    });
  });

  it("formats structured actor tools and resolves AST symbolEdges in analyzeStepContractBridge", () => {
    expect(
      formatStepAction(
        makeStep(0, {
          phase: "search",
          actionKind: "glob",
          toolName: "get_repo_overview",
          toolArgs: {},
          toolSummary: "Inspect repository architecture overview"
        })
      )
    ).toMatchObject({ toolLabel: "get_repo_overview", targetLabel: "项目架构全景" });

    expect(
      formatStepAction(
        makeStep(1, {
          phase: "search",
          actionKind: "grep",
          toolName: "find_references",
          toolArgs: { name: "loadConfig", path: "apps/server" },
          searchHits: [{ file: "apps/server/src/server.ts", line: 12 }]
        })
      )
    ).toMatchObject({
      toolLabel: "find_references",
      targetLabel: '"loadConfig" · apps/server',
      statLabel: "1 处命中 · 1 文件"
    });

    expect(
      formatStepAction(
        makeStep(2, {
          phase: "read",
          actionKind: "read",
          toolName: "read_symbol",
          toolArgs: { name: "loadConfig" },
          primaryFile: "apps/server/src/loader.ts",
          focusRange: { startLine: 5, endLine: 20 }
        })
      )
    ).toMatchObject({ toolLabel: "read_symbol", symbolLabel: "loadConfig", rangeLabel: "L5–20" });

    const graphWithAst: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-06T00:00:00Z",
      totalFiles: 2,
      truncated: false,
      modules: [],
      entryPoints: [],
      edges: [],
      nodes: [
        {
          id: "packages/shared/src/types.ts",
          label: "types.ts",
          moduleId: "packages/shared",
          language: "typescript",
          lineCount: 40,
          inDegree: 1,
          outDegree: 0,
          pageRank: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "computeGoal", kind: "function", startLine: 3, endLine: 10, exported: true },
            { name: "ExtraType", kind: "type", startLine: 25, endLine: 30, exported: true }
          ]
        }
      ],
      symbolEdges: [
        {
          id: "e1",
          sourceFile: "apps/server/src/state.ts",
          sourceSymbol: "refreshDossier",
          targetFile: "packages/shared/src/types.ts",
          targetSymbol: "computeGoal",
          kind: "call",
          line: 90
        },
        {
          id: "e2",
          sourceFile: "apps/server/src/state.ts",
          sourceSymbol: "refreshDossier",
          targetFile: "packages/shared/src/types.ts",
          targetSymbol: "ExtraType",
          kind: "type",
          line: 91
        }
      ]
    };

    const step0 = makeStep(0, {
      phase: "read",
      actionKind: "read",
      primaryFile: "packages/shared/src/types.ts",
      focusRange: { startLine: 1, endLine: 15 }
    });
    const step1 = makeStep(1, {
      phase: "read",
      actionKind: "read",
      primaryFile: "apps/server/src/state.ts",
      toolOutputPreview: "refreshDossier runs without mentioning names"
    });
    const astBridge = analyzeStepContractBridge(
      {
        id: "s-ast",
        title: "ast",
        task: "ast",
        sourceKind: "open-cot-api",
        repoRoot: "/repo",
        status: "completed",
        activeStepIndex: 0,
        liveFollow: false,
        createdAt: "2026-12-06T00:00:00Z",
        updatedAt: "2026-12-06T00:00:00Z",
        steps: [step0, step1]
      },
      step0,
      graphWithAst
    );
    expect(astBridge?.usedInNext.map((s) => s.name)).toEqual(["computeGoal"]);
    expect(astBridge?.neededOutsideRange.map((s) => s.name)).toEqual(["ExtraType"]);
  });

  it("parses get_repo_overview module chips cleanly without leaking Loop Guard or prose lines", () => {
    const preview = [
      "[Loop Guard: cached identical get_repo_overview call #2 — do not repeat this exact query.]",
      "Repository: traceperf (564 indexed files, 10 modules)",
      "Overview: 帧级性能分析工具。",
      "Architecture Layers & Modules:",
      "  - traceperf (36 files): 核心领域 | entries: traceperf.py",
      "  - web (6 files): 界面层 | entries: web/app.js"
    ].join("\n");
    expect(parseGlobFiles(preview, "get_repo_overview")).toEqual([]);
    const overviewStep = makeStep(4, {
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: {},
      toolOutputPreview: preview,
      narrator: {
        source: "heuristic",
        status: "ready",
        title: "步骤 5：盘点 traceperf 模块全景",
        why: "先建立项目模块全景。",
        whatFound: "项目 traceperf 共索引 564 个文件、10 个模块；核心模块分布：traceperf (36 文件)、web (6 文件)"
      }
    });
    const ev = extractStepEvidence(overviewStep);
    expect(ev.chips).toEqual([
      expect.objectContaining({ label: "traceperf", meta: "36 文件", file: "traceperf.py" }),
      expect.objectContaining({ label: "web", meta: "6 文件", file: "web/app.js" })
    ]);
    expect(ev.resultText).not.toContain("Loop Guard");
  });

  it("detects parallel step links, sanitizes meta discardedHypothesis, and restricts analyzeStepContractBridge to read steps", () => {
    const sharedReason = "Let me do parallel calls: read root traceperf.py and find Orchestrator class definition.";
    const s0 = makeStep(0, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "traceperf.py",
      rawReasoning: sharedReason
    });
    const s1 = makeStep(1, {
      phase: "search",
      actionKind: "grep",
      toolName: "find_symbol",
      toolArgs: { name: "Orchestrator" },
      primaryFile: "traceperf/orchestrator.py",
      focusRange: { startLine: 119, endLine: 119 },
      rawReasoning: sharedReason
    });
    const s2 = makeStep(2, {
      phase: "read",
      actionKind: "read",
      toolName: "read_symbol",
      primaryFile: "traceperf/orchestrator.py",
      toolOutputPreview: "sleep(1)"
    });
    const session: TourSession = {
      id: "s-parallel",
      title: "Parallel",
      task: "Analyze",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      steps: [s0, s1, s2]
    };

    expect(getNextStepLink(session, 0)).toMatchObject({
      stepIndex: 1,
      toolLabel: "find_symbol",
      targetLabel: '"Orchestrator"',
      isParallelWithCurrent: true
    });
    expect(getPriorStepAnchor(session, 1)?.isParallelWithPrior).toBe(true);
    expect(getNextStepLink(session, 1)?.isParallelWithCurrent).toBe(false);

    expect(
      sanitizeDiscardedHypothesis("已排除“需提交代码修复或改动方案”的假设，确认本阶段聚焦只读梳理。")
    ).toBeUndefined();
    expect(
      sanitizeDiscardedHypothesis("排除了 tests/ 下 7 个 Test*/_FakeOrchestrator 测试替身。")
    ).toContain("tests/");

    // Non-read step (find_symbol) must NOT produce bogus contract bridge warnings for generic symbols like `sleep`.
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-08T00:00:00Z",
      totalFiles: 1,
      truncated: false,
      entryPoints: [],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "traceperf/orchestrator.py",
          label: "orchestrator.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 1200,
          inDegree: 1,
          outDegree: 1,
          pageRank: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "Orchestrator", kind: "class", startLine: 119, endLine: 1004, exported: true },
            { name: "sleep", kind: "function", startLine: 277, endLine: 280, exported: false }
          ]
        }
      ]
    };
    expect(analyzeStepContractBridge(session, s1, graph)).toBeNull();
  });

  it("does not infer a symbol contract bridge when the next step is a glob overview", () => {
    const current = makeStep(0, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "traceperf.py",
      focusRange: { startLine: 90, endLine: 100 },
      toolOutputPreview: "94: from traceperf.orchestrator import Orchestrator"
    });
    const next = makeStep(1, {
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolOutputPreview: "Orchestrator"
    });
    const session: TourSession = {
      id: "s-glob-bridge",
      title: "glob bridge",
      task: "check false bridge",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      steps: [current, next]
    };
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-08T00:00:00Z",
      totalFiles: 1,
      truncated: false,
      entryPoints: [],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "traceperf.py",
          label: "traceperf.py",
          moduleId: "root",
          language: "python",
          lineCount: 120,
          inDegree: 0,
          outDegree: 1,
          pageRank: 1,
          isEntryPoint: true,
          x: 0,
          y: 0,
          symbols: [
            { name: "Orchestrator", kind: "class", startLine: 94, endLine: 94, exported: true }
          ]
        }
      ]
    };

    expect(analyzeStepContractBridge(session, current, graph)).toBeNull();
  });

  it("extracts the exact import line that bridges traceperf.py to find_symbol Orchestrator", () => {
    const current = makeStep(5, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "traceperf.py",
      focusRange: { startLine: 1, endLine: 120, symbolName: "cmd_skill" },
      toolOutputPreview: [
        "93: def cmd_skill(args):",
        "94:     from traceperf.orchestrator import Orchestrator, BatchOrchestrator",
        "95:     return load_request(args)"
      ].join("\n"),
      narrator: {
        source: "llm",
        status: "ready",
        title: "读取命令入口",
        why: "定位编排器入口",
        whatFound: "找到 Orchestrator 引入位置",
        nextStepUsage: "下一步 #7 从 L94: from traceperf.orchestrator import Orchestrator, BatchOrchestrator 继续。"
      }
    });
    const next = makeStep(6, {
      phase: "search",
      actionKind: "grep",
      toolName: "find_symbol",
      toolArgs: { name: "Orchestrator" },
      toolSummary: "Find symbol Orchestrator",
      primaryFile: "traceperf/orchestrator.py",
      focusRange: { startLine: 119, endLine: 1004, symbolName: "Orchestrator" }
    });
    const session: TourSession = {
      id: "s-code-bookmark",
      title: "code bookmark",
      task: "trace Orchestrator",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 5,
      liveFollow: false,
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      steps: [...Array.from({ length: 5 }, (_, index) => makeStep(index)), current, next]
    };

    expect(extractCodeBridgeBookmarks(session, current, "traceperf.py")).toEqual([
      {
        line: 94,
        nextStepIndex: 6,
        nextLabel: 'find_symbol "Orchestrator"',
        snippet: "from traceperf.orchestrator import Orchestrator, BatchOrchestrator"
      }
    ]);
    expect(extractCodeBridgeBookmarks(session, current, "other.py")).toEqual([]);
  });

  it("annotates inline tokens with cross-file CodeGraph glosses and excludes generic outside methods like __init__/run", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "2026-12-08T00:00:00Z",
      totalFiles: 2,
      truncated: false,
      entryPoints: [],
      modules: [],
      edges: [
        { id: "e1", source: "traceperf/orchestrator.py", target: "traceperf/eventlog.py", kind: "import" }
      ],
      symbolEdges: [
        {
          id: "se1",
          sourceFile: "traceperf/constants.py",
          targetFile: "traceperf/orchestrator.py",
          targetSymbol: "__init__",
          kind: "reference",
          line: 10
        }
      ],
      nodes: [
        {
          id: "traceperf/orchestrator.py",
          label: "orchestrator.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 1200,
          inDegree: 1,
          outDegree: 1,
          pageRank: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "__init__", kind: "method", startLine: 122, endLine: 148, exported: true },
            { name: "__init__", kind: "method", startLine: 1089, endLine: 1110, exported: true },
            { name: "run", kind: "method", startLine: 1152, endLine: 1200, exported: true }
          ]
        },
        {
          id: "traceperf/eventlog.py",
          label: "eventlog.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 120,
          inDegree: 2,
          outDegree: 0,
          pageRank: 0.5,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "EventBus", kind: "class", startLine: 12, endLine: 68, exported: true, signature: "class EventBus" }
          ]
        }
      ]
    };

    const segs = tokenizeRichHighlights("__init__ 建 EventBus 并广播事件", {
      candidateFiles: ["traceperf/orchestrator.py", "traceperf/eventlog.py"],
      targetFile: "traceperf/orchestrator.py",
      graph,
      fileContent: "class Orchestrator:\n    def __init__(self):\n        self.bus = EventBus()",
      focusRange: { startLine: 1, endLine: 3 }
    });
    const initSeg = segs.find((s) => s.text === "__init__");
    const busSeg = segs.find((s) => s.text === "EventBus");
    expect(initSeg?.gloss).toContain("类构造方法");
    expect(initSeg?.gloss).toContain("点击");
    expect(busSeg?.gloss).toContain("traceperf/eventlog.py:L12");
    expect(busSeg?.gloss).toContain("点击");

    // Generic outside methods (__init__ L1089, run L1152) must NOT leak into neededOutsideRange even with AST match.
    const sRead = makeStep(0, {
      phase: "read",
      actionKind: "read",
      primaryFile: "traceperf/orchestrator.py",
      focusRange: { startLine: 119, endLine: 298 }
    });
    const sNext = makeStep(1, {
      phase: "read",
      actionKind: "read",
      primaryFile: "traceperf/constants.py",
      toolOutputPreview: "__init__ run"
    });
    const bridge = analyzeStepContractBridge(
      {
        id: "s-gen",
        title: "gen",
        task: "gen",
        sourceKind: "open-cot-api",
        repoRoot: "/repo",
        status: "completed",
        activeStepIndex: 0,
        liveFollow: false,
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
        steps: [sRead, sNext]
      },
      sRead,
      graph
    );
    expect(bridge?.neededOutsideRange ?? []).toEqual([]);
  });

  it("marks cross-turn prior/next anchors and avoids false cross-turn code bridge bookmarks", () => {
    const s1 = makeStep(0, {
      turnIndex: 1,
      turnPrompt: "第一轮查看编排器",
      phase: "read",
      actionKind: "read",
      primaryFile: "traceperf/orchestrator.py",
      focusRange: { startLine: 119, endLine: 140 },
      toolOutputPreview: "120: from traceperf.constants import EXIT_OK\n"
    });
    const s2 = makeStep(1, {
      turnIndex: 2,
      turnPrompt: "第二轮检查常量定义",
      phase: "read",
      actionKind: "read",
      primaryFile: "traceperf/constants.py",
      focusRange: { startLine: 1, endLine: 30 }
    });
    const sess: TourSession = {
      id: "multi-turn-1",
      title: "multi-turn",
      task: "第一轮查看编排器",
      sourceKind: "agent-live",
      repoRoot: "/repo",
      status: "watching",
      activeStepIndex: 1,
      liveFollow: false,
      createdAt: "2026-12-09T00:00:00Z",
      updatedAt: "2026-12-09T00:01:00Z",
      steps: [s1, s2],
      turns: [
        { turnIndex: 1, prompt: "第一轮查看编排器", startStep: 0, endStep: 0 },
        { turnIndex: 2, prompt: "第二轮检查常量定义", startStep: 1, endStep: 1 }
      ]
    };

    const prior = getPriorStepAnchor(sess, 1);
    expect(prior?.isCrossTurn).toBe(true);
    expect(prior?.priorTurnIndex).toBe(1);
    expect(prior?.currentTurnIndex).toBe(2);
    expect(prior?.currentTurnPrompt).toBe("第二轮检查常量定义");

    const next = getNextStepLink(sess, 0);
    expect(next?.isNewTurnStart).toBe(true);
    expect(next?.nextTurnIndex).toBe(2);
    expect(next?.isParallelWithCurrent).toBe(false);

    expect(extractCodeBridgeBookmarks(sess, s1, "traceperf/orchestrator.py")).toEqual([]);
  });

  it("enriches step action presentations and keeps excluded/noise files out of key focus badges", () => {
    const packStep = makeStep(3, {
      phase: "search",
      actionKind: "grep",
      toolName: "pack_context",
      toolArgs: {
        query: "traceperf CLI entry point orchestration",
        focusFiles: ["traceperf/orchestrator.py", "traceperf/perfetto.py"]
      },
      primaryFile: "traceperf/perfetto.py",
      searchHits: [
        { file: "traceperf/perfetto.py", line: 231 },
        { file: "runs/x6878-foot-window-warmup-20261126/capture_entry.py", line: 17 },
        { file: "traceperf/orchestrator.py", line: 182 },
        { file: "traceperf/report.py", line: 425 },
        { file: "traceperf.py", line: 277 },
        { file: "traceperf/uiserver.py", line: 304 }
      ],
      narrator: {
        source: "llm",
        status: "ready",
        title: "图谱召回锁定 orchestrator 等五主干文件",
        why: "核实主干文件分布。",
        whatFound:
          "锁定 5 个主干文件：traceperf.py、orchestrator.py、perfetto.py、report.py 与 uiserver.py；排除属历史产物的 runs/x6878-foot-window-warmup-20261126/capture_entry.py",
        discardedHypothesis:
          "排除了 runs/x6878-foot-window-warmup-20261126/capture_entry.py：历史单次跑测产物。"
      }
    });

    const action = describeStepAction(packStep);
    expect(action.verb).toBe("语义召回");
    expect(action.accent).toBe("search");
    expect(action.queryText).toBe("traceperf CLI entry point orchestration");
    expect(action.focusFiles).toEqual(["traceperf/orchestrator.py", "traceperf/perfetto.py"]);

    const summaryAction = describeStepAction(
      makeStep(21, { actionKind: "summary", toolName: "", toolSummary: "" })
    );
    expect(summaryAction.verb).toBe("阶段总结");
    expect(summaryAction.targetLabel).toBe("汇总探索脉络与架构结论");

    const bashAction = describeStepAction(
      makeStep(5, {
        actionKind: "bash",
        toolName: "bash",
        toolArgs: { command: "pnpm test" }
      })
    );
    expect(bashAction.verb).toBe("执行命令");
    expect(bashAction.accent).toBe("bash");
    expect(bashAction.commandText).toBe("pnpm test");

    const ev = extractStepEvidence(packStep);
    // Core files are ranked ahead of excluded runs/ artifact so uiserver.py takes slot #5
    expect(ev.chips.map((c) => c.file)).toEqual([
      "traceperf/perfetto.py",
      "traceperf/orchestrator.py",
      "traceperf/report.py",
      "traceperf.py",
      "traceperf/uiserver.py"
    ]);
    expect(ev.overflowCount).toBe(1);

    const impMap = computeImportantFileMap(null, packStep, null, [
      "runs/x6878-foot-window-warmup-20261126/capture_entry.py",
      "traceperf/orchestrator.py"
    ]);
    expect(impMap.has("runs/x6878-foot-window-warmup-20261126/capture_entry.py")).toBe(false);
    expect(impMap.get("traceperf/orchestrator.py")?.tier).toBe("key");

    // In find_symbol with multiple test hits, core file still ranks first and tests are marked excluded
    const symStep = makeStep(6, {
      phase: "search",
      actionKind: "grep",
      toolName: "find_symbol",
      toolArgs: { name: "Orchestrator" },
      searchHits: [
        { file: "tests/test_orchestrator.py", line: 37 },
        { file: "tests/test_orchestrator.py", line: 113 },
        { file: "tests/test_orchestrator.py", line: 153 },
        { file: "traceperf/orchestrator.py", line: 119 },
        { file: "traceperf/orchestrator.py", line: 1086 }
      ],
      narrator: {
        source: "llm",
        status: "ready",
        title: "定位 Orchestrator",
        why: "查找编排器定义",
        whatFound: "找到 traceperf/orchestrator.py 中的类定义，排除 tests/test_orchestrator.py。",
        discardedHypothesis: "排除了 tests/test_orchestrator.py。"
      }
    });
    const symEv = extractStepEvidence(symStep);
    expect(symEv.chips[0]).toMatchObject({
      file: "traceperf/orchestrator.py",
      meta: "×2",
      tone: "teal"
    });
    expect(symEv.chips[0].excluded).toBeUndefined();
    expect(symEv.chips[1]).toMatchObject({
      file: "tests/test_orchestrator.py",
      meta: "×3",
      tone: "neutral",
      excluded: true
    });

    // Directly reading a test file keeps it as an intentional focus (not excluded)
    const readTestStep = makeStep(8, {
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      primaryFile: "tests/test_orchestrator.py"
    });
    expect(
      extractExcludedStepFiles(readTestStep, ["tests/test_orchestrator.py"]).has(
        "tests/test_orchestrator.py"
      )
    ).toBe(false);
  });

  it("builds VS Code-style selection occurrence queries and excludes higher-priority keyword marks", () => {
    const line99 = '    if sub == "validate":';
    const q = buildSelectionOccurrenceQuery("sub ", line99, 99, 7, 11);
    expect(q).toEqual({
      term: "sub",
      wholeWord: true,
      sourceLine: 99,
      sourceStart: 7,
      sourceEnd: 10
    });

    // Multi-line, whitespace, and single-punctuation selections are ignored
    expect(buildSelectionOccurrenceQuery("sub\nfoo", line99, 99, 0, 7)).toBeNull();
    expect(buildSelectionOccurrenceQuery("   ", line99, 99, 0, 3)).toBeNull();
    expect(buildSelectionOccurrenceQuery(":", line99, 99, 24, 25)).toBeNull();

    // Whole-word match highlights standalone `sub` but not `submit` or `sub_cmd`, and skips active selection
    expect(findSelectionOccurrenceIntervals(line99, 99, q)).toEqual([]);
    expect(
      findSelectionOccurrenceIntervals('    if sub == "smoke" or submit or sub_cmd:', 110, q)
    ).toEqual([{ start: 7, end: 10 }]);

    // Same-line second occurrence is highlighted while active selection span is excluded
    const line100 = '    cfg = load_config(resolve_path(req, req["configPath"]))';
    const reqQuery = buildSelectionOccurrenceQuery("req", line100, 100, 35, 38);
    expect(findSelectionOccurrenceIntervals(line100, 100, reqQuery)).toEqual([
      { start: 40, end: 43 }
    ]);

    // Case-sensitive: `sub` does not match `SUB`
    expect(findSelectionOccurrenceIntervals("SUB = sub", 112, q)).toEqual([
      { start: 6, end: 9 }
    ]);

    // Substring selection inside an identifier switches to substring matching
    const subInside = buildSelectionOccurrenceQuery("path", line100, 100, 30, 34);
    expect(subInside?.wholeWord).toBe(false);
    expect(findSelectionOccurrenceIntervals("out_path = resolve_path(p)", 117, subInside)).toEqual([
      { start: 4, end: 8 },
      { start: 19, end: 23 }
    ]);

    // Higher-priority blocked intervals (pinned/hovered keyword or search marks) are never overlaid
    const line93 = "def cmd_skill(args):";
    const cmdQuery = buildSelectionOccurrenceQuery("cmd_skill", "cmd_skill()", 120, 0, 9);
    expect(
      findSelectionOccurrenceIntervals(line93, 93, cmdQuery, [{ start: 4, end: 13 }])
    ).toEqual([]);

    // End-of-line drag with trailing newline still resolves cleanly to single-line variable query
    const line124 = "        self.cfg = cfg";
    const eolCfg = buildSelectionOccurrenceQuery("cfg\n", line124, 124, 19, 22);
    expect(eolCfg).toEqual({
      term: "cfg",
      wholeWord: true,
      sourceLine: 124,
      sourceStart: 19,
      sourceEnd: 22
    });
    // When native selection collapsed after virtualized scroll, excludeSource=false highlights origin too
    expect(findSelectionOccurrenceIntervals(line124, 124, eolCfg, [], false)).toEqual([
      { start: 13, end: 16 },
      { start: 19, end: 22 }
    ]);

    // Full-file selection occurrence scan respects whole-word and case sensitivity
    const fullScan = findAllSelectionOccurrencesInLines(
      [
        "def __init__(self, cfg, batch_cfg):",
        "    self.cfg = cfg",
        "    CFG = cfg['scenario']"
      ],
      eolCfg
    );
    expect(fullScan.matches).toEqual([
      { line: 1, start: 19, end: 22 },
      { line: 2, start: 9, end: 12 },
      { line: 2, start: 15, end: 18 },
      { line: 3, start: 10, end: 13 }
    ]);
  });

  it("finds full-file Ctrl+F matches with case-sensitivity, whole-word, and max-match cap", () => {
    const lines = [
      "sub = args.skill_command",
      'if sub == "validate":',
      "    SUB = submit(sub)",
      "    return sub"
    ];

    // Default case-insensitive substring search
    const insensitive = findAllMatchesInLines(lines, "sub");
    expect(insensitive.truncated).toBe(false);
    expect(insensitive.matches).toEqual([
      { line: 1, start: 0, end: 3 },
      { line: 2, start: 3, end: 6 },
      { line: 3, start: 4, end: 7 },
      { line: 3, start: 10, end: 13 },
      { line: 3, start: 17, end: 20 },
      { line: 4, start: 11, end: 14 }
    ]);

    // Case-sensitive + whole-word search excludes SUB and submit
    const exactWord = findAllMatchesInLines(lines, "sub", {
      matchCase: true,
      wholeWord: true
    });
    expect(exactWord.matches).toEqual([
      { line: 1, start: 0, end: 3 },
      { line: 2, start: 3, end: 6 },
      { line: 3, start: 17, end: 20 },
      { line: 4, start: 11, end: 14 }
    ]);

    // Respects maxMatches cap cleanly
    const capped = findAllMatchesInLines(lines, "sub", { maxMatches: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.matches).toHaveLength(2);

    // Empty query returns empty result
    expect(findAllMatchesInLines(lines, "")).toEqual({ matches: [], truncated: false });
  });

  it("disambiguates duplicate method names across classes using line hints, enclosing class, and focusRange", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "traceperf",
      scannedAt: "2026-12-09T00:00:00Z",
      totalFiles: 1,
      truncated: false,
      entryPoints: [],
      modules: [],
      edges: [],
      nodes: [
        {
          id: "traceperf/orchestrator.py",
          label: "orchestrator.py",
          moduleId: "traceperf",
          language: "python",
          lineCount: 1226,
          inDegree: 1,
          outDegree: 1,
          pageRank: 1,
          isEntryPoint: false,
          x: 0,
          y: 0,
          symbols: [
            { name: "Orchestrator", kind: "class", startLine: 119, endLine: 1004, exported: true },
            { name: "__init__", kind: "method", startLine: 122, endLine: 148, exported: false },
            { name: "run", kind: "method", startLine: 182, endLine: 326, exported: false },
            { name: "BatchOrchestrator", kind: "class", startLine: 1086, endLine: 1204, exported: true },
            { name: "__init__", kind: "method", startLine: 1089, endLine: 1105, exported: false },
            { name: "run", kind: "method", startLine: 1152, endLine: 1204, exported: false }
          ]
        }
      ]
    };

    const opts = {
      candidateFiles: ["traceperf/orchestrator.py"],
      targetFile: "traceperf/orchestrator.py",
      graph,
      focusRange: { startLine: 119, endLine: 298 }
    };

    // Case 1: Code explanation line hint before token `L119–148（__init__ 初始化）` -> L122, not L1089
    const explainSegs = tokenizeRichHighlights("L119–148（__init__ 初始化）：建好输出目录", opts);
    const explainInit = explainSegs.find((s) => s.text === "__init__");
    expect(explainInit?.hoverTarget).toMatchObject({
      file: "traceperf/orchestrator.py",
      line: 122,
      endLine: 148,
      term: "__init__"
    });

    // Case 2: Multiple methods in one sentence under Orchestrator + focusRange -> L122 and L182
    const findingSegs = tokenizeRichHighlights(
      "确认 Orchestrator（L119–1004）通过 __init__（L122–148）装配参数，并由 run()（L182 起）启动执行。",
      opts
    );
    expect(findingSegs.find((s) => s.text === "__init__")?.hoverTarget?.line).toBe(122);
    expect(findingSegs.find((s) => s.text === "run")?.hoverTarget?.line).toBe(182);

    // Case 3: Plain mention without line numbers inside focusRange -> L122
    const plainSegs = tokenizeRichHighlights("在 __init__ 中加载阈值配置", opts);
    expect(plainSegs.find((s) => s.text === "__init__")?.hoverTarget?.line).toBe(122);

    // Case 4: Explicit mention of BatchOrchestrator or explicit L1089 resolves to BatchOrchestrator.__init__
    const batchSegs = tokenizeRichHighlights("BatchOrchestrator 的 __init__ 负责初始化矩阵", opts);
    expect(batchSegs.find((s) => s.text === "__init__")?.hoverTarget?.line).toBe(1089);

    // Case 5: Dotted Class.method resolves to exact method inside that class
    const dottedSegs = tokenizeRichHighlights("调用 BatchOrchestrator.run 驱动批量任务", opts);
    expect(dottedSegs.find((s) => s.text === "BatchOrchestrator.run")?.hoverTarget).toMatchObject({
      file: "traceperf/orchestrator.py",
      line: 1152,
      endLine: 1204,
      term: "run"
    });
  });

  it("turns standalone line numbers, line ranges, and file:line mentions into clickable jump targets", () => {
    const opts = {
      candidateFiles: [
        "traceperf/orchestrator.py",
        "traceperf/constants.py",
        "traceperf/perfetto.py"
      ],
      targetFile: "traceperf/orchestrator.py",
      focusRange: { startLine: 119, endLine: 298 }
    };

    // Standalone range & single lines in current file + Chinese `第 N 行`
    const currentSegs = tokenizeRichHighlights(
      "L151–179（命令记录与启停控制）；本步只读到 L298，可对照第 182–193 行（忽略 L1Cache）。",
      opts
    );
    expect(currentSegs.find((s) => s.text === "L151–179")).toMatchObject({
      kind: "line",
      hoverTarget: {
        file: "traceperf/orchestrator.py",
        line: 151,
        endLine: 179,
        term: "",
        kind: "line"
      }
    });
    expect(currentSegs.find((s) => s.text === "L298")).toMatchObject({
      kind: "line",
      hoverTarget: {
        file: "traceperf/orchestrator.py",
        line: 298,
        endLine: 298,
        term: "",
        kind: "line"
      }
    });
    expect(currentSegs.find((s) => s.text === "第 182–193 行")).toMatchObject({
      kind: "line",
      hoverTarget: {
        file: "traceperf/orchestrator.py",
        line: 182,
        endLine: 193,
        term: "",
        kind: "line"
      }
    });
    expect(currentSegs.find((s) => s.text === "L1")).toBeUndefined();

    // Adjacent other-file line range `traceperf/constants.py（L1–50）` jumps to constants.py, NOT orchestrator.py
    const crossFileSegs = tokenizeRichHighlights(
      "直接读取 traceperf/constants.py（L1–50），并与 traceperf/perfetto.py:231 互证。",
      opts
    );
    expect(crossFileSegs.find((s) => s.text === "L1–50")).toMatchObject({
      kind: "line",
      hoverTarget: {
        file: "traceperf/constants.py",
        line: 1,
        endLine: 50,
        term: "",
        kind: "line"
      }
    });
    expect(crossFileSegs.find((s) => s.text === "traceperf/perfetto.py:231")).toMatchObject({
      file: "traceperf/perfetto.py",
      kind: "file",
      hoverTarget: {
        file: "traceperf/perfetto.py",
        line: 231,
        endLine: 231,
        term: "",
        kind: "line"
      }
    });
  });

  it("extracts diffStats and Git Diff action verb automatically on bash git diff steps", () => {
    const gitDiffStep = makeStep(3, {
      phase: "command",
      actionKind: "bash",
      toolName: "Bash",
      toolArgs: { command: "git diff traceperf/comparator.py" },
      toolSummary: "Bash git diff traceperf/comparator.py",
      primaryFile: undefined,
      targetFiles: [],
      toolOutputPreview: [
        "diff --git a/traceperf/comparator.py b/traceperf/comparator.py",
        "--- a/traceperf/comparator.py",
        "+++ b/traceperf/comparator.py",
        "@@ -10,2 +10,3 @@ def compare():",
        " old_ctx = 1",
        "-return None",
        "+if old_ctx <= 0:",
        "+    return 'INCOMPLETE'"
      ].join("\n")
    });
    const action = describeStepAction(gitDiffStep);
    expect(action.verb).toBe("查看 Git Diff");
    expect(action.targetFile).toBe("traceperf/comparator.py");
    expect(action.diffStats).toEqual({ additions: 2, deletions: 1, fileCount: 1 });
    expect(action.scopeMetric).toBe("+2 / -1 行");
  });

  it("resolves CodeViewer find-bar and selection-occurrence keyboard shortcuts safely", () => {
    const base = {
      key: "",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      findOpen: true,
      canFind: true,
      inFindBar: true,
      inFindInput: true,
      inCodePane: false,
      inViewer: true,
      inEditableOther: false,
      hasSelectionOccurrences: false,
      pickerOrSymbolOpen: false
    };

    // ArrowDown / ArrowUp / Enter / Shift+Enter inside find input
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowDown" })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowUp" })).toEqual({ type: "step-find", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...base, key: "Enter" })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...base, key: "Enter", shiftKey: true })).toEqual({ type: "step-find", delta: -1 });

    // ArrowLeft / ArrowRight stay free for editing inside find input
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowLeft" })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowRight" })).toBeNull();

    // IME composition must never be hijacked
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowDown", isComposing: true })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...base, key: "Enter", keyCode: 229 })).toBeNull();

    // Alt+C / Alt+W toggle flags (including macOS Option key via event.code)
    expect(resolveCodeFindKeyAction({ ...base, key: "ç", code: "KeyC", altKey: true })).toEqual({ type: "toggle-case" });
    expect(resolveCodeFindKeyAction({ ...base, key: "∑", code: "KeyW", altKey: true })).toEqual({ type: "toggle-whole-word" });

    // Focus on a button inside find bar: ArrowUp/Down still step matches, Enter stays native button click
    expect(resolveCodeFindKeyAction({ ...base, key: "ArrowDown", inFindInput: false })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...base, key: "Enter", inFindInput: false })).toBeNull();

    // Focus inside code pane while find bar is open: plain ArrowDown scrolls code, Alt+ArrowDown / F3 / Ctrl+G / Enter step matches
    const inPane = { ...base, inFindBar: false, inFindInput: false, inCodePane: true };
    expect(resolveCodeFindKeyAction({ ...inPane, key: "ArrowDown" })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...inPane, key: "ArrowDown", altKey: true })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "ArrowUp", altKey: true })).toEqual({ type: "step-find", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "F3" })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "F3", shiftKey: true })).toEqual({ type: "step-find", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "g", code: "KeyG", ctrlKey: true })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "G", code: "KeyG", metaKey: true, shiftKey: true })).toEqual({ type: "step-find", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "Enter" })).toEqual({ type: "step-find", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...inPane, key: "Escape" })).toEqual({ type: "close-find" });

    // Focus inside external editable (e.g. chat textarea) ignores plain/Alt arrows and Escape
    const inChat = { ...base, inFindBar: false, inFindInput: false, inViewer: false, inEditableOther: true };
    expect(resolveCodeFindKeyAction({ ...inChat, key: "ArrowDown" })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...inChat, key: "ArrowDown", altKey: true })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...inChat, key: "Escape" })).toBeNull();
    expect(resolveCodeFindKeyAction({ ...inChat, key: "F3" })).toEqual({ type: "step-find", delta: 1 });

    // When find bar is closed and selection occurrences are active: F3 & Alt+Arrow step occurrences
    const selActive = {
      ...base,
      findOpen: false,
      inFindBar: false,
      inFindInput: false,
      inCodePane: true,
      hasSelectionOccurrences: true
    };
    expect(resolveCodeFindKeyAction({ ...selActive, key: "F3" })).toEqual({ type: "step-selection", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...selActive, key: "F3", shiftKey: true })).toEqual({ type: "step-selection", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...selActive, key: "ArrowDown", altKey: true })).toEqual({ type: "step-selection", delta: 1 });
    expect(resolveCodeFindKeyAction({ ...selActive, key: "ArrowUp", altKey: true })).toEqual({ type: "step-selection", delta: -1 });
    expect(resolveCodeFindKeyAction({ ...selActive, key: "ArrowDown" })).toBeNull();
  });

  it("computes bounded GPU-friendly focus sweep windows for narrow, wide, and scrolled ranges", () => {
    expect(computeFocusSweepWindow(undefined, 1226, 1, 80)).toBeNull();
    expect(computeFocusSweepWindow({ startLine: 119, endLine: 119 }, 0, 1, 80)).toBeNull();

    // Narrow 1-line focus (e.g. Step 7 find_symbol L119)
    expect(computeFocusSweepWindow({ startLine: 119, endLine: 119 }, 1226, 90, 180)).toEqual({
      startLine: 119,
      endLine: 119
    });

    // Range <= maxLines passes through verbatim (clamped to totalLines)
    expect(computeFocusSweepWindow({ startLine: 259, endLine: 378 }, 1226, 220, 340, 120)).toEqual({
      startLine: 259,
      endLine: 378
    });

    // Wide 180-line focus (e.g. Step 8 orchestrator L119-298) caps at maxLines anchored at startLine
    expect(computeFocusSweepWindow({ startLine: 119, endLine: 298 }, 1226, 90, 195, 120)).toEqual({
      startLine: 119,
      endLine: 238
    });

    // Already scrolled deep inside a wide range anchors to the visible region
    expect(computeFocusSweepWindow({ startLine: 119, endLine: 298 }, 1226, 220, 290, 120)).toEqual({
      startLine: 179,
      endLine: 298
    });

    // Out-of-bounds line numbers clamp cleanly to [1, totalLines]
    expect(computeFocusSweepWindow({ startLine: 0, endLine: 500 }, 200, 1, 80, 120)).toEqual({
      startLine: 1,
      endLine: 120
    });
  });
});
