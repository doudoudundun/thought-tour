import type { CodeGraph, NarratorNote, TourStep, TrajectoryAntiPatternKind } from "@thought-tour/shared";

export interface RetrievalEvalCase {
  id: string;
  query: string;
  literalNeedle: string;
  focusFiles: string[];
  expectedFiles: string[];
}

export const GRAPH_RETRIEVAL_CASES: readonly RetrievalEvalCase[] = [
  {
    id: "ret-1-ws-redaction",
    query: "Trace how WebSocket client broadcasts redact credentials and track roles",
    literalNeedle: "WsClientHub",
    focusFiles: ["apps/server/src/ws-hub.ts"],
    expectedFiles: [
      "apps/server/src/ws-hub.ts",
      "apps/server/src/secrets.ts",
      "apps/server/src/state.ts"
    ]
  },
  {
    id: "ret-2-narration-scheduler",
    query: "How cursor-prioritized step narration assembles AST context before calling LLM",
    literalNeedle: "NarrationScheduler",
    focusFiles: ["apps/server/src/narration-scheduler.ts"],
    expectedFiles: [
      "apps/server/src/narration-scheduler.ts",
      "packages/narrator/src/llm-narrator.ts",
      "packages/narrator/src/heuristic.ts",
      "apps/server/src/state.ts"
    ]
  },
  {
    id: "ret-3-code-graph-ppr",
    query: "Personalized PageRank context packing and blast radius computation over AST edges",
    literalNeedle: "packGraphContext",
    focusFiles: ["packages/code-graph/src/context-packer.ts"],
    expectedFiles: [
      "packages/code-graph/src/context-packer.ts",
      "packages/code-graph/src/analyzer.ts",
      "packages/code-graph/src/extractors.ts"
    ]
  },
  {
    id: "ret-4-actor-runtime",
    query: "Open CoT actor loop context compaction and duplicate tool call prevention",
    literalNeedle: "runOpenCotTask",
    focusFiles: ["packages/trace-ingest/src/open-cot-runner.ts"],
    expectedFiles: [
      "packages/trace-ingest/src/open-cot-runner.ts",
      "packages/trace-ingest/src/context-manager.ts",
      "packages/trace-ingest/src/loop-guard.ts",
      "packages/trace-ingest/src/repository-tools.ts"
    ]
  },
  {
    id: "ret-5-multi-agent-tail",
    query: "Incremental inode byte-offset tail parsing across Claude Code Codex and DSH session logs",
    literalNeedle: "AgentSessionWatcher",
    focusFiles: ["packages/trace-ingest/src/agent-sessions.ts"],
    expectedFiles: [
      "packages/trace-ingest/src/agent-sessions.ts",
      "packages/trace-ingest/src/dsh.ts",
      "packages/trace-ingest/src/session-accumulator.ts"
    ]
  },
  {
    id: "ret-6-web-shell-overlay",
    query: "Overlay drawer exclusion docking split panes and workbench layout state",
    literalNeedle: "OverlayHost",
    focusFiles: ["apps/web/src/shell/OverlayHost.tsx"],
    expectedFiles: [
      "apps/web/src/shell/OverlayHost.tsx",
      "apps/web/src/shell/useOverlayManager.ts",
      "apps/web/src/shell/useWorkbenchLayout.ts",
      "apps/web/src/App.tsx"
    ]
  },
  {
    id: "ret-7-vscode-bridge",
    query: "VS Code extension WebSocket reducer and editor highlight sync controller",
    literalNeedle: "EditorSyncController",
    focusFiles: ["apps/vscode-extension/src/editor-sync.ts"],
    expectedFiles: [
      "apps/vscode-extension/src/editor-sync.ts",
      "apps/vscode-extension/src/ws-client.ts",
      "apps/vscode-extension/src/extension.ts"
    ]
  },
  {
    id: "ret-8-narrator-verifier",
    query: "Citation grounding verification repair prompts and anti-pattern diagnostics",
    literalNeedle: "verifyNarratorNote",
    focusFiles: ["packages/narrator/src/verifier.ts"],
    expectedFiles: [
      "packages/narrator/src/verifier.ts",
      "packages/narrator/src/llm-narrator.ts",
      "packages/narrator/src/diagnostics.ts",
      "packages/narrator/src/chat.ts"
    ]
  }
];

