import type {
  CodeGraph,
  CodeNode,
  PackedContextFile,
  PackedGraphContext,
  SymbolInfo
} from "@thought-tour/shared";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "where",
  "what", "which", "while", "how", "why", "does", "do", "are", "was", "were",
  "have", "has", "had", "not", "but", "can", "will", "about", "across", "file",
  "files", "code", "module", "modules", "step", "steps", "find", "show", "read"
]);

export interface PackGraphContextOptions {
  query: string;
  focusFiles?: readonly string[];
  focusSymbols?: readonly string[];
  budgetTokens?: number;
  maxFiles?: number;
  damping?: number;
  iterations?: number;
  /**
   * Enables IDF-saturated seeding, inverse-degree hub damping, barrel pass-through,
   * and type/test hub demotion (default true). Pass false for naive-PPR ablation.
   */
  hubDamping?: boolean;
}

/**
 * Deterministic token estimator weighting CJK glyphs higher than ASCII word fragments.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const nonCjk = text.length - cjk;
  return Math.max(1, Math.ceil(nonCjk / 3.8 + cjk * 1.35));
}

function tokenizeQuery(query: string): string[] {
  const normalized = query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[./\\:_\-(){}[\]<>'"`,;!?@#%^&*+=|~]+/g, " ")
    .toLowerCase();

  const tokens = new Set<string>();
  for (const part of normalized.split(/\s+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/[\u4e00-\u9fff]/.test(trimmed)) {
      if (trimmed.length >= 2) tokens.add(trimmed);
      for (let i = 0; i <= trimmed.length - 2; i++) {
        tokens.add(trimmed.slice(i, i + 2));
      }
      continue;
    }
    if (trimmed.length >= 2 && !STOP_WORDS.has(trimmed)) {
      tokens.add(trimmed);
    }
  }
  return [...tokens];
}

function formatSymbolLine(sym: SymbolInfo): string {
  const sig = (sym.signature || `${sym.kind} ${sym.name}`).replace(/\s+/g, " ").trim().slice(0, 140);
  const exp = sym.exported ? "export " : "";
  return `  - L${sym.startLine}-${sym.endLine} [${sym.kind}] ${exp}${sig}`;
}

function addTransition(
  adjacency: Map<string, Map<string, number>>,
  from: string,
  to: string,
  weight: number
): void {
  if (from === to || weight <= 0) return;
  let row = adjacency.get(from);
  if (!row) {
    row = new Map<string, number>();
    adjacency.set(from, row);
  }
  row.set(to, (row.get(to) ?? 0) + weight);
}

function scoreSymbolRelevance(
  symbol: SymbolInfo,
  queryTokens: readonly string[],
  focusSymbolSet: ReadonlySet<string>
): number {
  const lower = symbol.name.toLowerCase();
  const sigLower = (symbol.signature ?? "").toLowerCase();
  let score = symbol.exported ? 1.5 : 0.2;
  if (focusSymbolSet.has(lower)) score += 12;
  for (const tok of queryTokens) {
    if (lower === tok) score += 10;
    else if (tok.length >= 3 && (lower.includes(tok) || tok.includes(lower))) score += 4.5;
    else if (sigLower && sigLower.includes(tok)) score += 1.5;
  }
  return score;
}

function isTestFilePath(id: string): boolean {
  return /(?:^|\/)(?:__tests__\/|.*\.(?:test|spec)\.[a-z]+$)/i.test(id);
}

function isTypeOnlyHubNode(node: CodeNode): boolean {
  if (node.symbols.length < 8) return false;
  const typeCount = node.symbols.filter((s) => s.kind === "type" || s.kind === "interface").length;
  return typeCount / node.symbols.length >= 0.85;
}

function resolveBarrelTargets(
  graph: CodeGraph,
  nodeMap: ReadonlyMap<string, CodeNode>
): { barrelSet: Set<string>; barrelTargets: Map<string, string[]> } {
  const outgoingExports = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.kind !== "export") continue;
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
    const list = outgoingExports.get(edge.source) ?? [];
    if (!list.includes(edge.target)) list.push(edge.target);
    outgoingExports.set(edge.source, list);
  }

  const barrelSet = new Set<string>();
  for (const node of graph.nodes) {
    if (/^index\.[cm]?[jt]sx?$/i.test(node.label) && node.symbols.length <= 1 && outgoingExports.has(node.id)) {
      barrelSet.add(node.id);
    }
  }

  const barrelTargets = new Map<string, string[]>();
  for (const barrelId of barrelSet) {
    const resolved = new Set<string>();
    const queue = (outgoingExports.get(barrelId) ?? []).map((id) => ({ id, depth: 1 }));
    const seen = new Set<string>([barrelId]);
    while (queue.length > 0 && resolved.size < 8) {
      const { id, depth } = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (barrelSet.has(id) && depth < 2) {
        for (const next of outgoingExports.get(id) ?? []) {
          queue.push({ id: next, depth: depth + 1 });
        }
      } else {
        resolved.add(id);
      }
    }
    if (resolved.size > 0) {
      barrelTargets.set(barrelId, [...resolved].sort());
    }
  }

  return { barrelSet, barrelTargets };
}

function runPowerIteration(
  nodes: readonly CodeNode[],
  p: ReadonlyMap<string, number>,
  adjacency: ReadonlyMap<string, ReadonlyMap<string, number>>,
  damping: number,
  iterations: number
): Map<string, number> {
  const outTotals = new Map<string, number>();
  for (const [from, row] of adjacency.entries()) {
    let sum = 0;
    for (const weight of row.values()) sum += weight;
    if (sum > 0) outTotals.set(from, sum);
  }

  let ranks = new Map<string, number>(p);
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>();
    let danglingMass = 0;
    for (const node of nodes) {
      const id = node.id;
      const prob = ranks.get(id) ?? 0;
      if (!outTotals.has(id)) {
        danglingMass += prob;
      }
      next.set(id, (1 - damping) * (p.get(id) ?? 0));
    }

    if (danglingMass > 0) {
      for (const node of nodes) {
        const id = node.id;
        next.set(id, (next.get(id) ?? 0) + damping * danglingMass * (p.get(id) ?? 0));
      }
    }

    for (const [from, row] of adjacency.entries()) {
      const fromTotal = outTotals.get(from);
      if (!fromTotal) continue;
      const mass = damping * (ranks.get(from) ?? 0);
      if (mass <= 0) continue;
      for (const [to, weight] of row.entries()) {
        next.set(to, (next.get(to) ?? 0) + mass * (weight / fromTotal));
      }
    }

    ranks = next;
  }
  return ranks;
}

/**
 * Ranks repository files with Personalized PageRank over module imports and AST symbol call/type
 * edges, then packs matching file headers and symbol signatures within a strict token budget.
 */
