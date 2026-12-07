import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeTrajectoryDiagnostics } from "@thought-tour/narrator";
import type { AgentSourceId, CodeGraph, TrajectoryAntiPatternKind } from "@thought-tour/shared";
import { parseAgentSessionFile } from "@thought-tour/trace-ingest";

export interface GoldenTraceCase {
  id: string;
  agent: AgentSourceId;
  filename: string;
  buildContent: (repoRoot: string) => string;
  expectedStepCount: number;
  expectedFiles: string[];
  expectedAntiPatterns: TrajectoryAntiPatternKind[];
}

export interface GoldenTraceBenchmarkResult {
  agentsCovered: number;
  totalCases: number;
  stepParseFidelity: number;
  fileAttributionRecall: number;
  antiPatternPrecision: number;
  antiPatternRecall: number;
  antiPatternF1: number;
}

function round(val: number, digits = 3): number {
  return Number(val.toFixed(digits));
}

export const GOLDEN_TRACE_CASES: readonly GoldenTraceCase[] = [
  {
    id: "golden-dsh-clean",
    agent: "dsh",
    filename: "dsh-sess/session.v4.jsonl",
    expectedStepCount: 4,
    expectedFiles: ["apps/server/src/ws-hub.ts", "apps/server/src/secrets.ts"],
    expectedAntiPatterns: [],
    buildContent: (repoRoot) =>
      [
        { type: "session/header", sessionId: "golden-dsh-1", title: "Audit WebSocket redaction", cwd: repoRoot },
        { type: "user/message", content: "Inspect how WsClientHub redacts secrets via SecretVault and add check" },
        {
          type: "assistant/message",
          content: [
            { type: "reasoning", reasoning: "Inspect ws-hub and secrets directly, then run tests." },
            { type: "toolCall", id: "d1", toolName: "read_file", args: { path: "apps/server/src/ws-hub.ts", startLine: 1, limit: 40 } }
          ]
        },
        { type: "tool/result", id: "d1", output: "1: import { SecretVault } from './secrets.js';\n2: export class WsClientHub {}" },
        { type: "tool/call", id: "d2", toolName: "read_file", args: { path: "apps/server/src/secrets.ts", startLine: 1, limit: 40 } },
        { type: "tool/result", id: "d2", output: "1: export class SecretVault {}" },
        { type: "tool/call", id: "d3", toolName: "edit", args: { file_path: "apps/server/src/ws-hub.ts" } },
        { type: "tool/result", id: "d3", output: "Updated apps/server/src/ws-hub.ts" },
        { type: "tool/call", id: "d4", toolName: "bash", args: { command: "pnpm --filter @thought-tour/server test" } },
        { type: "tool/result", id: "d4", output: "37 passed (37)" }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
  },
  {
    id: "golden-claude-blind-paging",
    agent: "claude-code",
    filename: "claude-golden.jsonl",
    expectedStepCount: 3,
    expectedFiles: ["apps/server/src/state.ts"],
    expectedAntiPatterns: ["blind_paging"],
    buildContent: (repoRoot) =>
      [
        { type: "user", sessionId: "golden-claude-1", cwd: repoRoot, message: { role: "user", content: "Trace narration queue in state.ts" } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            content: [
              { type: "thinking", thinking: "Page through state.ts sequentially" },
              { type: "tool_use", id: "c1", name: "Read", input: { file_path: join(repoRoot, "apps/server/src/state.ts"), offset: 1, limit: 50 } }
            ]
          }
        },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "1→import { randomUUID } from 'node:crypto';" }] } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            content: [{ type: "tool_use", id: "c2", name: "Read", input: { file_path: join(repoRoot, "apps/server/src/state.ts"), offset: 51, limit: 50 } }]
          }
        },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: "51→import { ChatStreamBuffer } from './chat-stream.js';" }] } },
        {
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            content: [{ type: "tool_use", id: "c3", name: "Read", input: { file_path: join(repoRoot, "apps/server/src/state.ts"), offset: 101, limit: 50 } }]
          }
        },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c3", content: "101→export class WorkbenchState {" }] } }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
  },
  {
    id: "golden-codex-doom-loop",
    agent: "codex",
    filename: "rollout-golden-codex.jsonl",
    expectedStepCount: 3,
    expectedFiles: ["apps/server/src/secrets.ts"],
    expectedAntiPatterns: ["doom_loop"],
    buildContent: (repoRoot) =>
      [
        { type: "session_meta", payload: { id: "golden-codex-1", cwd: repoRoot, model: "gpt-4.1" } },
        { type: "event_msg", payload: { type: "user_message", message: "Inspect SecretVault redaction" } },
        { type: "response_item", payload: { type: "function_call", call_id: "x1", name: "search_code", arguments: JSON.stringify({ query: "SecretVault", path: "apps/server/src/secrets.ts" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "x1", output: "apps/server/src/secrets.ts:1: export class SecretVault {}" } },
        { type: "response_item", payload: { type: "function_call", call_id: "x2", name: "search_code", arguments: JSON.stringify({ query: "SecretVault", path: "apps/server/src/secrets.ts" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "x2", output: "apps/server/src/secrets.ts:1: export class SecretVault {}" } },
        { type: "response_item", payload: { type: "function_call", call_id: "x3", name: "search_code", arguments: JSON.stringify({ query: "SecretVault", path: "apps/server/src/secrets.ts" }) } },
        { type: "response_item", payload: { type: "function_call_output", call_id: "x3", output: "apps/server/src/secrets.ts:1: export class SecretVault {}" } }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n"
  },
  {
    id: "golden-gemini-hub-edit",
    agent: "gemini-cli",
    filename: "session-golden-gemini.json",
    expectedStepCount: 2,
    expectedFiles: ["packages/shared/src/types.ts"],
    expectedAntiPatterns: ["unverified_hub_edit"],
    buildContent: (repoRoot) =>
      JSON.stringify({
        sessionId: "golden-gemini-1",
        cwd: repoRoot,
        title: "Edit core shared contracts",
        messages: [
          { role: "user", content: "Inspect and update shared TourSession contract" },
          {
            role: "model",
            model: "gemini-2.5-pro",
            thoughts: ["Inspect packages/shared/src/types.ts then apply edit"],
            toolCalls: [
              {
                id: "g1",
                name: "read_file",
                args: { path: "packages/shared/src/types.ts", startLine: 1, limit: 30 },
                result: "1: export type LanguageKind = 'typescript';"
              },
              {
                id: "g2",
                name: "edit",
                args: { file_path: "packages/shared/src/types.ts" },
                result: "*** Update File: packages/shared/src/types.ts\n@@ -1,1 +1,2 @@\n+export type CustomFlag = boolean;"
              }
            ]
          }
        ]
      })
  }
];

/**
 * Evaluates real end-to-end log parsing across all 4 supported Coding Agents (DSH, Claude Code,
 * Codex, Gemini CLI) alongside file attribution and trajectory anti-pattern F1.
 */
export async function runGoldenTraceBenchmark(graph: CodeGraph): Promise<GoldenTraceBenchmarkResult> {
  const tempDir = await mkdtemp(join(tmpdir(), "tt-eval-golden-"));
  let stepFidelitySum = 0;
  let fileHits = 0;
  let fileTotal = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const agentsSeen = new Set<AgentSourceId>();

  try {
    for (const tc of GOLDEN_TRACE_CASES) {
      const targetPath = join(tempDir, tc.filename);
      await mkdir(join(targetPath, ".."), { recursive: true });
      await writeFile(targetPath, tc.buildContent(graph.repoRoot), "utf8");

      const parsed = await parseAgentSessionFile(targetPath, graph, tc.agent);
      agentsSeen.add(tc.agent);

      const stepDiff = Math.abs(parsed.steps.length - tc.expectedStepCount);
      stepFidelitySum += Math.max(0, 1 - stepDiff / Math.max(1, tc.expectedStepCount));

      const observedFiles = new Set<string>();
      for (const st of parsed.steps) {
        if (st.primaryFile) observedFiles.add(st.primaryFile);
        for (const f of st.targetFiles) observedFiles.add(f);
      }
      for (const expected of tc.expectedFiles) {
        fileTotal += 1;
        if (observedFiles.has(expected)) fileHits += 1;
      }

      const health = analyzeTrajectoryDiagnostics(parsed.steps, graph);
      const detectedKinds = new Set(health.antiPatterns.map((a) => a.kind));
      const expectedKinds = new Set(tc.expectedAntiPatterns);
      for (const k of detectedKinds) {
        if (expectedKinds.has(k)) tp += 1;
        else fp += 1;
      }
      for (const k of expectedKinds) {
        if (!detectedKinds.has(k)) fn += 1;
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    agentsCovered: agentsSeen.size,
    totalCases: GOLDEN_TRACE_CASES.length,
    stepParseFidelity: round(stepFidelitySum / Math.max(1, GOLDEN_TRACE_CASES.length)),
    fileAttributionRecall: round(fileTotal > 0 ? fileHits / fileTotal : 1),
    antiPatternPrecision: round(precision),
    antiPatternRecall: round(recall),
    antiPatternF1: round(f1)
  };
}
