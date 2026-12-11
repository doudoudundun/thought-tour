import type {
  CodeGraph,
  CodeNode,
  SymbolCallHierarchy,
  SymbolCallNode,
  SymbolInfo,
  SymbolReferenceEdge
} from "./types.js";

export interface CallHierarchyOptions {
  maxDepth?: number;
  maxChildrenPerNode?: number;
  maxTotalNodes?: number;
}

function symbolMatches(candidate: string | undefined, target: string): boolean {
  if (!candidate) return false;
  if (candidate === target) return true;
  const candTail = candidate.includes(".")
    ? candidate.slice(candidate.lastIndexOf(".") + 1)
    : candidate.includes("::")
      ? candidate.slice(candidate.lastIndexOf("::") + 2)
      : candidate;
  const targetTail = target.includes(".")
    ? target.slice(target.lastIndexOf(".") + 1)
    : target.includes("::")
      ? target.slice(target.lastIndexOf("::") + 2)
      : target;
  return candTail === targetTail && (candidate.endsWith("." + targetTail) || candidate.endsWith("::" + targetTail) || target.endsWith("." + candTail) || target.endsWith("::" + candTail));
}

function findSymbolDef(node: CodeNode | undefined, symbolName: string): SymbolInfo | undefined {
  if (!node) return undefined;
  return (
    node.symbols.find((s) => s.name === symbolName) ??
    node.symbols.find((s) => symbolMatches(s.name, symbolName))
  );
}

/**
 * Computes a cycle-safe, multi-hop incoming (callers) and outgoing (callees) call hierarchy
 * for a symbol directly from `CodeGraph.symbolEdges` and `CodeGraph.nodes`.
 */
