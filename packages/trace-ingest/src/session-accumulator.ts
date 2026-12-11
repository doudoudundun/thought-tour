import { isAbsolute, relative, resolve, sep } from "node:path";
import { computeBlastRadius } from "@thought-tour/code-graph";
import {
  analyzeCommandVerification,
  compactTurnPrompt,
  extractStepEditDiff,
  isInjectedUserPrompt,
  type AgentSessionSummary,
  type CodeGraph,
  type ConversationTurnSummary,
  type FocusRange,
  type SearchHit,
  type StepActionKind,
  type StepPhase,
  type SubagentRunSummary,
  type TourStep
} from "@thought-tour/shared";
import {
  commandFailureSignals,
  createDiffFileContentResolver,
  describeExploration,
  diffFocusRange,
  filterCommandFailureLocations,
  filterRepositoryEditDiff,
  MAX_DISCOVERED_CANDIDATES,
  relativeRepositoryPath
} from "./repository-tools.js";

export type JsonRecord = Record<string, unknown>;

export const AGENT_TOOL_KINDS: Record<string, readonly [StepPhase, StepActionKind]> = {
  read: ["read", "read"],
  read_file: ["read", "read"],
  view: ["read", "read"],
  view_file: ["read", "read"],
  open_file: ["read", "read"],
  read_many_files: ["read", "read"],
  grep: ["search", "grep"],
  grep_search: ["search", "grep"],
  grep_files: ["search", "grep"],
  search_code: ["search", "grep"],
  search_file_content: ["search", "grep"],
  glob: ["search", "glob"],
  globtool: ["search", "glob"],
  list_files: ["search", "glob"],
  list_dir: ["search", "glob"],
  list_directory: ["search", "glob"],
  ls: ["search", "glob"],
  find_by_name: ["search", "glob"],
  edit: ["edit", "edit"],
  multiedit: ["edit", "edit"],
  notebookedit: ["edit", "edit"],
  replace: ["edit", "edit"],
  apply_patch: ["edit", "edit"],
  write: ["edit", "write"],
  write_file: ["edit", "write"],
  bash: ["command", "bash"],
  exec: ["command", "bash"],
  exec_command: ["command", "bash"],
  shell: ["command", "bash"],
  shell_command: ["command", "bash"],
  shell_execute: ["command", "bash"],
  run_shell_command: ["command", "bash"],
  run_command: ["command", "bash"],
  inspect_dependencies: ["read", "deps"],
  todo_write: ["plan", "summary"],
  todowrite: ["plan", "summary"],
  update_plan: ["plan", "summary"],
  propose_edit: ["plan", "summary"],
  subagent: ["delegate", "delegate"],
  task: ["delegate", "delegate"],
  agent: ["delegate", "delegate"],
  delegate_task: ["delegate", "delegate"],
  invoke_subagent: ["delegate", "delegate"],
  spawn_agent: ["delegate", "delegate"],
  list_agents: ["delegate", "delegate"]
};

export function obj(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}

export function first(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "";
}

export function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join("\n");
  if (value !== undefined && value !== null) {
    const item = obj(value);
    const fnResp = obj(obj(item.functionResponse).response);
    if (typeof fnResp.output === "string") return fnResp.output;
    if (typeof fnResp.content === "string") return fnResp.content;
    const nested = item.text ?? item.output ?? item.content ?? item.message ?? item.description;
    return nested === undefined ? JSON.stringify(value) : extractText(nested);
  }
  return "";
}

export function parseArgs(value: unknown): JsonRecord {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as JsonRecord;
      }
      return {};
    } catch {
      if (/^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:)/m.test(trimmed)) {
        return { patch: value };
      }
      return {};
    }
  }
  return obj(value);
}

