import { describe, expect, it } from "vitest";
import type { CodeGraph, StepFileEditDiff, WorkspaceGitDiffResponse } from "@thought-tour/shared";
import { buildGitWalkthroughPlan, sortDiffFilesTopologically } from "./git-walkthrough.js";

function makeDiff(filePath: string, additions = 5, deletions = 2): StepFileEditDiff {
  return {
    filePath,
    changeKind: "modify",
    additions,
    deletions,
    hunks: [
      {
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 5,
        lines: [
          { kind: "context", oldLine: 10, newLine: 10, text: "export function demo() {" },
          { kind: "add", newLine: 11, text: "  return 42;" }
        ]
      }
    ]
  };
}

describe("git-walkthrough topological ordering", () => {
  it("orders contracts/types -> upstream deps -> downstream callers -> entrypoints -> tests", () => {
    const graph: CodeGraph = {
      repoRoot: "/repo/demo",
      repoName: "demo",
      scannedAt: "2026-12-11T00:00:00Z",
      totalFiles: 5,
      truncated: false,
      modules: [],
      entryPoints: ["apps/server/src/server.ts"],
      nodes: [
        { id: "packages/shared/src/types.ts", label: "types.ts", moduleId: "packages/shared", language: "typescript", lineCount: 100, inDegree: 4, outDegree: 0, pageRank: 1, isEntryPoint: false, symbols: [], x: 0, y: 0 },
        { id: "apps/server/src/core.ts", label: "core.ts", moduleId: "apps/server", language: "typescript", lineCount: 80, inDegree: 3, outDegree: 1, pageRank: 0.8, isEntryPoint: false, symbols: [{ name: "computeScore", kind: "function", startLine: 8, endLine: 20, exported: true }], x: 0, y: 0 },
        { id: "apps/server/src/service.ts", label: "service.ts", moduleId: "apps/server", language: "typescript", lineCount: 90, inDegree: 1, outDegree: 2, pageRank: 0.5, isEntryPoint: false, symbols: [], x: 0, y: 0 },
        { id: "apps/server/src/server.ts", label: "server.ts", moduleId: "apps/server", language: "typescript", lineCount: 120, inDegree: 0, outDegree: 2, pageRank: 0.4, isEntryPoint: true, symbols: [], x: 0, y: 0 },
        { id: "apps/server/src/service.test.ts", label: "service.test.ts", moduleId: "apps/server", language: "typescript", lineCount: 50, inDegree: 0, outDegree: 1, pageRank: 0.1, isEntryPoint: false, symbols: [], x: 0, y: 0 }
      ],
      edges: [
        { id: "e1", source: "apps/server/src/service.ts", target: "apps/server/src/core.ts", kind: "import" },
        { id: "e2", source: "apps/server/src/server.ts", target: "apps/server/src/service.ts", kind: "import" },
        { id: "e3", source: "apps/server/src/core.ts", target: "packages/shared/src/types.ts", kind: "import" },
        { id: "e4", source: "apps/server/src/service.test.ts", target: "apps/server/src/service.ts", kind: "import" },
        { id: "e5", source: "apps/server/src/a.ts", target: "apps/server/src/core.ts", kind: "import" },
        { id: "e6", source: "apps/server/src/b.ts", target: "apps/server/src/core.ts", kind: "import" }
      ]
    };

    const unordered = [
      makeDiff("apps/server/src/service.test.ts"),
      makeDiff("apps/server/src/server.ts"),
      makeDiff("apps/server/src/service.ts"),
      makeDiff("apps/server/src/core.ts"),
      makeDiff("packages/shared/src/types.ts")
    ];

    const sorted = sortDiffFilesTopologically(unordered, graph);
    expect(sorted.map((s) => s.file.filePath)).toEqual([
      "packages/shared/src/types.ts",
      "apps/server/src/core.ts",
      "apps/server/src/service.ts",
      "apps/server/src/server.ts",
      "apps/server/src/service.test.ts"
    ]);

    const diffResp: WorkspaceGitDiffResponse = {
      repoRoot: "/repo/demo",
      available: true,
      scope: "ref",
      ref: "main..HEAD",
      branch: "feat/demo",
      diff: {
        files: unordered,
        totalAdditions: 25,
        totalDeletions: 10
      }
    };

    const plan = buildGitWalkthroughPlan(graph, diffResp);
    expect(plan.steps).toHaveLength(5);
    expect(plan.steps[0].primaryFile).toBe("packages/shared/src/types.ts");
    expect(plan.steps[1].primaryFile).toBe("apps/server/src/core.ts");
    // Core has 3 direct downstream callers (service.ts, a.ts, b.ts) -> triggers hub risk pitfall
    expect(plan.steps[1].narrator.pitfalls?.some((p) => p.includes("高扇入枢纽文件"))).toBe(true);
    expect(plan.steps[1].focusRange?.symbolName).toBe("computeScore");
    expect(plan.steps[4].primaryFile).toBe("apps/server/src/service.test.ts");
  });
});
