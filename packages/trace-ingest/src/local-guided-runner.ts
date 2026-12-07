import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CodeGraph, TourStep } from "@thought-tour/shared";
import { makeStep, observeTool, searchRepository, taskGraph, type TaskBase, type ToolObservation } from "./repository-tools.js";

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

function extractGuidedFocusFiles(
  graph: CodeGraph,
  prefixSteps: readonly TourStep[] | undefined,
  guidance: string | undefined
): string[] {
  const focus: string[] = [];
  const seen = new Set<string>();
  const add = (f?: string) => {
    if (!f || seen.has(f) || !graph.nodes.some((n) => n.id === f)) return;
    seen.add(f);
    focus.push(f);
  };
  if (guidance) {
    for (const node of graph.nodes) {
      if (guidance.includes(node.id) || guidance.includes(basename(node.id))) {
        add(node.id);
      }
    }
  }
  for (const step of (prefixSteps ?? []).slice(-4)) {
    add(step.primaryFile);
  }
  return focus.slice(0, 6);
}

export async function runLocalGuidedTask(input: TaskBase & { maxSteps?: number }): Promise<TourStep[]> {
  const graph = await taskGraph(input);
  const steps: TourStep[] = [];
  const max = Number.isSafeInteger(input.maxSteps) ? Math.max(1, Math.min(input.maxSteps!, 60)) : 40;
  const rank = [...graph.nodes].sort((a, b) => b.pageRank - a.pageRank || Number(b.isEntryPoint) - Number(a.isEntryPoint) || a.id.localeCompare(b.id));
  async function emit(name: string, observation: ToolObservation, reasoning: string, args?: Record<string, unknown>) {
    input.signal?.throwIfAborted();
    if (steps.length) await delay(250, undefined, { signal: input.signal });
    const step = makeStep(graph, (input.stepOffset ?? 0) + steps.length, observation, { name, args, reasoning });
    steps.push(step);
    await input.onStep(step);
  }

  const isFork = input.forkPrefixSteps !== undefined || Boolean(input.forkGuidance?.trim());
  if (isFork) {
    const prefix = input.forkPrefixSteps ?? [];
    const alreadyRead = new Set<string>();
    for (const s of prefix) {
      if (s.actionKind === "read" || s.actionKind === "edit") {
        if (s.primaryFile) alreadyRead.add(s.primaryFile);
      }
    }
    const query = input.forkGuidance?.trim() || input.task;
    const focusFiles = extractGuidedFocusFiles(graph, prefix, input.forkGuidance);
    const packed = await observeTool(
      "pack_context",
      { query, focusFiles, budgetTokens: 2000, maxFiles: 8 },
      graph,
      input.signal
    );
    await emit(
      "pack_context",
      packed,
      `Time-travel fork from step #${prefix.length + 1}: pack high-signal files via Hub-Damped PPR using guidance instead of repeating earlier reads.`,
      { query, focusFiles, budgetTokens: 2000, maxFiles: 8 }
    );
    if (steps.length >= max) return steps;

    const pprCandidates = (packed.searchHits ?? []).map((h) => h.file);
    const novel = pprCandidates.filter((f) => !alreadyRead.has(f));
    const fallbackNovel = rank.map((n) => n.id).filter((f) => !alreadyRead.has(f));
    const targets = [...new Set([...novel, ...fallbackNovel, ...pprCandidates])].slice(0, 2);

    const readTargets: string[] = [];
    for (const file of targets) {
      const node = graph.nodes.find((n) => n.id === file);
      const sym = node?.symbols.find((s) => s.exported) ?? node?.symbols[0];
      if (sym) {
        const args = { name: sym.name, path: file };
        try {
          const obs = await observeTool("read_symbol", args, graph, input.signal);
          await emit(
            "read_symbol",
            obs,
            `Inspect symbol ${sym.name} in unexplored branch file ${file} after fork steering.`,
            args
          );
          readTargets.push(file);
        } catch {
          // fall back to read_file below
        }
      }
      if (!readTargets.includes(file)) {
        const args = { path: file, startLine: 1, limit: 60 };
        try {
          const obs = await observeTool("read_file", args, graph, input.signal);
          await emit("read_file", obs, `Inspect ${file} from the forked exploration branch.`, args);
          readTargets.push(file);
        } catch {
          // ignore unreadable file
        }
      }
      if (steps.length >= max) return steps;
    }

    const central = readTargets[0] ?? focusFiles[0];
    if (central) {
      const deps = await observeTool("inspect_dependencies", { path: central }, graph, input.signal).catch(() => null);
      if (deps) {
        await emit(
          "inspect_dependencies",
          deps,
          `Verify upstream and downstream contracts around ${central} before finalizing the forked branch.`,
          { path: central }
        );
        if (steps.length >= max) return steps;
      }
    }

    const plan = [
      `Counterfactual Fork (frozen prefix 0..${prefix.length}): ${input.task}`,
      input.forkGuidance?.trim() ? `Steering: ${input.forkGuidance.trim()}` : "Steering: Avoid redundant loops and pivot directly to downstream contracts.",
      readTargets.length ? `Newly explored targets: ${readTargets.join(", ")}` : "Synthesized directly from packed repository context.",
      "Next: Apply targeted verification on affected callers."
    ].join("\n");
    await emit(
      "propose_edit",
      await observeTool("propose_edit", { plan, files: readTargets }, graph, input.signal),
      "Synthesize counterfactual fork findings from the steered branch.",
      { plan, files: readTargets }
    );
    return steps;
  }

  const listed = await observeTool("list_files", {}, graph, input.signal);
  const blueprintLines: string[] = [];
  if (graph.blueprint) {
    blueprintLines.push("Blueprint: " + graph.blueprint.overview);
    for (const layer of graph.blueprint.layers) {
      blueprintLines.push(`[${layer.label}] ${layer.moduleIds.join(", ")}`);
    }
    if (graph.blueprint.moduleFlows.length) {
      blueprintLines.push(
        "Core flows: " +
          graph.blueprint.moduleFlows
            .slice(0, 4)
            .map((flow) => `${flow.fromModule}->${flow.toModule}(${flow.edgeCount})`)
            .join("; ")
      );
    }
  }
  await emit("list_files", {
    ...listed,
    output:
      (blueprintLines.length ? blueprintLines.join("\n") + "\n\n" : "") +
      graph.modules.map((module) => module.name + " (" + module.fileCount + ")").join("\n") +
      "\n\nEntry points:\n" +
      (graph.entryPoints.join("\n") || "None detected") +
      "\n\n" +
      listed.output
  }, "Start with the architecture blueprint, scanned modules and entry points to identify where to look.");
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
    const args = { path, startLine: Math.max(1, nearby - 8), limit: 40 };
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
  const relatedSymbolEdges = central
    ? (graph.symbolEdges ?? []).filter((e) => e.sourceFile === central || e.targetFile === central).slice(0, 8)
    : [];
  const symbolEdgeText = relatedSymbolEdges.length
    ? "\nSymbol links:\n" +
      relatedSymbolEdges
        .map((e) => `${e.sourceFile}:${e.sourceSymbol || "?"} -[${e.kind}]-> ${e.targetFile}:${e.targetSymbol}`)
        .join("\n")
    : "";
  await emit(
    "inspect_dependencies",
    { ...dependencies, output: dependencies.output + symbolEdgeText, files: [...dependencies.files] },
    "Trace imports, symbol call links and callers before outlining a change."
  );
  if (steps.length >= max) return steps;

  const visitedModules = new Set(
    readFiles.map((f) => graph.nodes.find((n) => n.id === f)?.moduleId).filter((m): m is string => Boolean(m))
  );
  const unvisitedModules = graph.modules.map((m) => m.id).filter((id) => !visitedModules.has(id));
  const plan = central
    ? [
      "Task: " + input.task,
      "1. Start at " + central + " and verify the behaviour of the selected lines.",
      "2. Review the imported contracts, symbol call links and affected callers before changing shared interfaces.",
      `3. Coverage: visited ${visitedModules.size}/${Math.max(1, graph.modules.length)} modules` +
        (unvisitedModules.length ? ` (remaining: ${unvisitedModules.slice(0, 4).join(", ")})` : "") + ".",
      "4. Add or run a targeted test covering the task and the relevant call path."
    ].join("\n")
    : "Task: " + input.task + "\nSelect a workspace with readable source files before proposing changes.";
  await emit("propose_edit", await observeTool("propose_edit", { plan, files: readFiles }, graph, input.signal),
    "Use the architecture blueprint, search, source inspection and dependency results to outline the next steps.");
  return steps;
}