export interface GroundingEvalCase {
  id: string;
  label: "clean" | "hallucinated";
  expectedKinds?: string[];
  step: TourStep;
  note: NarratorNote;
}

export function buildGroundingDataset(graph: CodeGraph): {
  steps: TourStep[];
  cases: GroundingEvalCase[];
} {
  const pickNode = (preferred: string) =>
    graph.nodes.find((n) => n.id === preferred) ?? graph.nodes[0];

  const targets = [
    pickNode("apps/server/src/ws-hub.ts"),
    pickNode("apps/server/src/state.ts"),
    pickNode("apps/server/src/narration-scheduler.ts"),
    pickNode("packages/code-graph/src/analyzer.ts"),
    pickNode("packages/code-graph/src/context-packer.ts"),
    pickNode("packages/narrator/src/llm-narrator.ts"),
    pickNode("packages/narrator/src/dossier.ts"),
    pickNode("packages/trace-ingest/src/open-cot-runner.ts"),
    pickNode("packages/trace-ingest/src/repository-tools.ts"),
    pickNode("apps/web/src/App.tsx")
  ];

  const steps: TourStep[] = targets.map((node, idx) => {
    const sym = node.symbols[0];
    const startLine = sym?.startLine ?? 1;
    const endLine = Math.min(node.lineCount || 20, sym?.endLine ?? 10);
    return {
      id: `eval-step:${idx}`,
      index: idx,
      timestamp: "2026-12-06T12:00:00Z",
      phase: "read",
      actionKind: "read",
      toolName: "read_symbol",
      toolArgs: sym ? { name: sym.name } : { path: node.id },
      toolSummary: `Read ${node.id}`,
      toolOutputPreview: `${startLine}: export ${sym?.kind ?? "const"} ${sym?.name ?? node.label}`,
      rawReasoning: `Inspecting ${node.id} for architectural flow.`,
      targetFiles: [node.id],
      primaryFile: node.id,
      focusRange: { startLine, endLine, symbolName: sym?.name },
      blastRadiusFiles: [],
      narrator: {
        source: "llm",
        status: "ready",
        title: `精读 ${node.label}`,
        why: `定位 ${node.id} 的核心职责`,
        whatFound: `确认 ${node.id}:${startLine} 定义了 \`${sym?.name ?? "export"}\``
      }
    };
  });

  const cleanCases: GroundingEvalCase[] = steps.map((step, idx) => ({
    id: `clean-${idx}`,
    label: "clean",
    step,
    note: step.narrator
  }));

  const fakeMutations: Array<{
    expectedKinds: string[];
    mutate: (step: TourStep) => NarratorNote;
  }> = [
    {
      expectedKinds: ["invalid_path"],
      mutate: (s) => ({
        ...s.narrator,
        whatFound: `调用 \`apps/server/src/ghost-router.ts:12\` 处理请求`
      })
    },
    {
      expectedKinds: ["line_out_of_bounds"],
      mutate: (s) => ({
        ...s.narrator,
        focusHint: `定位到 \`${s.primaryFile}:99999\` 处查看异常处理`
      })
    },
    {
      expectedKinds: ["invalid_symbol"],
      mutate: (s) => ({
        ...s.narrator,
        whatFound: `通过 \`fabricatedQuantumDispatcher\` 完成状态同步`
      })
    },
    {
      expectedKinds: ["invalid_step_ref"],
      mutate: (s) => ({
        ...s.narrator,
        why: `承接步骤 #999 中发现的入口符号`,
        nextStepUsage: `将控制权交给 #888`
      })
    },
    {
      expectedKinds: ["invalid_path", "invalid_symbol"],
      mutate: (s) => ({
        ...s.narrator,
        whatFound: `从 \`packages/phantom/engine.ts:10\` 引入 \`miragePipelineRunner\``
      })
    },
    {
      expectedKinds: ["line_out_of_bounds"],
      mutate: (s) => ({
        ...s.narrator,
        focusHint: `重点查看 L88888 行附近的边界校对`
      })
    },
    {
      expectedKinds: ["invalid_symbol"],
      mutate: (s) => ({
        ...s.narrator,
        nextStepUsage: `后续由 \`nonexistentOrchestratorHook\` 消费返回值`
      })
    },
    {
      expectedKinds: ["invalid_path"],
      mutate: (s) => ({
        ...s.narrator,
        architectureNote: `与 \`apps/web/src/fakeSidebarWidget.tsx\` 形成双向绑定`
      })
    },
    {
      expectedKinds: ["line_out_of_bounds", "invalid_step_ref"],
      mutate: (s) => ({
        ...s.narrator,
        why: `对照 #404 结论，核查 \`${s.primaryFile}:77777\``
      })
    },
    {
      expectedKinds: ["invalid_symbol", "invalid_path"],
      mutate: (s) => ({
        ...s.narrator,
        pitfalls: [`当 \`syntheticBrokenGuard\` 在 \`packages/shared/src/missing.ts:5\` 失败时会静默退出`]
      })
    }
  ];

  const hallucinatedCases: GroundingEvalCase[] = fakeMutations.map((item, idx) => ({
    id: `hallucinated-${idx}`,
    label: "hallucinated",
    expectedKinds: item.expectedKinds,
    step: steps[idx],
    note: item.mutate(steps[idx])
  }));

  return {
    steps,
    cases: [...cleanCases, ...hallucinatedCases]
  };
}

