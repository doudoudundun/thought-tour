import { basename } from "node:path";
import {
  cleanReasoningText,
  isMetaOnlyDiscardedHypothesis,
  stripInternalToolNotices,
  type NarratorInput,
  type NarratorNextStepContext,
  type NarratorPriorStepContext,
  type NarratorRelatedSymbolDef,
  type NarratorSymbolRef
} from "@thought-tour/narrator";
import {
  isNoisePath,
  type CodeGraph,
  type FocusRange,
  type RepoMemoryEntry,
  type SymbolInfo,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

const GENERIC_OUTSIDE_SYMBOLS = new Set([
  "__init__", "__str__", "__repr__", "__enter__", "__exit__",
  "run", "get", "set", "put", "pop", "add", "read", "write", "open", "close",
  "sleep", "init", "main", "start", "stop", "load", "save", "parse", "format",
  "render", "update", "clear", "reset", "check", "test", "probe", "query"
]);

function pickPreferredStepFileForLink(step: TourStep): string | undefined {
  // Directory/module scans (glob) represent a folder/repo overview rather than a single-file read target.
  if (step.actionKind === "glob") return undefined;
  if (step.actionKind === "grep") {
    const coreHit = (step.searchHits ?? []).find((h) => h.file && !isNoisePath(h.file));
    if (coreHit?.file) return coreHit.file;
    const coreTarget = step.targetFiles.find((f) => f && !isNoisePath(f));
    if (coreTarget) return coreTarget;
  }
  return step.primaryFile;
}

const GENERIC_FILE_STEMS = new Set([
  "index", "__init__", "main", "app", "server", "client", "utils", "util",
  "helpers", "helper", "types", "type", "common", "base", "core", "mod", "lib"
]);

function stringArgFromRecord(args: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function areParallelTurnSteps(a?: TourStep, b?: TourStep): boolean {
  if (!a || !b) return false;
  const ra = (a.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  const rb = (b.rawReasoning ?? "").replace(/\s+/g, " ").trim();
  return ra.length >= 20 && ra === rb;
}

/**
 * Deterministically extract concrete code/hit lines from `step` that point directly to `next`,
 * giving both heuristic and LLM narrators hard evidence for how `step` guides into `next`.
 */
function extractBridgeClues(
  step: TourStep,
  next: TourStep,
  preferredNextFile?: string
): string[] {
  const clues: string[] = [];
  const nextQuery = stringArgFromRecord(next.toolArgs, "name", "symbol", "pattern", "query");
  const nextPathArg = stringArgFromRecord(next.toolArgs, "path", "module");
  const nextSym = next.focusRange?.symbolName;
  const cleanPreview = stripInternalToolNotices(step.toolOutputPreview);

  if (step.actionKind === "read" && cleanPreview) {
    const terms: string[] = [];
    const addTerm = (term?: string) => {
      if (!term) return;
      const clean = term.trim();
      if (clean.length < 3 || terms.includes(clean)) return;
      terms.push(clean);
    };
    addTerm(nextQuery);
    addTerm(nextSym);
    if (preferredNextFile && preferredNextFile !== step.primaryFile) {
      const base = basename(preferredNextFile);
      const stem = base.replace(/\.[^.]+$/, "");
      const dotted = preferredNextFile.replace(/\.[^.]+$/, "").replace(/\//g, ".");
      if (dotted.includes(".")) addTerm(dotted);
      addTerm(base);
      if (!GENERIC_FILE_STEMS.has(stem.toLowerCase())) addTerm(stem);
    }
    if (terms.length > 0) {
      const scored: Array<{ score: number; text: string; lineOrder: number }> = [];
      const lines = cleanPreview.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw || /^\/\/\s*Symbol:/i.test(raw)) continue;
        const lineMatch = /^(\d+):\s?(.*)$/.exec(raw);
        const lineNo = lineMatch ? Number(lineMatch[1]) : undefined;
        const code = (lineMatch ? lineMatch[2] : raw).trim();
        if (!code || code.length < 4) continue;
        const matched = terms.some((t) =>
          t.includes(".") || t.includes("/") ? code.includes(t) : containsIdentifier(code, t)
        );
        if (!matched) continue;
        const isComment = code.startsWith("#") || code.startsWith("//") || code.startsWith("*") || code.startsWith('"""');
        const isImportOrDispatch =
          /\b(?:import|from|require|return|new|await)\b|\([A-Za-z0-9_*,=\s]*\)/.test(code);
        const score = (isComment ? 1 : 4) + (isImportOrDispatch ? 3 : 0);
        const clipped = code.length > 120 ? `${code.slice(0, 117)}...` : code;
        scored.push({
          score,
          text: lineNo !== undefined ? `L${lineNo}: ${clipped}` : clipped,
          lineOrder: i
        });
      }
      scored.sort((a, b) => b.score - a.score || a.lineOrder - b.lineOrder);
      for (const item of scored.slice(0, 3)) {
        if (!clues.includes(item.text)) clues.push(item.text);
      }
    }
  } else if (step.actionKind === "grep") {
    const hits = step.searchHits ?? [];
    if (hits.length > 0) {
      const coreHits = hits.filter((h) => h.file && !isNoisePath(h.file));
      const noiseHits = hits.filter((h) => h.file && isNoisePath(h.file));
      const matchingNext = coreHits.filter(
        (h) =>
          (preferredNextFile && h.file === preferredNextFile) ||
          (nextPathArg && (h.file === nextPathArg || h.file.startsWith(`${nextPathArg.replace(/\/$/, "")}/`))) ||
          (nextQuery && h.preview && containsIdentifier(h.preview, nextQuery))
      );
      const highlightHits = (matchingNext.length > 0 ? matchingNext : coreHits).slice(0, 2);
      for (const h of highlightHits) {
        const cleanedPreview = (h.preview ?? "")
          .replace(/\[ppr=[\d.]+\]\s*/gi, "")
          .replace(/\((?:focus-file,\s*)?(?:path:[^)]+)\)\s*/gi, "")
          .replace(/\s+/g, " ")
          .replace(/,\s*$/, "")
          .trim();
        const previewPart = cleanedPreview ? ` (${cleanedPreview.slice(0, 72)})` : "";
        clues.push(`${h.file}:${h.line}${previewPart}`);
      }
      if (noiseHits.length > 0 && coreHits.length > 0) {
        clues.push(`排噪排除 ${noiseHits.length} 处外围/测试命中`);
      }
    }
  } else if (step.actionKind === "glob" && cleanPreview) {
    if (preferredNextFile && cleanPreview.includes(preferredNextFile)) {
      clues.push(`目录扫描发现目标 ${preferredNextFile}`);
    } else if (nextPathArg && cleanPreview.includes(nextPathArg)) {
      clues.push(`概览/目录结果锁定后续展开范围 ${nextPathArg}`);
    }
  }

  return clues.slice(0, 3);
}

function containsIdentifier(text: string, name: string): boolean {
  if (name.length < 2) return false;
  const isIdentChar = /[A-Za-z0-9_$]/;
  for (let index = text.indexOf(name); index !== -1; index = text.indexOf(name, index + 1)) {
    if (!isIdentChar.test(text.charAt(index - 1)) && !isIdentChar.test(text.charAt(index + name.length))) {
      return true;
    }
  }
  return false;
}

function overlapsRange(symbol: SymbolInfo, range: FocusRange): boolean {
  return symbol.endLine >= range.startLine && symbol.startLine <= range.endLine;
}

function narratorSymbolRef({ name, kind, startLine, endLine, exported }: SymbolInfo): NarratorSymbolRef {
  return { name, kind, startLine, endLine, exported };
}

/**
 * Look up definitions in CodeGraph for project-specific classes/helpers referenced in the active step's
 * code excerpt so the Narrator LLM can ground brief inline explanations (e.g. `EventBus`, `AdbRunner`).
 */
function extractRelatedSymbolDefs(
  step: TourStep,
  graph: CodeGraph | null
): NarratorRelatedSymbolDef[] | undefined {
  if (!graph || !step.toolOutputPreview?.trim()) return undefined;
  if (step.actionKind !== "read" && step.actionKind !== "deps" && step.actionKind !== "edit") {
    return undefined;
  }
  const cleanPreview = stripInternalToolNotices(step.toolOutputPreview);
  if (!cleanPreview) return undefined;

  // Collect candidate project-specific identifiers referenced in the excerpt (PascalCase or snake_case >= 4 chars).
  const referenced = new Set<string>();
  const localDefNames = new Set<string>(
    (step.primaryFile
      ? graph.nodes.find((n) => n.id === step.primaryFile)?.symbols.map((s) => s.name)
      : undefined) ?? []
  );
  for (const match of cleanPreview.matchAll(/\b([A-Z][A-Za-z0-9_]{2,48}|[a-z][a-z0-9]*_[a-z0-9_]{2,44})\b/g)) {
    const token = match[1];
    if (localDefNames.has(token) || GENERIC_OUTSIDE_SYMBOLS.has(token)) continue;
    referenced.add(token);
  }
  if (referenced.size === 0) return undefined;

  // Prioritize direct upstream imported files of `step.primaryFile`, then other non-noise core files.
  const upstreamFiles = new Set<string>();
  if (step.primaryFile) {
    for (const edge of graph.edges) {
      if (edge.source === step.primaryFile) upstreamFiles.add(edge.target);
    }
  }

  const bestByName = new Map<string, { score: number; def: NarratorRelatedSymbolDef }>();
  for (const graphNode of graph.nodes) {
    if (graphNode.id === step.primaryFile) continue;
    if (isNoisePath(graphNode.id)) continue;
    const isUpstream = upstreamFiles.has(graphNode.id);
    for (const sym of graphNode.symbols) {
      if (!referenced.has(sym.name)) continue;
      const kindBonus = sym.kind === "class" || sym.kind === "interface" ? 4 : sym.exported ? 2 : 0;
      const score = (isUpstream ? 10 : 0) + kindBonus;
      const existing = bestByName.get(sym.name);
      if (!existing || score > existing.score) {
        bestByName.set(sym.name, {
          score,
          def: {
            name: sym.name,
            kind: sym.kind,
            file: graphNode.id,
            startLine: sym.startLine,
            ...(sym.signature ? { signature: sym.signature.slice(0, 120) } : {})
          }
        });
      }
    }
  }

  const out = [...bestByName.values()]
    .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name))
    .slice(0, 12)
    .map((entry) => entry.def);
  return out.length ? out : undefined;
}