export function toIso(value: unknown, fallback: string): string {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

export function positive(value: unknown): number | undefined {
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0
    ? Number(value)
    : undefined;
}

export function pathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export interface ParsedAgentTurn extends ConversationTurnSummary {
  assistantText?: string;
}

export interface ParsedAgentSession {
  meta: AgentSessionSummary;
  steps: TourStep[];
  userPrompts: string[];
  turns?: ParsedAgentTurn[];
  subagentRuns?: SubagentRunSummary[];
}

export interface ToolResultRecord {
  id?: string;
  name?: string;
  input?: JsonRecord;
  output?: unknown;
  previewText?: string;
  timestamp: string;
  ordinal: number;
  reasoning?: string;
  assistant?: string;
  exitCode?: number;
  status?: string;
}

export interface SessionAccumulator {
  readonly steps: TourStep[];
  readonly userPrompts: string[];
  readonly turns: ParsedAgentTurn[];
  addUserPrompt(rawPrompt: string, timestamp?: string): void;
  recordTurnReply(text: string): void;
  setThought(reasoning: string, assistant: string): void;
  trackCall(id: string, name: string, input: JsonRecord, reasoningOverride?: string, assistantOverride?: string): void;
  recordResult(record: ToolResultRecord): TourStep | undefined;
  registerSubagentRun(id: string, patch: Partial<SubagentRunSummary>): SubagentRunSummary;
  attachStepDelegation(step: TourStep, run: SubagentRunSummary): void;
  emitThoughtMessage(id: string, timestamp: string, messageReasoning: string, messageAssistant: string): void;
  finalize(): ParsedAgentSession;
}

export function setStepDelegation(step: TourStep, run: SubagentRunSummary): void {
  step.delegation = {
    runId: run.id,
    label: run.label,
    ...(run.agentType ? { agentType: run.agentType } : {}),
    ...(run.agentModel ? { agentModel: run.agentModel } : {}),
    status: run.status,
    childStepCount: run.stepCount,
    editedFiles: run.editedFiles
  };
}

export function createSessionAccumulator(meta: AgentSessionSummary, graph?: CodeGraph | null): SessionAccumulator {
  const steps: TourStep[] = [];
  const graphIds = new Set(graph?.nodes.map((node) => node.id));
  const pending = new Map<string, { name: string; input: JsonRecord; reasoning: string; assistant: string }>();
  const completed = new Set<string>();
  const userPrompts: string[] = [];
  const turns: ParsedAgentTurn[] = [];
  const runs = new Map<string, SubagentRunSummary>();
  const delegationSteps = new Map<TourStep, string>();
  let currentTurnIndex = 0;
  let currentTurnPrompt = "";
  let reasoning = "";
  let assistant = "";

  function normalize(candidate: string): string | undefined {
    const clean = candidate.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/");
    if (!clean || clean.includes("\0") || /^(?:\/dev\/null|https?:\/\/)/i.test(clean)) return;
    if (/^[a-z]:/i.test(clean) && !isAbsolute(clean)) return;
    const workspace = graph?.repoRoot || meta.cwd;
    if (!workspace && isAbsolute(clean)) return;
    const root = workspace || process.cwd();
    const sourceRoot = isAbsolute(meta.cwd) ? meta.cwd : root;
    const abs = resolve(sourceRoot, clean);
    try {
      if (pathInside(root, abs)) return relativeRepositoryPath(root, abs);
      // An override may point to a different checkout of the same repository.
      if (graph && pathInside(sourceRoot, abs)) {
        const rebased = relativeRepositoryPath(sourceRoot, abs);
        if (graphIds.has(rebased)) return rebased;
      }
    } catch {
      return undefined;
    }
  }

  function hits(output: unknown, preview: string): SearchHit[] {
    const value = obj(output);
    const details = obj(value.details);
    const items = Array.isArray(output)
      ? output
      : value.matches ?? value.hits ?? value.results ?? details.matches ?? details.hits;
    const results: SearchHit[] = [];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (typeof item === "string") {
          const match = /^(.*?):(\d+)(?::|:\s+|\s|$)(.*)$/.exec(item.trim());
          if (match) {
            const file = normalize(match[1]);
            if (file) results.push({ file, line: positive(match[2]), preview: match[3].trim().slice(0, 250) });
          }
        } else {
          const match = obj(item);
          const file = normalize(first(match.file, match.path, match.filePath));
          if (file) {
            results.push({
              file,
              line: positive(match.line ?? match.lineNumber),
              preview: first(match.preview, match.text, match.content).slice(0, 250)
            });
          }
        }
        if (results.length >= 100) break;
      }
    }
    if (results.length) return results;
    let sectionFile: string | undefined;
    for (const row of preview.split(/\r?\n/)) {
      const match = /^(.*?):(\d+)(?::|:\s+|\s|$)(.*)$/.exec(row.trim());
      if (match) {
        const file = normalize(match[1]);
        if (file) results.push({ file, line: positive(match[2]), preview: match[3].trim().slice(0, 250) });
      } else if (/^[^#\s].+\.[\w-]+$/.test(row.trim())) {
        sectionFile = normalize(row.trim());
      } else {
        const numbered = /^\s*(\d+)[:|]\s*(.*)$/.exec(row);
        if (sectionFile && numbered) {
          results.push({ file: sectionFile, line: positive(numbered[1]), preview: numbered[2].slice(0, 250) });
        }
      }
      if (results.length >= 100) break;
    }
    return results;
  }

  function scopedListing(kind: string, input: JsonRecord, output: unknown, preview: string): string[] {
    const selector = first(input.path, input.directory, input.cwd, input.dir_path, input.target_dir);
    const wildcard = /[*?\[\]{}]/u;
    function literalParent(pattern: string): string {
      const literal = pattern.split(wildcard, 1)[0];
      return literal.slice(0, literal.lastIndexOf("/") + 1);
    }
    const isGlob = kind === "glob" || kind === "globtool" || kind === "find_by_name";
    const explicitPath = isGlob && wildcard.test(selector) ? literalParent(selector) : selector;
    const explicitScope = normalize(explicitPath);
    const sourceRoot = isAbsolute(meta.cwd) ? meta.cwd : graph?.repoRoot || process.cwd();
    const resolvedPath = resolve(sourceRoot, explicitPath);
    const atRoot = resolvedPath === resolve(sourceRoot) || resolvedPath === graph?.repoRoot;
    const scope = explicitScope ?? (isGlob && atRoot ? normalize(literalParent(first(input.pattern, input.glob))) : undefined);
    if (!scope) return [];

    const data = obj(output);
    const listed = Array.isArray(output) ? output : data.files ?? data.matches ?? obj(data.details).files;
    const rows = Array.isArray(listed) ? listed : preview.split(/\r?\n/);
    const files = new Set<string>();
    const withinScope = (file: string) => file === scope || file.startsWith(scope + "/");
    for (const row of rows) {
      const raw = (typeof row === "string" ? row : first(obj(row).file, obj(row).path, obj(row).filePath)).trim();
      let file = normalize(raw);
      if (explicitScope && file && !withinScope(file) && !isAbsolute(raw)) {
        const rebased = normalize(scope + "/" + raw);
        if (rebased && (!graphIds.has(file) || graphIds.has(rebased))) file = rebased;
      }
      if (!file || !withinScope(file)) continue;
      if (!graphIds.has(file) && !/^[^:]+\.[\w-]+$/u.test(raw)) continue;
      files.add(file);
      if (files.size >= MAX_DISCOVERED_CANDIDATES) break;
    }
    return [...files];
  }

  function emit(step: Omit<TourStep, "index" | "narrator" | "blastRadiusFiles">) {
    const blast = graph && step.primaryFile && graphIds.has(step.primaryFile)
      ? computeBlastRadius(graph, step.primaryFile).downstream
      : [];
    const turnIndex = currentTurnIndex > 0 ? currentTurnIndex : 1;
    const turnPrompt = currentTurnPrompt || undefined;
    steps.push({
      ...step,
      index: steps.length,
      blastRadiusFiles: blast,
      turnIndex,
      ...(turnPrompt ? { turnPrompt } : {}),
      narrator: { source: "heuristic", status: "pending", title: step.toolSummary, why: "", whatFound: "" }
    });
  }

  return {
    steps,
    userPrompts,
    turns,
    addUserPrompt(rawPrompt: string, timestamp?: string) {
      const prompt = rawPrompt.trim();
      if (isInjectedUserPrompt(prompt)) return;
      // Keep the original goal and the most recent questions for session analysis.
      if (userPrompts.length === 10) userPrompts.splice(1, 1);
      userPrompts.push(prompt.slice(0, 12_000));
      currentTurnIndex += 1;
      currentTurnPrompt = compactTurnPrompt(prompt, 240) || prompt.slice(0, 240);
      turns.push({
        turnIndex: currentTurnIndex,
        prompt: currentTurnPrompt,
        ...(timestamp ? { startedAt: timestamp } : {})
      });
    },
    recordTurnReply(text: string) {
      const turn = turns.at(-1);
      if (turn && text.trim()) turn.assistantText = text.slice(0, 16_000);
    },
    setThought(nextReasoning: string, nextAssistant: string) {
      reasoning = nextReasoning;
      assistant = nextAssistant;
    },
    trackCall(id: string, name: string, input: JsonRecord, reasoningOverride?: string, assistantOverride?: string) {
      if (!id || !name || completed.has(id)) return;
      const current = pending.get(id);
      pending.set(id, {
        name,
        input: { ...current?.input, ...input },
        reasoning: current?.reasoning || reasoningOverride || reasoning,
        assistant: current?.assistant || assistantOverride || assistant
      });
    },
    recordResult(record: ToolResultRecord) {
      const id = record.id;
      if (id && completed.has(id)) return;
      const call = id ? pending.get(id) : undefined;
      const name = call?.name ?? record.name;
      if (!name) return;
      if (id) {
        completed.add(id);
        pending.delete(id);
      }
      const input = call?.input ?? record.input ?? {};
      const kind = name.toLowerCase();
      const suffix = kind.split("__").at(-1) ?? kind;
      const toolKind = Object.hasOwn(AGENT_TOOL_KINDS, suffix) && AGENT_TOOL_KINDS[suffix][1] === "delegate" ? suffix : kind;
      const [phase, actionKind] = Object.hasOwn(AGENT_TOOL_KINDS, toolKind)
        ? AGENT_TOOL_KINDS[toolKind]
        : (["command", "summary"] as const);
      const outputText = record.previewText ?? extractText(record.output);
      const preview = actionKind === "glob" ? outputText : outputText.slice(0, 24_000);
      const searchHits = actionKind === "grep" ? hits(record.output, preview) : undefined;
      const patchText = first(input.patch, input.diff, input.patchText, input.input);
      const isEdit = actionKind === "edit" || actionKind === "write";
      const rawCommand = first(
        input.command,
        input.cmd,
        input.CommandLine,
        Array.isArray(input.command) ? input.command.filter((x): x is string => typeof x === "string").join(" ") : undefined
      );
      const isGitDiffBash =
        actionKind === "bash" &&
        (kind === "git_diff" ||
          preview.includes("diff --git ") ||
          /\bgit\s+(?:diff|show)\b/i.test(rawCommand));
      const hasPatchDiff = isEdit || isGitDiffBash;
      const diffFiles = hasPatchDiff
        ? [...(preview + "\n" + patchText).matchAll(/^(?:\*\*\* (?:Update|Add|Delete) File: |(?:\+\+\+|---) [ab]\/)([^\t\r\n]+)/gm)].map((m) => m[1])
        : [];
      const proposed = kind === "propose_edit" && Array.isArray(input.files) ? input.files.slice(0, 20) : [];
      const multiPaths = Array.isArray(input.paths) ? input.paths.slice(0, 20) : [];
      const pathArgs = [
        input.filePath, input.file_path, input.path, input.filename, input.file, input.target_file,
        ...multiPaths, ...diffFiles, ...proposed
      ].flatMap((candidate) => (typeof candidate === "string" ? normalize(candidate) ?? [] : []));
      let files = actionKind === "glob" ? scopedListing(kind, input, record.output, preview) : [...new Set(pathArgs)];
      const [file] = files;
      let focusRange: FocusRange | undefined;
      if (actionKind === "read" && file) {
        const numbered = [...preview.matchAll(/^[ \t]*(\d+)[:|\t→]/gm)];
        const start = positive(input.offset ?? input.startLine ?? input.start_line) ?? positive(numbered[0]?.[1]) ?? 1;
        const limit = positive(input.limit);
        const last = positive(numbered.at(-1)?.[1]);
        const node = graph?.nodes.find((n) => n.id === file);
        const end = positive(input.endLine ?? input.end_line) ?? last ?? (limit ? start + limit - 1 : node?.lineCount);
        const endLine = Math.max(start, Math.min(end ?? start, node?.lineCount || Infinity, limit ? start + limit - 1 : Infinity));
        const symbolName = first(input.symbolName, input.symbol_name)
          || node?.symbols.find((symbol) => symbol.startLine <= endLine && symbol.endLine >= start)?.name;
        focusRange = { startLine: start, endLine, symbolName };
      } else if (hasPatchDiff) {
        const diff = /@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(preview + "\n" + patchText);
        const start = positive(diff?.[1] ?? input.startLine ?? input.line);
        if (start) focusRange = { startLine: start, endLine: start + (positive(diff?.[2]) ?? 1) - 1 };
      }
      const workspace = graph?.repoRoot || meta.cwd;
      const sourceRoot = isAbsolute(meta.cwd) ? meta.cwd : workspace;
      const readDiffFile = isEdit && isAbsolute(sourceRoot) ? createDiffFileContentResolver(sourceRoot) : undefined;
      const editDiff = hasPatchDiff ? filterRepositoryEditDiff(workspace, extractStepEditDiff({
        actionKind, toolName: name, toolArgs: input, toolOutputPreview: preview, primaryFile: file, targetFiles: files, focusRange
      }, {
        normalizePath: (path) => files.includes(path) ? path : normalize(path),
        fileContentResolver: readDiffFile && ((path) => {
          const sourcePath = pathInside(workspace, sourceRoot)
            ? relative(sourceRoot, resolve(workspace, path)).split(sep).join("/")
            : path;
          return readDiffFile(sourcePath);
        })
      })) : null;
      if (editDiff) {
        files = [...new Set([...editDiff.files.map((entry) => entry.filePath), ...files])];
        focusRange ??= diffFocusRange(editDiff);
      }
      const exploration = describeExploration(graph, actionKind, files, { toolName: kind, focusRange, searchHits });
      const targetFiles = exploration.transitionLabel ? exploration.discoveredFiles.map((signal) => signal.file) : files;
      const primaryFile = targetFiles[0];
      const searchLine = actionKind === "grep" ? exploration.discoveredFiles[0]?.line : undefined;
      if (searchLine) focusRange = { startLine: searchLine, endLine: searchLine };
      const argument = first(
        input.pattern,
        input.query,
        input.command,
        input.cmd,
        Array.isArray(input.command) ? input.command.filter((x): x is string => typeof x === "string").join(" ") : undefined
      );
      const commandVerification = actionKind === "bash" ? filterCommandFailureLocations(workspace, analyzeCommandVerification({
        toolArgs: input, command: argument, output: preview, status: record.status, exitCode: record.exitCode, normalizePath: normalize
      })) : null;
      if (commandVerification && !targetFiles.length) {
        exploration.discoveredFiles = commandFailureSignals(commandVerification);
      }
      emit({
        id: "tool:" + (id || record.ordinal),
        timestamp: record.timestamp,
        phase,
        actionKind,
        toolName: name,
        toolArgs: input,
        toolSummary: [name, primaryFile || argument.slice(0, 120)].filter(Boolean).join(" "),
        toolOutputPreview: actionKind === "glob" ? preview : preview.slice(0, 4000),
        rawReasoning: call?.reasoning ?? record.reasoning ?? reasoning,
        assistantText: (call?.assistant ?? record.assistant ?? assistant) || undefined,
        targetFiles,
        primaryFile,
        focusRange,
        ...(editDiff ? { editDiff } : {}),
        ...(commandVerification ? { commandVerification } : {}),
        searchHits,
        ...exploration
      });
      return steps.at(-1);
    },
    registerSubagentRun(id, patch) {
      const run = runs.get(id) ?? { depth: 1, label: id, status: "unknown", stepCount: 0, fileCount: 0, editedFiles: [] };
      const merged: SubagentRunSummary = { ...run, ...patch, id, loaded: false };
      runs.set(id, merged);
      return merged;
    },
    attachStepDelegation(step, run) {
      if (run.parentStepId === undefined) {
        run.parentStepId = step.id;
        run.parentStepIndex = step.index;
      }
      delegationSteps.set(step, run.id);
      setStepDelegation(step, run);
    },
    emitThoughtMessage(id: string, timestamp: string, messageReasoning: string, messageAssistant: string) {
      if (!messageReasoning && !messageAssistant) return;
      emit({
        id,
        timestamp,
        phase: messageAssistant ? "plan" : "think",
        actionKind: messageAssistant ? "summary" : "thought",
        toolSummary: messageAssistant ? "Assistant summary" : "Assistant reasoning",
        rawReasoning: messageReasoning,
        assistantText: messageAssistant || undefined,
        targetFiles: [],
        discoveredFiles: []
      });
    },
    finalize() {
      meta.title ||= userPrompts[0]?.split(/\r?\n/, 1)[0].slice(0, 120) || meta.sessionId;
      meta.stepCountHint = steps.length;
      const subagentRuns = [...runs.values()].map((run) => ({ ...run }));
      for (const [step, id] of delegationSteps) setStepDelegation(step, runs.get(id)!);
      if (subagentRuns.length) meta.subagentCount = subagentRuns.length;
      return { meta, steps, userPrompts, turns: turns.map((t) => ({ ...t })), ...(subagentRuns.length ? { subagentRuns } : {}) };
    }
  };
}
