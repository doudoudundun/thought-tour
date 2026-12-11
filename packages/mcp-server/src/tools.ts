import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { computeBlastRadius, recallRepoMemories, scanCodeGraph } from "@thought-tour/code-graph";
import { analyzeTrajectoryDiagnostics, generateHeuristicSessionDossier } from "@thought-tour/narrator";
import {
  computeCallHierarchy,
  findDiffChangedSymbols,
  GIT_WALKTHROUGH_LAYERS,
  hasSecretPathSegment,
  parseUnifiedDiff,
  sortDiffFilesTopologically,
  validateGitDiffRef,
  type AgentSourceId,
  type CodeGraph,
  type CodeNode,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import {
  defaultAgentHomes,
  discoverAgentSessions,
  observeTool,
  parseAgentSessionFile,
  resolveAllowedAgentSessionPath,
  type AgentHomes
} from "@thought-tour/trace-ingest";

const runGit = promisify(execFile);
const VALID_GIT_SCOPES = new Set<WorkspaceGitDiffScope>(["worktree", "staged", "unstaged", "head", "ref"]);

function safeRelativeRepoPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\\:]/.test(value)) {
    return null;
  }
  const normalized = value.trim();
  if (normalized.split("/").some((part) => !part || part === "." || part === "..") || hasSecretPathSegment(normalized)) {
    return null;
  }
  return normalized;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface McpProviderOptions {
  repoRoot: string;
  agentHomes?: AgentHomes;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "get_repo_overview",
    description:
      "Get ThoughtTour architecture layers, module responsibilities, core hubs, and cross-module flows; pass module to inspect files & exported signatures in that module.",
    inputSchema: {
      type: "object",
      properties: {
        module: { type: "string", description: "Optional module ID, e.g. packages/code-graph" }
      }
    }
  },
  {
    name: "pack_context",
    description:
      "Rank and pack the most relevant files and symbol signatures using Personalized PageRank over imports and AST call/type edges within a token budget.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Task or architectural topic query" },
        focusFiles: { type: "array", items: { type: "string" }, description: "Optional seed repository-relative file paths" },
        budgetTokens: { type: "integer", description: "Token budget (default 2200)" },
        maxFiles: { type: "integer", description: "Max files to include (default 10)" }
      },
      required: ["query"]
    }
  },
  {
    name: "find_symbol",
    description: "Find symbol definitions in the repository AST CodeGraph by name.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        path: { type: "string" },
        limit: { type: "integer" }
      },
      required: ["name"]
    }
  },
  {
    name: "read_symbol",
    description: "Read a function, class, method, or interface directly by symbol name alongside incoming caller and outgoing callee hints.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        path: { type: "string" }
      },
      required: ["name"]
    }
  },
  {
    name: "find_references",
    description: "Find definitions and cross-file call/type/reference sites for a symbol.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        path: { type: "string" },
        limit: { type: "integer" }
      },
      required: ["name"]
    }
  },
  {
    name: "inspect_dependencies",
    description: "Show upstream imports, direct importers, and transitive downstream blast radius of a file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repository-relative file path" }
      },
      required: ["path"]
    }
  },
  {
    name: "get_trajectory_diagnostics",
    description:
      "Analyze a local Coding Agent session log (Claude Code / Codex / Gemini CLI / DSH) for intent stages, coverage gaps, trajectory health score, and anti-patterns (Doom Loops, blind paging, unverified hub edits).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["dsh", "claude-code", "codex", "gemini-cli"] },
        logPath: { type: "string", description: "Optional explicit session log path under allowed agent homes" },
        limit: { type: "integer", description: "Discovery limit when picking the latest session (default 10)" }
      }
    }
  },
  {
    name: "recall_repo_memory",
    description:
      "Recall hash-validated cross-session repository episodic memories (invariants, pitfalls, core hub roles, refuted hypotheses) while pruning entries whose anchored files or AST symbols changed.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional architectural topic or symbol query" },
        focusFiles: { type: "array", items: { type: "string" }, description: "Optional repo-relative focus file paths" },
        limit: { type: "integer", description: "Max active memories to return (default 8)" }
      }
    }
  },
  {
    name: "get_call_hierarchy",
    description:
      "Trace cycle-safe multi-hop incoming callers and outgoing callees of a symbol across 10 languages (including Rust, TypeScript, Python, Go, Java, Kotlin, C/C++, C#) using AST symbol edges.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Repository-relative file path defining the symbol" },
        symbol: { type: "string", description: "Exact symbol name (function, method, class, struct, trait)" },
        depth: { type: "integer", description: "Max traversal depth 1-5 (default 3)" }
      },
      required: ["file", "symbol"]
    }
  },
  {
    name: "plan_git_walkthrough",
    description:
      "Produce an upstream-first topological code-review plan for Git changes (contracts/config -> core implementation -> entrypoints/UI -> tests/docs) with changed symbols and downstream blast-radius hub risk.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["worktree", "staged", "unstaged", "head", "ref"],
          description: "Git diff scope (default worktree)"
        },
        ref: { type: "string", description: "Git revision or range when scope is 'ref' (e.g. main..HEAD)" },
        maxFiles: { type: "integer", description: "Max changed files to include (default 30, max 60)" }
      }
    }
  }
];

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "thought-tour://blueprint",
    name: "Repository Architecture Blueprint",
    description: "Layer breakdown, module summaries, core hubs, and dependency flows inferred from the scanned CodeGraph.",
    mimeType: "application/json"
  },
  {
    uri: "thought-tour://sessions/recent",
    name: "Recent Coding Agent Sessions",
    description: "Discovered local sessions from DSH, Claude Code, Codex, and Gemini CLI.",
    mimeType: "application/json"
  },
  {
    uri: "thought-tour://memory",
    name: "Validated Cross-Session Repository Memory",
    description: "Hash-validated invariants, pitfalls, hub roles, and stale invalidation report from .thought-tour/repo-memory.json.",
    mimeType: "application/json"
  }
];

