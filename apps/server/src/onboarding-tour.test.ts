import { describe, expect, it } from "vitest";
import { auditNarratorNote, type CodeGraph } from "@thought-tour/shared";
import { buildRepoOnboardingPlan } from "./onboarding-tour.js";

function sampleGraph(): CodeGraph {
  return {
    repoRoot: "/repo/demo",
    repoName: "demo-service",
    scannedAt: "2026-04-01T00:00:00Z",
    totalFiles: 6,
    truncated: false,
    entryPoints: ["src/index.ts"],
    modules: [
      { id: "src/shared", name: "shared", color: "#34d399", fileCount: 1, x: 0, y: 0, width: 120, height: 80 },
      { id: "src/core", name: "core", color: "#60a5fa", fileCount: 2, x: 160, y: 0, width: 120, height: 80 },
      { id: "src/ui", name: "ui", color: "#a78bfa", fileCount: 1, x: 320, y: 0, width: 120, height: 80 },
      { id: "tests", name: "tests", color: "#94a3b8", fileCount: 1, x: 480, y: 0, width: 120, height: 80 }
    ],
    nodes: [
      {
        id: "src/index.ts",
        label: "index.ts",
        moduleId: "src/core",
        language: "typescript",
        lineCount: 65,
        inDegree: 0,
        outDegree: 2,
        pageRank: 0.12,
        isEntryPoint: true,
        symbols: [
          { name: "startApp", kind: "function", startLine: 8, endLine: 45, exported: true }
        ],
        x: 0,
        y: 0
      },
      {
        id: "src/shared/types.ts",
        label: "types.ts",
        moduleId: "src/shared",
        language: "typescript",
        lineCount: 110,
        inDegree: 5,
        outDegree: 0,
        pageRank: 0.32,
        isEntryPoint: false,
        symbols: [
          { name: "AppConfig", kind: "interface", startLine: 1, endLine: 25, exported: true },
          { name: "TaskPayload", kind: "type", startLine: 27, endLine: 40, exported: true }
        ],
        x: 0,
        y: 0
      },
      {
        id: "src/core/engine.ts",
        label: "engine.ts",
        moduleId: "src/core",
        language: "typescript",
        lineCount: 220,
        inDegree: 2,
        outDegree: 1,
        pageRank: 0.28,
        isEntryPoint: false,
        symbols: [
          { name: "WorkflowEngine", kind: "class", startLine: 10, endLine: 160, exported: true },
          { name: "executeWorkflow", kind: "function", startLine: 165, endLine: 210, exported: true }
        ],
        x: 0,
        y: 0
      },
      {
        id: "src/ui/Dashboard.tsx",
        label: "Dashboard.tsx",
        moduleId: "src/ui",
        language: "typescript",
        lineCount: 140,
        inDegree: 1,
        outDegree: 1,
        pageRank: 0.14,
        isEntryPoint: false,
        symbols: [
          { name: "Dashboard", kind: "function", startLine: 12, endLine: 130, exported: true }
        ],
        x: 0,
        y: 0
      },
      {
        id: "tests/engine.test.ts",
        label: "engine.test.ts",
        moduleId: "tests",
        language: "typescript",
        lineCount: 80,
        inDegree: 0,
        outDegree: 1,
        pageRank: 0.04,
        isEntryPoint: false,
        symbols: [],
        x: 0,
        y: 0
      }
    ],
    edges: [
      { id: "e1", source: "src/index.ts", target: "src/core/engine.ts", kind: "import" },
      { id: "e2", source: "src/index.ts", target: "src/ui/Dashboard.tsx", kind: "import" },
      { id: "e3", source: "src/core/engine.ts", target: "src/shared/types.ts", kind: "import" },
      { id: "e4", source: "src/ui/Dashboard.tsx", target: "src/shared/types.ts", kind: "import" }
    ],
    blueprint: {
      overview: "demo-service architecture",
      layers: [
        { id: "shared", label: "Shared", moduleIds: ["src/shared"] },
        { id: "domain", label: "Domain", moduleIds: ["src/core"] },
        { id: "ui", label: "UI", moduleIds: ["src/ui"] }
      ],
      modules: [
        {
          id: "src/shared",
          name: "shared",
          layer: "shared",
          role: "Shared contracts",
          fileCount: 1,
          entryFiles: [],
          hubFiles: ["src/shared/types.ts"],
          keyExports: ["AppConfig", "TaskPayload"],
          dependsOn: [],
          dependedBy: ["src/core", "src/ui"]
        },
        {
          id: "src/core",
          name: "core",
          layer: "domain",
          role: "Core engine",
          fileCount: 2,
          entryFiles: ["src/index.ts"],
          hubFiles: ["src/core/engine.ts"],
          keyExports: ["WorkflowEngine", "executeWorkflow"],
          dependsOn: ["src/shared"],
          dependedBy: []
        },
        {
          id: "src/ui",
          name: "ui",
          layer: "ui",
          role: "UI dashboard",
          fileCount: 1,
          entryFiles: ["src/ui/Dashboard.tsx"],
          hubFiles: [],
          keyExports: ["Dashboard"],
          dependsOn: ["src/shared"],
          dependedBy: []
        }
      ],
      coreHubs: [
        {
          file: "src/shared/types.ts",
          moduleId: "src/shared",
          inDegree: 5,
          outDegree: 0,
          topSymbols: ["AppConfig", "TaskPayload"]
        }
      ],
      moduleFlows: []
    }
  };
}

describe("buildRepoOnboardingPlan", () => {
  it("generates an ordered multi-stage onboarding tour excluding test noise and passing narrative hygiene audit", () => {
    const graph = sampleGraph();
    const plan = buildRepoOnboardingPlan(graph, { maxSteps: 10 });

    expect(plan.title).toContain("demo-service");
    expect(plan.steps).toHaveLength(4);
    expect(plan.steps.map((s) => s.primaryFile)).toEqual([
      "src/index.ts",
      "src/shared/types.ts",
      "src/core/engine.ts",
      "src/ui/Dashboard.tsx"
    ]);
    // Noise test files are excluded
    expect(plan.steps.some((s) => s.primaryFile?.includes("tests/"))).toBe(false);
    // High fan-in hub gets pitfall warning
    const typesStep = plan.steps[1];
    expect(typesStep.narrator.pitfalls?.[0]).toContain("高扇入枢纽文件");
    expect(typesStep.blastRadiusFiles).toContain("src/core/engine.ts");

    // Every step must pass the canonical narrative hygiene audit with 0 high-severity issues!
    for (const step of plan.steps) {
      const issues = auditNarratorNote(step.narrator, step);
      expect(issues.filter((i) => i.severity === "high")).toEqual([]);
    }
  });
});