export function packGraphContext(
  graph: CodeGraph,
  options: PackGraphContextOptions
): PackedGraphContext {
  const budgetTokens = Math.max(80, Math.min(24_000, Math.trunc(options.budgetTokens ?? 2200)));
  const maxFiles = Math.max(1, Math.min(40, Math.trunc(options.maxFiles ?? 12)));
  const useHubDamping = options.hubDamping !== false;
  const defaultDamping = useHubDamping ? 0.72 : 0.82;
  const damping = Math.max(0.1, Math.min(0.95, options.damping ?? defaultDamping));
  const iterations = Math.max(5, Math.min(60, Math.trunc(options.iterations ?? 25)));

  const nodes = graph.nodes;
  if (!nodes.length) {
    const emptyHeader = `# RepoMap Context (0/${budgetTokens} tokens)\nNo indexed files in code graph.`;
    return {
      query: options.query,
      budgetTokens,
      usedTokens: estimateTokens(emptyHeader),
      seedFiles: [],
      files: [],
      rendered: emptyHeader
    };
  }

  const nodeMap = new Map<string, CodeNode>(nodes.map((node) => [node.id, node]));
  const queryTokens = tokenizeQuery(options.query);
  const focusFileSet = new Set((options.focusFiles ?? []).filter((file) => nodeMap.has(file)));
  const focusSymbolSet = new Set(
    (options.focusSymbols ?? []).map((sym) => sym.trim().toLowerCase()).filter(Boolean)
  );

  const rawSeed = new Map<string, number>();
  const reasons = new Map<string, Set<string>>();
  let explicitSeedMass = 0;

  const addReason = (file: string, reason: string) => {
    let set = reasons.get(file);
    if (!set) {
      set = new Set<string>();
      reasons.set(file, set);
    }
    set.add(reason);
  };

  if (useHubDamping) {
    const tokenIdf = new Map<string, number>();
    for (const tok of queryTokens) {
      let df = 0;
      for (const node of nodes) {
        const pathLower = node.id.toLowerCase();
        const modLower = node.moduleId.toLowerCase();
        const hitPath = pathLower.includes(tok) || modLower.includes(tok);
        const hitSym =
          !hitPath &&
          node.symbols.some((sym) => {
            const symLower = sym.name.toLowerCase();
            return symLower === tok || (tok.length >= 3 && symLower.includes(tok));
          });
        if (hitPath || hitSym) df += 1;
      }
      tokenIdf.set(tok, Math.log(1 + nodes.length / (1 + df)));
    }

    // Keep explicit focus anchors scale-invariant against O(log N) lexical IDF growth as repo size increases.
    const anchorIdfScale = Math.max(1, Math.log(1 + nodes.length) / 4.2);
    for (const node of nodes) {
      let weight = 0;
      if (focusFileSet.has(node.id)) {
        weight += 7.5 * anchorIdfScale;
        addReason(node.id, "focus-file");
      }

      const matchedFocusSyms = new Set<string>();
      for (const sym of node.symbols) {
        const symLower = sym.name.toLowerCase();
        if (focusSymbolSet.has(symLower) && !matchedFocusSyms.has(symLower)) {
          matchedFocusSyms.add(symLower);
          weight += 4.5 * anchorIdfScale;
          addReason(node.id, `focus-symbol:${sym.name}`);
        }
      }

      const pathLower = node.id.toLowerCase();
      const modLower = node.moduleId.toLowerCase();
      const labelLower = node.label.toLowerCase();
      const stemLower = labelLower.replace(/\.[^.]+$/, "");

      for (const tok of queryTokens) {
        const idf = tokenIdf.get(tok) ?? 1;
        if (stemLower === tok || (tok.length >= 3 && labelLower.includes(tok))) {
          weight += 2.0 * idf;
          addReason(node.id, `path:${tok}`);
        } else if (pathLower.includes(tok)) {
          weight += 1.2 * idf;
          addReason(node.id, `path:${tok}`);
        } else if (modLower.includes(tok)) {
          weight += 0.45 * idf;
          addReason(node.id, `module:${tok}`);
        }

        let exactCount = 0;
        let partialCount = 0;
        let sigCount = 0;
        let bestSymName: string | undefined;
        let bestTier = 0;

        for (const sym of node.symbols) {
          const symLower = sym.name.toLowerCase();
          if (symLower === tok) {
            exactCount += 1;
            if (bestTier < 3) {
              bestTier = 3;
              bestSymName = sym.name;
            }
          } else if (
            tok.length >= 3 &&
            (symLower.includes(tok) || (symLower.length >= 4 && tok.includes(symLower)))
          ) {
            partialCount += 1;
            if (bestTier < 2) {
              bestTier = 2;
              bestSymName = sym.name;
            }
          } else if (sym.signature && sym.signature.toLowerCase().includes(tok)) {
            sigCount += 1;
          }
        }

        const totalHits = exactCount + partialCount + sigCount;
        if (totalHits > 0) {
          const base = exactCount > 0 ? 3.2 : partialCount > 0 ? 1.4 : 0.45;
          weight += base * (1 + 0.2 * Math.log2(1 + totalHits)) * idf;
          if (bestSymName) {
            addReason(node.id, `${exactCount > 0 ? "symbol" : "symbol~"}:${bestSymName}`);
          }
        }
      }

      if (weight > 0) explicitSeedMass += weight;
      rawSeed.set(node.id, weight);
    }
  } else {
    for (const node of nodes) {
      let weight = 0;
      if (focusFileSet.has(node.id)) {
        weight += 3.5;
        addReason(node.id, "focus-file");
      }

      const pathLower = node.id.toLowerCase();
      const modLower = node.moduleId.toLowerCase();
      for (const tok of queryTokens) {
        if (pathLower.includes(tok)) {
          weight += 1.6;
          addReason(node.id, `path:${tok}`);
        } else if (modLower.includes(tok)) {
          weight += 0.9;
          addReason(node.id, `module:${tok}`);
        }
      }

      for (const sym of node.symbols) {
        const symLower = sym.name.toLowerCase();
        if (focusSymbolSet.has(symLower)) {
          weight += 3.0;
          addReason(node.id, `focus-symbol:${sym.name}`);
        }
        for (const tok of queryTokens) {
          if (symLower === tok) {
            weight += 4.2;
            addReason(node.id, `symbol:${sym.name}`);
          } else if (
            tok.length >= 3 &&
            (symLower.includes(tok) || (symLower.length >= 4 && tok.includes(symLower)))
          ) {
            weight += 1.9;
            addReason(node.id, `symbol~${sym.name}`);
          } else if (sym.signature && sym.signature.toLowerCase().includes(tok)) {
            weight += 0.8;
          }
        }
      }

      if (weight > 0) {
        explicitSeedMass += weight;
        weight += 0.15 * node.pageRank;
      }
      rawSeed.set(node.id, weight);
    }
  }

  const p = new Map<string, number>();
  if (explicitSeedMass > 0) {
    let total = 0;
    const floor = useHubDamping ? (0.005 * explicitSeedMass) / nodes.length : 0;
    for (const [id, w] of rawSeed.entries()) {
      const base = useHubDamping
        ? w + floor
        : w + 0.02 * (nodeMap.get(id)?.pageRank ?? 0);
      p.set(id, base);
      total += base;
    }
    for (const [id, val] of p.entries()) {
      p.set(id, val / total);
    }
  } else {
    let total = 0;
    const uniformFloor = 1 / nodes.length;
    for (const node of nodes) {
      const base = Math.max(node.pageRank, uniformFloor * 0.5);
      p.set(node.id, base);
      total += base;
    }
    for (const [id, val] of p.entries()) {
      p.set(id, val / total);
    }
  }

  const seedFiles = [...rawSeed.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([id]) => id);

  const adjacency = new Map<string, Map<string, number>>();
  const { barrelSet, barrelTargets } = useHubDamping
    ? resolveBarrelTargets(graph, nodeMap)
    : { barrelSet: new Set<string>(), barrelTargets: new Map<string, string[]>() };

  if (useHubDamping) {
    const structuralInDeg = new Map<string, number>();
    for (const edge of graph.edges) {
      if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target) || edge.source === edge.target) continue;
      structuralInDeg.set(edge.target, (structuralInDeg.get(edge.target) ?? 0) + 1);
    }
    const symSources = new Map<string, Set<string>>();
    for (const symEdge of graph.symbolEdges ?? []) {
      if (symEdge.kind === "type") continue;
      if (!nodeMap.has(symEdge.sourceFile) || !nodeMap.has(symEdge.targetFile) || symEdge.sourceFile === symEdge.targetFile) {
        continue;
      }
      let set = symSources.get(symEdge.targetFile);
      if (!set) {
        set = new Set<string>();
        symSources.set(symEdge.targetFile, set);
      }
      set.add(symEdge.sourceFile);
    }
    for (const [target, sources] of symSources.entries()) {
      structuralInDeg.set(target, (structuralInDeg.get(target) ?? 0) + sources.size);
    }

    const hubFactor = (id: string) => 1 / Math.log2(2 + (structuralInDeg.get(id) ?? 0));
    const sameMod = (a: string, b: string) =>
      nodeMap.get(a)?.moduleId === nodeMap.get(b)?.moduleId ? 1.35 : 1.0;

    for (const edge of graph.edges) {
      if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
      const targets = barrelTargets.get(edge.target);
      if (targets?.length) {
        addTransition(adjacency, edge.source, edge.target, 0.15 * hubFactor(edge.target));
        addTransition(adjacency, edge.target, edge.source, 0.1 * hubFactor(edge.source));
        for (const resolved of targets) {
          if (resolved === edge.source) continue;
          const mult = sameMod(edge.source, resolved);
          addTransition(adjacency, edge.source, resolved, 0.85 * hubFactor(resolved) * mult);
          addTransition(adjacency, resolved, edge.source, 0.6 * hubFactor(edge.source) * mult);
        }
      } else {
        const mult = sameMod(edge.source, edge.target);
        addTransition(adjacency, edge.source, edge.target, 1.0 * hubFactor(edge.target) * mult);
        addTransition(adjacency, edge.target, edge.source, 0.75 * hubFactor(edge.source) * mult);
      }
    }

    for (const symEdge of graph.symbolEdges ?? []) {
      if (!nodeMap.has(symEdge.sourceFile) || !nodeMap.has(symEdge.targetFile)) continue;
      const mult = sameMod(symEdge.sourceFile, symEdge.targetFile);
      const baseFw = symEdge.kind === "call" ? 2.4 : symEdge.kind === "reference" ? 1.3 : 0.25;
      const baseBw = symEdge.kind === "call" ? 1.8 : symEdge.kind === "reference" ? 1.0 : 0.15;
      addTransition(adjacency, symEdge.sourceFile, symEdge.targetFile, baseFw * hubFactor(symEdge.targetFile) * mult);
      addTransition(adjacency, symEdge.targetFile, symEdge.sourceFile, baseBw * hubFactor(symEdge.sourceFile) * mult);
    }
  } else {
    for (const edge of graph.edges) {
      if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) continue;
      addTransition(adjacency, edge.source, edge.target, 1.0);
      addTransition(adjacency, edge.target, edge.source, 0.7);
    }
    for (const symEdge of graph.symbolEdges ?? []) {
      if (!nodeMap.has(symEdge.sourceFile) || !nodeMap.has(symEdge.targetFile)) continue;
      const forward = symEdge.kind === "call" ? 1.7 : 1.3;
      const backward = symEdge.kind === "call" ? 1.2 : 0.9;
      addTransition(adjacency, symEdge.sourceFile, symEdge.targetFile, forward);
      addTransition(adjacency, symEdge.targetFile, symEdge.sourceFile, backward);
    }
  }

  const ranks = runPowerIteration(nodes, p, adjacency, damping, iterations);

  const scoreMap = new Map<string, number>();
  if (useHubDamping) {
    let maxRank = 0;
    for (const val of ranks.values()) {
      if (val > maxRank) maxRank = val;
    }
    let maxSeed = 0;
    for (const val of p.values()) {
      if (val > maxSeed) maxSeed = val;
    }
    const queryWantsTypes = /\b(?:type|types|interface|interfaces|schema|schemas|contract|contracts|dto)\b/i.test(
      options.query
    );
    const queryWantsTests = /\b(?:test|tests|spec|eval|benchmark|mock|fixture)\b/i.test(options.query);

    for (const node of nodes) {
      const pprNorm = maxRank > 0 ? (ranks.get(node.id) ?? 0) / maxRank : 0;
      const seedNorm = explicitSeedMass > 0 && maxSeed > 0 ? (p.get(node.id) ?? 0) / maxSeed : 0;
      const focusBonus = focusFileSet.has(node.id) ? 0.42 : 0;
      let penalty = 1.0;
      if (!focusFileSet.has(node.id)) {
        if (barrelSet.has(node.id)) penalty *= 0.35;
        if (isTypeOnlyHubNode(node) && !queryWantsTypes) penalty *= 0.38;
        if (isTestFilePath(node.id) && !queryWantsTests) penalty *= 0.45;
      }
      scoreMap.set(node.id, (0.62 * pprNorm + 0.38 * seedNorm + focusBonus) * penalty);
    }
  } else {
    for (const node of nodes) {
      scoreMap.set(node.id, (ranks.get(node.id) ?? 0) + (rawSeed.get(node.id) ?? 0) * 0.04);
    }
  }

  const rankedNodes = [...nodes].sort((a, b) => {
    const scoreA = scoreMap.get(a.id) ?? 0;
    const scoreB = scoreMap.get(b.id) ?? 0;
    return scoreB - scoreA || (ranks.get(b.id) ?? 0) - (ranks.get(a.id) ?? 0) || a.id.localeCompare(b.id);
  });

  const safeQuery = options.query.replace(/\s+/g, " ").trim().slice(0, 100);
  const titlePrefix = `# RepoMap Context (query: "${safeQuery}", budget: ${budgetTokens} tokens)\n`;
  let runningTokens = estimateTokens(titlePrefix);
  const packedFiles: PackedContextFile[] = [];
  const renderedSections: string[] = [];

  for (const node of rankedNodes) {
    if (packedFiles.length >= maxFiles) break;
    if (runningTokens >= budgetTokens) break;

    const finalScore = Number((scoreMap.get(node.id) ?? 0).toFixed(4));
    const matchedReasons = [...(reasons.get(node.id) ?? [])];
    const reasonText = matchedReasons.length
      ? matchedReasons.slice(0, 3).join(", ")
      : node.isEntryPoint
        ? "entry-point"
        : "ppr-neighbor";

    const headerLine = `## ${node.id} [${node.moduleId}] (ppr=${finalScore}, ${reasonText})`;
    const headerTokens = estimateTokens(headerLine + "\n");
    if (runningTokens + headerTokens > budgetTokens) {
      if (packedFiles.length === 0) continue;
      break;
    }

    const sortedSymbols = [...node.symbols].sort(
      (a, b) =>
        scoreSymbolRelevance(b, queryTokens, focusSymbolSet) -
          scoreSymbolRelevance(a, queryTokens, focusSymbolSet) || a.startLine - b.startLine
    );

    const chosenSymbols: PackedContextFile["symbols"] = [];
    const sectionLines = [headerLine];
    let sectionTokens = headerTokens;

    for (const sym of sortedSymbols.slice(0, 12)) {
      const line = formatSymbolLine(sym);
      const lineTokens = estimateTokens(line + "\n");
      if (runningTokens + sectionTokens + lineTokens > budgetTokens) break;
      sectionTokens += lineTokens;
      sectionLines.push(line);
      chosenSymbols.push({
        name: sym.name,
        kind: sym.kind,
        startLine: sym.startLine,
        endLine: sym.endLine,
        signature: sym.signature
      });
    }

    runningTokens += sectionTokens;
    packedFiles.push({
      file: node.id,
      moduleId: node.moduleId,
      score: finalScore,
      reason: reasonText,
      tokenEstimate: sectionTokens,
      symbols: chosenSymbols
    });
    renderedSections.push(sectionLines.join("\n"));
  }

  const body = renderedSections.length
    ? renderedSections.join("\n")
    : "(budget too small for file entries)";
  const rendered = `${titlePrefix}${body}`;
  const usedTokens = estimateTokens(rendered);

  return {
    query: options.query,
    budgetTokens,
    usedTokens,
    seedFiles,
    files: packedFiles,
    rendered
  };
}