export function computeCallHierarchy(
  graph: CodeGraph | null | undefined,
  file: string,
  symbol: string,
  options: CallHierarchyOptions = {}
): SymbolCallHierarchy {
  const maxDepth = Math.max(1, Math.min(5, options.maxDepth ?? 3));
  const maxChildrenPerNode = Math.max(1, Math.min(40, options.maxChildrenPerNode ?? 16));
  const maxTotalNodes = Math.max(8, Math.min(200, options.maxTotalNodes ?? 80));

  const trimmedSymbol = symbol.trim();
  const nodeByFile = new Map<string, CodeNode>();
  for (const n of graph?.nodes ?? []) {
    nodeByFile.set(n.id, n);
  }
  const targetNode = nodeByFile.get(file);
  const targetDef = findSymbolDef(targetNode, trimmedSymbol);
  const canonicalTargetSymbol = targetDef?.name ?? trimmedSymbol;

  if (!graph || !trimmedSymbol) {
    return {
      target: {
        file,
        symbol: canonicalTargetSymbol,
        ...(targetDef
          ? {
              symbolKind: targetDef.kind,
              startLine: targetDef.startLine,
              endLine: targetDef.endLine,
              signature: targetDef.signature
            }
          : {})
      },
      incoming: [],
      outgoing: [],
      totalIncoming: 0,
      totalOutgoing: 0
    };
  }

  const edges = graph.symbolEdges ?? [];
  const incomingByFile = new Map<string, SymbolReferenceEdge[]>();
  const outgoingByFile = new Map<string, SymbolReferenceEdge[]>();
  for (const edge of edges) {
    const inc = incomingByFile.get(edge.targetFile);
    if (inc) inc.push(edge);
    else incomingByFile.set(edge.targetFile, [edge]);

    const out = outgoingByFile.get(edge.sourceFile);
    if (out) out.push(edge);
    else outgoingByFile.set(edge.sourceFile, [edge]);
  }

  let budget = maxTotalNodes;
  let truncated = false;

  const edgePriority = (kind: SymbolReferenceEdge["kind"]): number =>
    kind === "call" ? 0 : kind === "reference" ? 1 : 2;

  const buildIncoming = (
    curFile: string,
    curSym: string,
    depth: number,
    ancestors: Set<string>
  ): SymbolCallNode[] => {
    if (depth > maxDepth || budget <= 0) return [];
    const fileEdges = incomingByFile.get(curFile) ?? [];
    const matched = fileEdges
      .filter((e) => symbolMatches(e.targetSymbol, curSym))
      .sort(
        (a, b) =>
          edgePriority(a.kind) - edgePriority(b.kind) ||
          a.sourceFile.localeCompare(b.sourceFile) ||
          a.line - b.line
      );

    const seen = new Set<string>();
    const result: SymbolCallNode[] = [];

    for (const edge of matched) {
      const callerSym = edge.sourceSymbol?.trim() || "(top-level)";
      const dedupeKey = `${edge.sourceFile}::${callerSym}::${edge.line}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (result.length >= maxChildrenPerNode || budget <= 0) {
        truncated = true;
        break;
      }
      budget -= 1;

      const callerDef = edge.sourceSymbol
        ? findSymbolDef(nodeByFile.get(edge.sourceFile), edge.sourceSymbol)
        : undefined;
      const cycleKey = `${edge.sourceFile}::${callerDef?.name ?? callerSym}`;
      let children: SymbolCallNode[] | undefined;
      if (
        depth < maxDepth &&
        edge.sourceSymbol &&
        !ancestors.has(cycleKey) &&
        budget > 0
      ) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(cycleKey);
        const nested = buildIncoming(
          edge.sourceFile,
          callerDef?.name ?? edge.sourceSymbol,
          depth + 1,
          nextAncestors
        );
        if (nested.length > 0) children = nested;
      }

      result.push({
        file: edge.sourceFile,
        symbol: callerDef?.name ?? callerSym,
        ...(callerDef?.kind ? { symbolKind: callerDef.kind } : {}),
        line: edge.line,
        ...(callerDef?.endLine ? { endLine: callerDef.endLine } : {}),
        ...(callerDef?.signature ? { signature: callerDef.signature } : {}),
        edgeKind: edge.kind,
        ...(children ? { children } : {})
      });
    }
    return result;
  };

  const buildOutgoing = (
    curFile: string,
    curSym: string,
    depth: number,
    ancestors: Set<string>
  ): SymbolCallNode[] => {
    if (depth > maxDepth || budget <= 0) return [];
    const fileEdges = outgoingByFile.get(curFile) ?? [];
    const matched = fileEdges
      .filter((e) => symbolMatches(e.sourceSymbol, curSym))
      .sort(
        (a, b) =>
          edgePriority(a.kind) - edgePriority(b.kind) ||
          a.line - b.line ||
          a.targetFile.localeCompare(b.targetFile)
      );

    const seen = new Set<string>();
    const result: SymbolCallNode[] = [];

    for (const edge of matched) {
      const calleeDef = findSymbolDef(nodeByFile.get(edge.targetFile), edge.targetSymbol);
      const calleeSym = calleeDef?.name ?? edge.targetSymbol;
      const dedupeKey = `${edge.targetFile}::${calleeSym}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      if (result.length >= maxChildrenPerNode || budget <= 0) {
        truncated = true;
        break;
      }
      budget -= 1;

      const cycleKey = `${edge.targetFile}::${calleeSym}`;
      let children: SymbolCallNode[] | undefined;
      if (depth < maxDepth && !ancestors.has(cycleKey) && budget > 0) {
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(cycleKey);
        const nested = buildOutgoing(edge.targetFile, calleeSym, depth + 1, nextAncestors);
        if (nested.length > 0) children = nested;
      }

      result.push({
        file: edge.targetFile,
        symbol: calleeSym,
        ...(calleeDef?.kind ? { symbolKind: calleeDef.kind } : {}),
        line: calleeDef?.startLine ?? edge.line,
        ...(calleeDef?.endLine ? { endLine: calleeDef.endLine } : {}),
        ...(calleeDef?.signature ? { signature: calleeDef.signature } : {}),
        edgeKind: edge.kind,
        ...(children ? { children } : {})
      });
    }
    return result;
  };

  const rootKey = `${file}::${canonicalTargetSymbol}`;
  const incoming = buildIncoming(file, canonicalTargetSymbol, 1, new Set([rootKey]));
  const outgoing = buildOutgoing(file, canonicalTargetSymbol, 1, new Set([rootKey]));

  const countNodes = (items: readonly SymbolCallNode[]): number =>
    items.reduce((sum, item) => sum + 1 + (item.children ? countNodes(item.children) : 0), 0);

  return {
    target: {
      file,
      symbol: canonicalTargetSymbol,
      ...(targetDef
        ? {
            symbolKind: targetDef.kind,
            startLine: targetDef.startLine,
            endLine: targetDef.endLine,
            signature: targetDef.signature
          }
        : {})
    },
    incoming,
    outgoing,
    totalIncoming: countNodes(incoming),
    totalOutgoing: countNodes(outgoing),
    ...(truncated ? { truncated: true } : {})
  };
}