export interface BuildNarratorInputParams {
  session: TourSession;
  step: TourStep;
  graph: CodeGraph | null;
  language: "zh" | "en";
  skillInstructions?: string;
  repoMemories?: readonly RepoMemoryEntry[];
}

/**
 * Assembles contextual symbols, AST next-step call edges, prior step findings,
 * and active dossier stage state for NarratorEngine synthesis.
 */
export function buildNarratorInput({
  session,
  step,
  graph,
  language,
  skillInstructions,
  repoMemories
}: BuildNarratorInputParams): NarratorInput {
  const node = step.primaryFile ? graph?.nodes.find((entry) => entry.id === step.primaryFile) : undefined;
  const { focusRange } = step;
  let definedSymbols: NarratorSymbolRef[] | undefined;
  if (node) {
    const exported = node.symbols.filter((symbol) => symbol.exported);
    definedSymbols = (focusRange
      ? node.symbols.filter((symbol) => overlapsRange(symbol, focusRange))
      : exported.length
        ? exported
        : node.symbols
    ).map(narratorSymbolRef);
  }

  const next = session.steps[step.index + 1];
  const nextStepIsNewTurn = Boolean(
    next &&
      typeof step.turnIndex === "number" &&
      typeof next.turnIndex === "number" &&
      step.turnIndex > 0 &&
      next.turnIndex > 0 &&
      next.turnIndex !== step.turnIndex
  );
  let nextStepContext: NarratorNextStepContext | undefined;
  if (next) {
    const preferredNextFile = pickPreferredStepFileForLink(next);
    if (nextStepIsNewTurn) {
      nextStepContext = {
        stepIndex: next.index,
        actionKind: next.actionKind,
        toolName: next.toolName,
        ...(next.toolArgs ? { toolArgs: next.toolArgs } : {}),
        toolSummary: next.toolSummary,
        primaryFile: preferredNextFile,
        focusRange: next.focusRange,
        usedSymbolsFromCurrentRange: [],
        referencedSymbolsOutsideRange: [],
        isNewTurnStart: true,
        nextTurnIndex: next.turnIndex,
        ...(next.turnPrompt ? { nextTurnPrompt: next.turnPrompt } : {})
      };
    } else {
    const isParallelNext = areParallelTurnSteps(step, next);
    const haystack = [
      next.toolOutputPreview,
      next.toolSummary,
      next.toolArgs ? JSON.stringify(next.toolArgs) : "",
      ...(next.searchHits ?? []).map((hit) => hit.preview ?? ""),
      isParallelNext ? "" : cleanReasoningText(next.rawReasoning, 500) ?? ""
    ]
      .filter(Boolean)
      .join("\n");
    const matched =
      node?.symbols
        .filter((symbol) => containsIdentifier(haystack, symbol.name))
        .sort((a, b) => a.startLine - b.startLine) ?? [];
    const usedSymbolsFromCurrentRange: NarratorSymbolRef[] = [];
    const referencedSymbolsOutsideRange: NarratorSymbolRef[] = [];
    const seenSymKeys = new Set<string>();
    const pushSymRef = (symbol: SymbolInfo, _fromAstEdge = false) => {
      const key = `${symbol.name}:${symbol.startLine}`;
      if (seenSymKeys.has(key)) return;
      const inRange = !focusRange || overlapsRange(symbol, focusRange);
      if (!inRange && GENERIC_OUTSIDE_SYMBOLS.has(symbol.name)) return;
      seenSymKeys.add(key);
      const refs = inRange ? usedSymbolsFromCurrentRange : referencedSymbolsOutsideRange;
      refs.push(narratorSymbolRef(symbol));
    };
    if (step.actionKind === "read" && next.actionKind !== "glob") {
      for (const symbol of matched) pushSymRef(symbol);
    }

    let symbolCallEdges: string[] | undefined;
    if (step.primaryFile && preferredNextFile && graph?.symbolEdges?.length) {
      const astEdges = graph.symbolEdges.filter(
        (edge) =>
          (edge.sourceFile === preferredNextFile && edge.targetFile === step.primaryFile) ||
          (edge.sourceFile === step.primaryFile && edge.targetFile === preferredNextFile)
      );
      if (astEdges.length) {
        symbolCallEdges = astEdges
          .slice(0, 6)
          .map(
            (edge) =>
              `${edge.sourceSymbol || basename(edge.sourceFile)} -[${edge.kind}]-> ${edge.targetSymbol} (L${edge.line})`
          );
        if (step.actionKind === "read" && next.actionKind !== "glob") {
          for (const edge of astEdges) {
            if (edge.targetFile !== step.primaryFile) continue;
            const targetSym = node?.symbols.find((s) => s.name === edge.targetSymbol);
            if (targetSym) pushSymRef(targetSym, true);
          }
        }
      }
    }

    const nextNode = preferredNextFile
      ? graph?.nodes.find((entry) => entry.id === preferredNextFile)
      : undefined;
    const bridgeClues = extractBridgeClues(step, next, preferredNextFile);
    const nextReasoningHint = !isParallelNext ? cleanReasoningText(next.rawReasoning, 240) : undefined;

    nextStepContext = {
      stepIndex: next.index,
      actionKind: next.actionKind,
      toolName: next.toolName,
      ...(next.toolArgs ? { toolArgs: next.toolArgs } : {}),
      toolSummary: next.toolSummary,
      primaryFile: preferredNextFile,
      focusRange: next.focusRange,
      usedSymbolsFromCurrentRange,
      referencedSymbolsOutsideRange,
      ...(symbolCallEdges?.length ? { symbolCallEdges } : {}),
      ...(bridgeClues.length ? { bridgeClues } : {}),
      ...(isParallelNext ? { isParallelWithCurrent: true } : {}),
      ...(nextReasoningHint ? { nextReasoningHint } : {}),
      ...(nextNode?.lineCount ? { targetFileLineCount: nextNode.lineCount } : {}),
      previewExcerpt: next.toolOutputPreview?.slice(0, 900)
    };
    }
  }

  const currentPhase = session.dossier?.phases.find(
    (phase) => step.index >= phase.startStep && step.index <= phase.endStep
  );
  const matchingMemories = repoMemories?.length
    ? repoMemories
        .filter((m) => {
          if (!step.primaryFile) return false;
          if (m.anchors.some((a) => a.file === step.primaryFile || step.targetFiles.includes(a.file))) {
            return true;
          }
          return Boolean(node?.moduleId && m.moduleId === node.moduleId);
        })
        .slice(0, 4)
        .map((m) => `[${m.kind}] ${m.claim}`)
    : undefined;

  const prev = step.index > 0 ? session.steps[step.index - 1] : undefined;
  const isNewTurnStart = Boolean(
    prev &&
      typeof step.turnIndex === "number" &&
      typeof prev.turnIndex === "number" &&
      step.turnIndex > 0 &&
      prev.turnIndex > 0 &&
      step.turnIndex !== prev.turnIndex
  );
  let priorStep: NarratorPriorStepContext | undefined;
  if (prev) {
    const prevNode = prev.primaryFile ? graph?.nodes.find((entry) => entry.id === prev.primaryFile) : undefined;
    const prevTopFiles: string[] = [];
    const seenPrevFiles = new Set<string>();
    const addPrevFile = (file?: string) => {
      if (!file || seenPrevFiles.has(file) || prevTopFiles.length >= 6) return;
      seenPrevFiles.add(file);
      prevTopFiles.push(file);
    };
    for (const hit of prev.searchHits ?? []) addPrevFile(hit.file);
    addPrevFile(prev.primaryFile);
    for (const file of prev.targetFiles) addPrevFile(file);

    const prevTopSymbols = prevNode
      ? (prev.focusRange
          ? prevNode.symbols.filter((sym) => overlapsRange(sym, prev.focusRange!))
          : prevNode.symbols.filter((sym) => sym.exported)
        )
          .slice(0, 4)
          .map((sym) => sym.name)
      : undefined;

    const prevDiscarded =
      prev.narrator.discardedHypothesis && !isMetaOnlyDiscardedHypothesis(prev.narrator.discardedHypothesis)
        ? prev.narrator.discardedHypothesis.trim().slice(0, 160)
        : undefined;
    const isParallelPrev = !isNewTurnStart && areParallelTurnSteps(prev, step);

    priorStep = {
      stepIndex: prev.index,
      actionKind: prev.actionKind,
      toolName: prev.toolName,
      toolArgs: prev.toolArgs,
      toolSummary: prev.toolSummary,
      primaryFile: pickPreferredStepFileForLink(prev),
      focusRange: prev.focusRange,
      ...(prevTopFiles.length ? { topFiles: prevTopFiles } : {}),
      ...(prevTopSymbols?.length ? { topSymbols: prevTopSymbols } : {}),
      whatFound: stripInternalToolNotices(prev.narrator.whatFound).slice(0, 180) || undefined,
      ...(prevDiscarded ? { discardedHypothesis: prevDiscarded } : {}),
      ...(isParallelPrev ? { isParallelWithCurrent: true } : {}),
      ...(isNewTurnStart ? { isFromPreviousTurn: true } : {}),
      ...(prev.turnIndex ? { turnIndex: prev.turnIndex } : {})
    };
  }

  const relatedSymbolDefs = extractRelatedSymbolDefs(step, graph);
  const { editDiff, commandVerification, delegation, ...stepDetails } = step;

  return {
    ...stepDetails,
    ...(editDiff ? { editDiff } : {}),
    ...(commandVerification ? { commandVerification } : {}),
    ...(delegation ? { delegation } : {}),
    task: step.turnPrompt || session.task,
    stepIndex: step.index,
    ...(step.turnIndex ? { turnIndex: step.turnIndex } : {}),
    ...(step.turnPrompt ? { turnPrompt: step.turnPrompt } : {}),
    ...(isNewTurnStart ? { isNewTurnStart: true } : {}),
    graph,
    language,
    definedSymbols,
    ...(relatedSymbolDefs?.length ? { relatedSymbolDefs } : {}),
    ...(node?.lineCount ? { primaryFileLineCount: node.lineCount } : {}),
    ...(priorStep ? { priorStep } : {}),
    nextStepContext,
    ...(matchingMemories?.length ? { repoMemories: matchingMemories } : {}),
    priorStepSummaries: session.steps.slice(Math.max(0, step.index - 4), step.index).map((entry) => {
      const found = stripInternalToolNotices(
        entry.narrator.whatFound ||
        entry.toolOutputPreview?.replace(/\s+/g, " ") ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
      const discarded =
        entry.narrator.discardedHypothesis && !isMetaOnlyDiscardedHypothesis(entry.narrator.discardedHypothesis)
          ? entry.narrator.discardedHypothesis.replace(/\s+/g, " ").trim().slice(0, 110)
          : "";
      const target = entry.primaryFile ? ` (${entry.primaryFile})` : "";
      return `#${entry.index + 1} ${entry.toolSummary}${target}${found ? ` => 得到：${found}` : ""}${discarded ? ` | 排除：${discarded}` : ""}`;
    }),
    skillInstructions,
    dossier: session.dossier && {
      goal: session.dossier.goal,
      summary: session.dossier.summary,
      ...(currentPhase
        ? {
            currentPhase: {
              title: currentPhase.title,
              startStep: currentPhase.startStep,
              endStep: currentPhase.endStep,
              summary: currentPhase.summary
            }
          }
        : {}),
      ...(session.dossier.subGoals?.length
        ? { subGoals: session.dossier.subGoals.slice(0, 6).map(({ title, status }) => ({ title, status })) }
        : {}),
      ...(session.dossier.hypotheses?.length
        ? {
            openHypotheses: session.dossier.hypotheses
              .filter((h) => h.status !== "confirmed")
              .slice(0, 4)
              .map((h) => `[${h.status}] ${h.claim}`)
          }
        : {}),
      ...(session.dossier.coverageGaps?.length
        ? { coverageGaps: session.dossier.coverageGaps.slice(0, 4).map((g) => g.area) }
        : {})
    }
  };
}

export interface NarrationPumpHost {
  isAlive(): boolean;
  getSelectedIndex(): number;
  canNarrateStep(index: number): boolean;
  narrateStep(index: number, signal: AbortSignal): Promise<void>;
  /** Optional: allow packing 2-3 contiguous non-VIP steps into one batched LLM call. */
  canBatchStep?(index: number): boolean;
  narrateBatch?(indices: number[], signal: AbortSignal): Promise<void>;
}

export class GlobalNarrationSlotPool {
  private active = 0;
  private readonly listeners: Array<() => void> = [];
  private cursor = 0;

  constructor(readonly limit: number) {}

  tryAcquire(): boolean {
    if (this.active >= this.limit) return false;
    this.active += 1;
    return true;
  }

  release(preferAfter?: () => void): void {
    if (this.active <= 0) return;
    this.active -= 1;
    const count = this.listeners.length;
    if (count === 0) return;
    const preferIdx = preferAfter ? this.listeners.indexOf(preferAfter) : -1;
    const start = preferIdx >= 0 ? (preferIdx + 1) % count : this.cursor % count;
    // Rotate listener start index on each release to guarantee round-robin fairness across windows.
    this.cursor = (start + 1) % count;
    const ordered = [...this.listeners.slice(start), ...this.listeners.slice(0, start)];
    for (const listener of ordered) {
      if (this.active >= this.limit) break;
      listener();
    }
  }

  onAvailable(listener: () => void): () => void {
    if (!this.listeners.includes(listener)) {
      this.listeners.push(listener);
    }
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) {
        this.listeners.splice(idx, 1);
        this.cursor = this.listeners.length > 0 ? this.cursor % this.listeners.length : 0;
      }
    };
  }
}