function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function createMcpToolProvider(options: McpProviderOptions) {
  const agentHomes = options.agentHomes ?? defaultAgentHomes();
  let cachedGraph: Promise<CodeGraph> | undefined;

  async function getGraph(): Promise<CodeGraph> {
    if (!cachedGraph) {
      cachedGraph = realpath(options.repoRoot).then((root) => scanCodeGraph(root));
    }
    return cachedGraph;
  }

  async function callTool(name: string, rawArgs: unknown): Promise<McpToolResult> {
    const args = obj(rawArgs);
    const graph = await getGraph();

    if (name === "get_trajectory_diagnostics") {
      const allowedAgents = new Set<AgentSourceId>(["dsh", "claude-code", "codex", "gemini-cli"]);
      const agent =
        typeof args.agent === "string" && allowedAgents.has(args.agent as AgentSourceId)
          ? (args.agent as AgentSourceId)
          : undefined;
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(50, Math.trunc(args.limit)) : 10;

      let targetLogPath: string | undefined;
      let targetAgent: AgentSourceId | undefined = agent;

      if (typeof args.logPath === "string" && args.logPath.trim()) {
        const resolved = await resolveAllowedAgentSessionPath(args.logPath.trim(), agentHomes);
        if (!resolved) {
          return {
            isError: true,
            content: [{ type: "text", text: "Requested logPath is outside allowed agent session directories." }]
          };
        }
        targetLogPath = resolved.canonical;
        targetAgent = resolved.agent;
      } else {
        const discovered = await discoverAgentSessions(agentHomes, {
          agents: agent ? [agent] : undefined,
          includeEmpty: true,
          limit
        });
        const repoMatched = discovered.find((s) => s.cwd && s.cwd === graph.repoRoot) ?? discovered[0];
        if (!repoMatched) {
          return {
            content: [{ type: "text", text: JSON.stringify({ found: false, sessionsChecked: 0, message: "No local agent session logs found." }, null, 2) }]
          };
        }
        targetLogPath = repoMatched.logPath;
        targetAgent = repoMatched.agent;
      }

      const parsed = await parseAgentSessionFile(targetLogPath, graph, targetAgent);
      const task = parsed.userPrompts[0] || parsed.meta.title || "Inspect trajectory";
      const dossier = generateHeuristicSessionDossier({
        session: { task, steps: parsed.steps },
        graph,
        language: "zh"
      });
      const diagnostics = dossier.diagnostics ?? analyzeTrajectoryDiagnostics(parsed.steps, graph);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                session: parsed.meta,
                goal: dossier.goal,
                summary: dossier.summary,
                phasesCount: dossier.phases.length,
                coverageStats: dossier.coverageStats,
                coverageGaps: dossier.coverageGaps,
                diagnostics
              },
              null,
              2
            )
          }
        ]
      };
    }

    if (name === "recall_repo_memory") {
      const query = typeof args.query === "string" && args.query.trim() ? args.query.trim() : undefined;
      const focusFiles = Array.isArray(args.focusFiles)
        ? args.focusFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        : undefined;
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(40, Math.trunc(args.limit)) : 8;
      const recalled = await recallRepoMemories(graph.repoRoot, { query, focusFiles, graph, limit });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                repoRoot: graph.repoRoot,
                checkedAt: recalled.checkedAt,
                totalActive: recalled.active.length,
                staleInvalidatedCount: recalled.stale.length,
                matched: recalled.matched,
                stale: recalled.stale.map((s) => ({
                  id: s.entry.id,
                  reason: s.reason,
                  anchorFile: s.anchorFile,
                  detail: s.detail
                }))
              },
              null,
              2
            )
          }
        ]
      };
    }

    if (name === "get_call_hierarchy") {
      const file = safeRelativeRepoPath(args.file);
      if (!file) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid or restricted repository-relative file path." }]
        };
      }
      const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
      if (!symbol || symbol.length > 256) {
        return {
          isError: true,
          content: [{ type: "text", text: "symbol is required." }]
        };
      }
      const rawDepth = typeof args.depth === "number" ? Math.trunc(args.depth) : 3;
      const maxDepth = Math.max(1, Math.min(5, Number.isFinite(rawDepth) ? rawDepth : 3));
      const hierarchy = computeCallHierarchy(graph, file, symbol, { maxDepth });
      return {
        content: [{ type: "text", text: JSON.stringify(hierarchy, null, 2) }]
      };
    }

    if (name === "plan_git_walkthrough") {
      const rawScope = typeof args.scope === "string" ? args.scope.trim() : "worktree";
      if (!VALID_GIT_SCOPES.has(rawScope as WorkspaceGitDiffScope)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid scope. Expected worktree, staged, unstaged, head, or ref." }]
        };
      }
      const scope = rawScope as WorkspaceGitDiffScope;
      const ref = scope === "ref" ? validateGitDiffRef(typeof args.ref === "string" ? args.ref : undefined) : null;
      if (scope === "ref" && !ref) {
        return {
          isError: true,
          content: [{ type: "text", text: "Invalid or missing git ref for scope='ref'." }]
        };
      }
      const maxFiles = Math.max(
        1,
        Math.min(60, typeof args.maxFiles === "number" && Number.isFinite(args.maxFiles) ? Math.trunc(args.maxFiles) : 30)
      );

      let gitArgs: string[];
      if (scope === "staged") {
        gitArgs = ["diff", "--cached", "--no-color", "--unified=1", "--no-ext-diff"];
      } else if (scope === "unstaged") {
        gitArgs = ["diff", "--no-color", "--unified=1", "--no-ext-diff"];
      } else if (scope === "head") {
        gitArgs = ["show", "--format=", "--no-color", "--unified=1", "--no-ext-diff", "HEAD"];
      } else if (scope === "ref" && ref) {
        gitArgs = ["diff", "--no-color", "--unified=1", "--no-ext-diff", ref];
      } else {
        gitArgs = ["diff", "--no-color", "--unified=1", "--no-ext-diff", "HEAD"];
      }

      let rawDiff = "";
      try {
        const res = await runGit("git", gitArgs, {
          cwd: graph.repoRoot,
          maxBuffer: 4 * 1024 * 1024,
          timeout: 10_000
        });
        rawDiff = res.stdout;
      } catch (err) {
        // Fallback for unborn HEAD when requesting worktree diff
        if (scope === "worktree") {
          try {
            const res = await runGit("git", ["diff", "--no-color", "--unified=1", "--no-ext-diff"], {
              cwd: graph.repoRoot,
              maxBuffer: 4 * 1024 * 1024,
              timeout: 10_000
            });
            rawDiff = res.stdout;
          } catch {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  available: false,
                  scope,
                  reason: err instanceof Error ? err.message : "Repository is not a git worktree."
                }, null, 2)
              }]
            };
          }
        } else {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                available: false,
                scope,
                ...(ref ? { ref } : {}),
                reason: err instanceof Error ? err.message : "Git diff failed."
              }, null, 2)
            }]
          };
        }
      }

      const parsed = parseUnifiedDiff(rawDiff);
      const safeFiles = (parsed?.files ?? []).filter((f) => Boolean(safeRelativeRepoPath(f.filePath)));
      if (!safeFiles.length) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              available: true,
              scope,
              ...(ref ? { ref } : {}),
              totalFiles: 0,
              orderedFiles: []
            }, null, 2)
          }]
        };
      }

      const nodeById = new Map<string, CodeNode>(graph.nodes.map((n) => [n.id, n]));
      const ordered = sortDiffFilesTopologically(safeFiles, graph).slice(0, maxFiles);
      const orderedFiles = ordered.map((item, idx) => {
        const node = nodeById.get(item.file.filePath);
        const layerMeta = GIT_WALKTHROUGH_LAYERS[item.layer] ?? GIT_WALKTHROUGH_LAYERS[1];
        const changedSymbols = findDiffChangedSymbols(item.file, node);
        const blast = computeBlastRadius(graph, item.file.filePath, 2);
        return {
          order: idx + 1,
          file: item.file.filePath,
          changeKind: item.file.changeKind,
          layer: layerMeta.en,
          layerLabel: layerMeta.short,
          additions: item.file.additions,
          deletions: item.file.deletions,
          changedSymbols,
          upstreamChanged: item.upstreamChanged,
          downstreamChanged: item.downstreamChanged,
          inDegree: node?.inDegree ?? 0,
          blastRadiusCount: blast.downstream.length,
          directDownstream: blast.directDownstream.slice(0, 8),
          isHubRisk: (node?.inDegree ?? 0) >= 4 || blast.downstream.length >= 6
        };
      });

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            available: true,
            scope,
            ...(ref ? { ref } : {}),
            totalFiles: safeFiles.length,
            totalAdditions: safeFiles.reduce((acc, f) => acc + f.additions, 0),
            totalDeletions: safeFiles.reduce((acc, f) => acc + f.deletions, 0),
            orderedFiles
          }, null, 2)
        }]
      };
    }

    const observation = await observeTool(name, args, graph);
    return {
      content: [{ type: "text", text: observation.output }]
    };
  }

  async function readResource(uri: string): Promise<{ uri: string; mimeType: string; text: string }> {
    const graph = await getGraph();
    if (uri === "thought-tour://blueprint") {
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            repoName: graph.repoName,
            repoRoot: graph.repoRoot,
            totalFiles: graph.totalFiles,
            blueprint: graph.blueprint ?? null
          },
          null,
          2
        )
      };
    }
    if (uri === "thought-tour://sessions/recent") {
      const sessions = await discoverAgentSessions(agentHomes, { includeEmpty: true, limit: 20 });
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify({ sessions }, null, 2)
      };
    }
    if (uri === "thought-tour://memory") {
      const memory = await recallRepoMemories(graph.repoRoot, { graph });
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(
          {
            version: 1,
            repoRoot: graph.repoRoot,
            checkedAt: memory.checkedAt,
            active: memory.active,
            stale: memory.stale
          },
          null,
          2
        )
      };
    }
    throw new Error(`Unknown MCP resource: ${uri}`);
  }

  return {
    tools: MCP_TOOLS,
    resources: MCP_RESOURCES,
    hasTool(name: string): boolean {
      return MCP_TOOLS.some((t) => t.name === name);
    },
    callTool,
    readResource
  };
}
