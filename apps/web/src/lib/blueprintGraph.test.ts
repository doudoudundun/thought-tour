import { describe, expect, it } from "vitest";
import type { CodeGraph, TourSession } from "@thought-tour/shared";
import { buildBlueprintGraph } from "./blueprintGraph.js";

describe("blueprintGraph", () => {
  const graph: CodeGraph = {
    repoRoot: "/repo",
    repoName: "demo",
    scannedAt: "2026-12-06T00:00:00Z",
    totalFiles: 3,
    truncated: false,
    modules: [],
    entryPoints: ["apps/web/src/App.tsx"],
    nodes: [
      { id: "apps/web/src/App.tsx", label: "App.tsx", moduleId: "apps/web", language: "typescript", lineCount: 80, inDegree: 0, outDegree: 2, pageRank: 1, isEntryPoint: true, symbols: [], x: 0, y: 0 },
      { id: "apps/server/src/server.ts", label: "server.ts", moduleId: "apps/server", language: "typescript", lineCount: 120, inDegree: 1, outDegree: 1, pageRank: 0.9, isEntryPoint: true, symbols: [], x: 0, y: 0 },
      { id: "packages/shared/src/types.ts", label: "types.ts", moduleId: "packages/shared", language: "typescript", lineCount: 90, inDegree: 2, outDegree: 0, pageRank: 0.8, isEntryPoint: false, symbols: [], x: 0, y: 0 }
    ],
    edges: [],
    blueprint: {
      overview: "Demo architecture",
      layers: [
        { id: "ui", label: "界面层", moduleIds: ["apps/web"] },
        { id: "orchestration", label: "编排层", moduleIds: ["apps/server"] },
        { id: "shared", label: "共享契约", moduleIds: ["packages/shared"] }
      ],
      modules: [
        { id: "apps/web", name: "apps/web", layer: "ui", role: "Web frontend", fileCount: 1, entryFiles: ["apps/web/src/App.tsx"], hubFiles: ["apps/web/src/App.tsx"], keyExports: ["App"], dependsOn: ["packages/shared"], dependedBy: [] },
        { id: "apps/server", name: "apps/server", layer: "orchestration", role: "HTTP server", fileCount: 1, entryFiles: ["apps/server/src/server.ts"], hubFiles: ["apps/server/src/server.ts"], keyExports: ["startServer"], dependsOn: ["packages/shared"], dependedBy: [] },
        { id: "packages/shared", name: "packages/shared", layer: "shared", role: "Shared types", fileCount: 1, entryFiles: ["packages/shared/src/types.ts"], hubFiles: ["packages/shared/src/types.ts"], keyExports: ["CodeGraph"], dependsOn: [], dependedBy: ["apps/server", "apps/web"] }
      ],
      coreHubs: [],
      moduleFlows: [
        { fromModule: "apps/web", toModule: "packages/shared", edgeCount: 4, sampleSymbols: ["CodeGraph"] },
        { fromModule: "apps/server", toModule: "packages/shared", edgeCount: 2, sampleSymbols: ["TourSession"] }
      ]
    }
  };

  it("lays out ordered architecture layers without collisions and overlays session coverage", () => {
    const session: TourSession = {
      id: "s1",
      title: "Trace",
      task: "Trace web and server",
      sourceKind: "open-cot-api",
      repoRoot: "/repo",
      status: "completed",
      activeStepIndex: 1,
      liveFollow: false,
      createdAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
      steps: [
        {
          id: "step:0", index: 0, timestamp: "2026-12-06T00:00:00Z", phase: "read", actionKind: "read",
          toolSummary: "Read types.ts", rawReasoning: "", targetFiles: ["packages/shared/src/types.ts"],
          primaryFile: "packages/shared/src/types.ts", blastRadiusFiles: [],
          narrator: { source: "heuristic", status: "ready", title: "Read types", why: "Check", whatFound: "Done" }
        },
        {
          id: "step:1", index: 1, timestamp: "2026-12-06T00:00:00Z", phase: "read", actionKind: "read",
          toolSummary: "Read server.ts", rawReasoning: "", targetFiles: ["apps/server/src/server.ts"],
          primaryFile: "apps/server/src/server.ts", blastRadiusFiles: [],
          narrator: { source: "heuristic", status: "ready", title: "Read server", why: "Check", whatFound: "Done" }
        }
      ],
      dossier: {
        source: "heuristic", status: "ready", skillId: "intent-dissector", generatedAt: "2026-12-06T00:00:00Z",
        stepCount: 2, goal: "Trace", summary: "Summary", phases: [], pivots: [], keyFiles: [],
        coverageGaps: [{ area: "apps/web", reason: "Not yet inspected", suggestedFiles: ["apps/web/src/App.tsx"] }]
      }
    };

    const result = buildBlueprintGraph(graph, session);
    expect(result.layers.map((l) => l.id)).toEqual(["ui", "orchestration", "shared"]);
    for (let i = 1; i < result.layers.length; i++) {
      expect(result.layers[i].y).toBeGreaterThan(result.layers[i - 1].y + result.layers[i - 1].height);
    }

    const byId = new Map(result.modules.map((m) => [m.id, m]));
    expect(byId.get("apps/server")).toMatchObject({ coverageStatus: "active", stepIndices: [1], visitedFileCount: 1 });
    expect(byId.get("packages/shared")).toMatchObject({ coverageStatus: "visited", stepIndices: [0], visitedFileCount: 1 });
    expect(byId.get("apps/web")).toMatchObject({ coverageStatus: "gap", gapReason: "Not yet inspected", visitedFileCount: 0 });

    expect(result.flows).toEqual([
      expect.objectContaining({ id: "apps/web->packages/shared", active: false, visited: false, sampleSymbols: ["CodeGraph"] }),
      expect.objectContaining({ id: "apps/server->packages/shared", active: true, visited: true, sampleSymbols: ["TourSession"] })
    ]);
  });
});