export interface DiagnosticsEvalCase {
  id: string;
  steps: TourStep[];
  expectedKinds: TrajectoryAntiPatternKind[];
}

function diagStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    id: `diag-${index}`,
    index,
    timestamp: "2026-12-06T12:00:00Z",
    phase: "read",
    actionKind: "read",
    toolName: "read_symbol",
    toolArgs: { name: `sym${index}` },
    toolSummary: `Read sym${index}`,
    toolOutputPreview: "1: export const ok = true;",
    rawReasoning: "Trace",
    targetFiles: ["apps/server/src/state.ts"],
    primaryFile: "apps/server/src/state.ts",
    blastRadiusFiles: [],
    narrator: { source: "heuristic", status: "ready", title: "Step", why: "", whatFound: "" },
    ...patch
  };
}

export const DIAGNOSTICS_CORPUS: readonly DiagnosticsEvalCase[] = [
  {
    id: "diag-clean-1",
    steps: [
      diagStep(0, { actionKind: "glob", toolName: "get_repo_overview", primaryFile: undefined, targetFiles: [] }),
      diagStep(1, { actionKind: "read", toolName: "read_symbol", toolArgs: { name: "WorkbenchState" } }),
      diagStep(2, { phase: "edit", actionKind: "edit", toolName: "edit_file", blastRadiusFiles: ["a.ts", "b.ts", "c.ts"] }),
      diagStep(3, { actionKind: "grep", toolName: "find_references", toolArgs: { name: "WorkbenchState" } }),
      diagStep(4, { phase: "command", actionKind: "bash", toolName: "bash", toolArgs: { command: "pnpm test" } })
    ],
    expectedKinds: []
  },
  {
    id: "diag-clean-2",
    steps: [
      diagStep(0, { actionKind: "grep", toolName: "pack_context", toolArgs: { query: "secrets" } }),
      diagStep(1, { actionKind: "read", toolName: "read_symbol", toolArgs: { name: "SecretVault" } }),
      diagStep(2, { actionKind: "summary", toolName: "propose_edit", primaryFile: "apps/server/src/secrets.ts" })
    ],
    expectedKinds: []
  },
  {
    id: "diag-doom-loop",
    steps: [
      diagStep(0, { toolName: "find_symbol", actionKind: "grep", toolArgs: { name: "SecretVault" } }),
      diagStep(1, { toolName: "read_symbol", actionKind: "read", toolArgs: { name: "SecretVault" } }),
      diagStep(2, { toolName: "find_symbol", actionKind: "grep", toolArgs: { name: "SecretVault" } }),
      diagStep(3, { toolName: "find_symbol", actionKind: "grep", toolArgs: { name: "SecretVault" } })
    ],
    expectedKinds: ["doom_loop"]
  },
  {
    id: "diag-blind-paging",
    steps: [
      diagStep(0, { toolName: "read_file", actionKind: "read", toolArgs: { path: "apps/server/src/state.ts", startLine: 1 } }),
      diagStep(1, { toolName: "read_file", actionKind: "read", toolArgs: { path: "apps/server/src/state.ts", startLine: 51 } }),
      diagStep(2, { toolName: "read_file", actionKind: "read", toolArgs: { path: "apps/server/src/state.ts", startLine: 101 } })
    ],
    expectedKinds: ["blind_paging"]
  },
  {
    id: "diag-unverified-hub",
    steps: [
      diagStep(0, { toolName: "read_symbol", actionKind: "read", toolArgs: { name: "SecretVault" }, primaryFile: "apps/server/src/secrets.ts" }),
      diagStep(1, {
        phase: "edit",
        actionKind: "edit",
        toolName: "edit_file",
        primaryFile: "apps/server/src/secrets.ts",
        blastRadiusFiles: ["apps/server/src/state.ts", "apps/server/src/ws-hub.ts", "apps/server/src/chat-stream.ts"]
      })
    ],
    expectedKinds: ["unverified_hub_edit"]
  },
  {
    id: "diag-error-streak",
    steps: [
      diagStep(0, { toolName: "read_file", toolSummary: "Tool request rejected", toolOutputPreview: "The requested path is outside allowed repository files.", toolArgs: { path: "../secret" } }),
      diagStep(1, { toolName: "read_file", toolSummary: "Tool request rejected", toolOutputPreview: "The requested path is outside allowed repository files.", toolArgs: { path: "../other" } })
    ],
    expectedKinds: ["tool_error_streak"]
  },
  {
    id: "diag-combo-loop-and-hub",
    steps: [
      diagStep(0, { toolName: "read_symbol", toolArgs: { name: "buildNarratorInput" } }),
      diagStep(1, { toolName: "read_symbol", toolArgs: { name: "buildNarratorInput" } }),
      diagStep(2, {
        phase: "edit",
        actionKind: "edit",
        toolName: "edit_file",
        primaryFile: "apps/server/src/state.ts",
        blastRadiusFiles: ["a.ts", "b.ts", "c.ts", "d.ts"]
      })
    ],
    expectedKinds: ["doom_loop", "unverified_hub_edit"]
  },
  {
    id: "diag-paging-4-plus",
    steps: [
      diagStep(0, { toolName: "read_file", primaryFile: "packages/narrator/src/dossier.ts", toolArgs: { startLine: 1 } }),
      diagStep(1, { toolName: "read_file", primaryFile: "packages/narrator/src/dossier.ts", toolArgs: { startLine: 80 } }),
      diagStep(2, { toolName: "read_file", primaryFile: "packages/narrator/src/dossier.ts", toolArgs: { startLine: 160 } }),
      diagStep(3, { toolName: "read_file", primaryFile: "packages/narrator/src/dossier.ts", toolArgs: { startLine: 240 } })
    ],
    expectedKinds: ["blind_paging"]
  }
];