/**
 * Coordinates windowed & concurrency-bounded background LLM step narrations,
 * supporting VIP preemption for the step the user just clicked and optional
 * multi-step batch packing for background throughput.
 */
export class NarrationScheduler {
  private abortController = new AbortController();
  private readonly pending = new Set<number>();
  private readonly vipQueue: number[] = [];
  private readonly active = new Set<number>();
  private activeSlots = 0;
  private lastHost?: NarrationPumpHost;
  private poolListener?: () => void;
  private unsubPool?: () => void;

  constructor(
    private readonly concurrency: number,
    private readonly sharedPool?: GlobalNarrationSlotPool
  ) {
    if (sharedPool) {
      const listener = () => {
        if (!this.abortController.signal.aborted && this.pending.size && this.lastHost?.isAlive()) {
          this.pump(this.lastHost);
        }
      };
      this.poolListener = listener;
      this.unsubPool = sharedPool.onAvailable(listener);
    }
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  cancel(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.pending.clear();
    this.vipQueue.length = 0;
    this.active.clear();
    this.activeSlots = 0;
  }

  dispose(): void {
    this.cancel();
    this.unsubPool?.();
    this.unsubPool = undefined;
    this.lastHost = undefined;
  }

  queue(index: number, canQueue: (stepIndex: number) => boolean): boolean {
    if (!canQueue(index) || this.active.has(index) || this.pending.has(index)) return false;
    this.pending.add(index);
    return true;
  }

  /** Preempt background batch work so the user's clicked step grabs the very next slot. */
  prioritize(index: number, canQueue: (stepIndex: number) => boolean): boolean {
    if (index < 0 || !canQueue(index) || this.active.has(index)) return false;
    this.pending.add(index);
    const existingPos = this.vipQueue.indexOf(index);
    if (existingPos >= 0) this.vipQueue.splice(existingPos, 1);
    this.vipQueue.unshift(index);
    return true;
  }

  queueWindow(
    center: number,
    totalSteps: number,
    canQueue: (stepIndex: number) => boolean,
    maxCount = 5
  ): void {
    if (!totalSteps) return;
    const c = Math.max(0, Math.min(center, totalSteps - 1));
    const order = [c, c + 1, c + 2, c - 1, c + 3, c + 4, c - 2];
    let queued = 0;
    for (const idx of order) {
      if (idx < 0 || idx >= totalSteps || queued >= maxCount) continue;
      if (this.queue(idx, canQueue)) queued += 1;
    }
  }

  prefetch(selectedIndex: number, canQueue: (stepIndex: number) => boolean, host: NarrationPumpHost): void {
    if (selectedIndex >= 0) {
      this.prioritize(selectedIndex, canQueue);
      this.queue(selectedIndex + 1, canQueue);
    }
    this.pump(host);
  }

  pump(host: NarrationPumpHost): void {
    this.lastHost = host;
    if (!host.isAlive()) return;
    const signal = this.abortController.signal;
    const acquireSharedSlot = (): (() => void) | null => {
      if (!this.sharedPool) return () => {};
      if (!this.sharedPool.tryAcquire()) return null;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.sharedPool?.release(this.poolListener);
      };
    };

    while (this.activeSlots < this.concurrency && this.pending.size) {
      const selected = host.getSelectedIndex();

      // 1. Always serve VIP preempted steps or the currently selected step single-shot for lowest latency & streaming.
      let vipIndex: number | undefined;
      while (this.vipQueue.length > 0) {
        const candidate = this.vipQueue.shift()!;
        if (this.pending.has(candidate) && !this.active.has(candidate)) {
          vipIndex = candidate;
          break;
        }
      }
      if (vipIndex === undefined && this.pending.has(selected) && !this.active.has(selected)) {
        vipIndex = selected;
      }

      if (vipIndex !== undefined) {
        if (!host.canNarrateStep(vipIndex)) {
          this.pending.delete(vipIndex);
          continue;
        }
        const releasePool = acquireSharedSlot();
        if (!releasePool) {
          this.vipQueue.unshift(vipIndex);
          break;
        }
        this.pending.delete(vipIndex);
        this.active.add(vipIndex);
        this.activeSlots += 1;
        const idx = vipIndex;
        void host
          .narrateStep(idx, signal)
          .catch(() => undefined)
          .finally(() => {
            this.active.delete(idx);
            this.activeSlots = Math.max(0, this.activeSlots - 1);
            releasePool();
            if (!signal.aborted && host.isAlive()) this.pump(host);
          });
        continue;
      }

      // 2. For background queue items, pick the closest near-cursor or earliest pending step.
      let next = [selected + 1, selected + 2].find((index) => this.pending.has(index));
      if (next === undefined) {
        let minimum = Infinity;
        for (const index of this.pending) minimum = Math.min(minimum, index);
        next = minimum;
      }
      if (next === undefined || !Number.isFinite(next)) break;

      // 3. If batch packing is enabled and >=2 contiguous eligible steps are queued, pack up to 3 steps in 1 call.
      if (host.narrateBatch && host.canBatchStep && host.canBatchStep(next) && this.pending.size >= 2) {
        const batch: number[] = [];
        for (let offset = 0; offset < 3; offset++) {
          const cand = next + offset;
          if (!this.pending.has(cand) || this.active.has(cand)) break;
          if (!host.canNarrateStep(cand) || !host.canBatchStep(cand)) break;
          batch.push(cand);
        }
        if (batch.length >= 2) {
          const releasePool = acquireSharedSlot();
          if (!releasePool) break;
          for (const idx of batch) {
            this.pending.delete(idx);
            this.active.add(idx);
          }
          this.activeSlots += 1;
          void host
            .narrateBatch(batch, signal)
            .catch(() => undefined)
            .finally(() => {
              for (const idx of batch) this.active.delete(idx);
              this.activeSlots = Math.max(0, this.activeSlots - 1);
              releasePool();
              if (!signal.aborted && host.isAlive()) this.pump(host);
            });
          continue;
        }
      }

      const index = next;
      if (!host.canNarrateStep(index)) {
        this.pending.delete(index);
        continue;
      }
      const releasePool = acquireSharedSlot();
      if (!releasePool) break;
      this.pending.delete(index);
      this.active.add(index);
      this.activeSlots += 1;
      void host
        .narrateStep(index, signal)
        .catch(() => undefined)
        .finally(() => {
          this.active.delete(index);
          this.activeSlots = Math.max(0, this.activeSlots - 1);
          releasePool();
          if (!signal.aborted && host.isAlive()) this.pump(host);
        });
    }
  }
}
