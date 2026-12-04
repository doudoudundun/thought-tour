import { setTimeout as delay } from "node:timers/promises";
import { makeStep, observeTool, searchRepository, taskGraph, type TaskBase, type ToolObservation } from "./repository-tools.js";
import type { TourStep } from "@thought-tour/shared";

const STOP_WORDS = new Set(["the", "how", "what", "where", "with", "from", "this", "that", "show", "find", "explain", "implement", "code"]);

function keywords(task: string): string[] {
  const tokens = task.toLowerCase().match(/[a-z][a-z0-9_]+|\p{Script=Han}+/gu) ?? [];
  const words = tokens.flatMap((token) => {
    if (!/^\p{Script=Han}+$/u.test(token)) return STOP_WORDS.has(token) ? [] : [token];
    const chars = Array.from(token);
    return chars.length <= 2 ? [token] : [token, ...chars.slice(0, -1).map((ch, i) => ch + chars[i + 1])];
  });
  return [...new Set(words)].slice(0, 30);
}

export async function runLocalGuidedTask(input: TaskBase & { maxSteps?: number }): Promise<TourStep[]> {
  const graph = await taskGraph(input);
  const steps: TourStep[] = [];
  const max = Number.isSafeInteger(input.maxSteps) ? Math.max(1, Math.min(input.maxSteps!, 40)) : 40;
  const rank = [...graph.nodes].sort((a, b) => b.pageRank - a.pageRank || Number(b.isEntryPoint) - Number(a.isEntryPoint) || a.id.localeCompare(b.id));
  async function emit(name: string, observation: ToolObservation, reasoning: string, args?: Record<string, unknown>) {
    input.signal?.throwIfAborted();
    if (steps.length) await delay(250, undefined, { signal: input.signal });
    const step = makeStep(graph, (input.stepOffset ?? 0) + steps.length, observation, { name, args, reasoning });
    steps.push(step);
    await input.onStep(step);
  }

  const listed = await observeTool("list_files", {}, graph, input.signal);
  await emit("list_files", {
    ...listed, output: graph.modules.map((module) => module.name + " (" + module.fileCount + ")").join("\n")
      + "\n\nEntry points:\n" + (graph.entryPoints.join("\n") || "None detected") + "\n\n" + listed.output
  }, "Start with the scanned modules and entry points to identify where to look.");
  if (steps.length >= max) return steps;

  const terms = keywords(input.task);
  const files = rank.map((node) => node.id);
  const searchHits = await searchRepository(graph.repoRoot, files, terms, 75, input.signal, true);
  const matched = new Map<string, number>();
  for (const hit of searchHits) matched.set(hit.file, (matched.get(hit.file) ?? 0) + 1);
  const candidates = [...matched].sort((a, b) => b[1] - a[1]).map(([file]) => file);
  const chosen = [...new Set([...candidates.slice(0, 1), ...files.slice(0, 1), ...candidates.slice(1, 2), ...files])].slice(0, 3);
  await emit("search_code", {
    phase: "search", actionKind: "grep", summary: "Search workspace for task keywords",
    output: searchHits.map((hit) => hit.file + ":" + hit.line + ": " + hit.preview).join("\n")
      || "No matching lines in the scanned files",
    files: [], searchHits
  }, "Find textual evidence for the task before ranking locations to read.", { pattern: terms.join(" ") });
  if (steps.length >= max) return steps;

  const readFiles: string[] = [];
  for (const path of chosen) {
    const nearby = searchHits.find((hit) => hit.file === path)?.line ?? 1;
    const args = { path, startLine: Math.max(1, nearby - 8), limit: 26 };
    let observation;
    try { observation = await observeTool("read_file", args, graph, input.signal); } catch { continue; }
    await emit("read_file", observation, matched.has(path)
      ? "Read the surrounding code for the search match." : "Inspect a highly referenced file to understand the adjoining implementation.", args);
    readFiles.push(path);
    if (steps.length >= max) return steps;
  }
  if (!readFiles.length) {
    await emit("read_file", {
      phase: "read", actionKind: "read", summary: "Check available source files",
      output: "No readable source files were found in the scanned graph.", files: []
    }, "A source read requires a readable file in the workspace graph.");
    if (steps.length >= max) return steps;
  }

  const central = readFiles[0];
  const dependencies = central
    ? await observeTool("inspect_dependencies", { path: central }, graph, input.signal)
    : { phase: "read", actionKind: "deps", summary: "Check dependency availability", output: "No inspected file has a graph node.", files: [] } as const;
  await emit("inspect_dependencies", { ...dependencies, files: [...dependencies.files] }, "Trace imports and callers before outlining a change.");
  if (steps.length >= max) return steps;

  const plan = central
    ? [
      "Task: " + input.task,
      "1. Start at " + central + " and verify the behaviour of the selected lines.",
      "2. Review the imported contracts and affected callers before changing shared interfaces.",
      "3. Add or run a targeted test covering the task and the relevant call path."
    ].join("\n")
    : "Task: " + input.task + "\nSelect a workspace with readable source files before proposing changes.";
  await emit("propose_edit", await observeTool("propose_edit", { plan, files: readFiles }, graph, input.signal),
    "Use the search, source inspection and dependency results to outline the next steps.");
  return steps;
}
