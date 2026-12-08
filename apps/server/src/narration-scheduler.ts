import { basename } from "node:path";
import {
  stripInternalToolNotices,
  type NarratorInput,
  type NarratorNextStepContext,
  type NarratorPriorStepContext,
  type NarratorSymbolRef
} from "@thought-tour/narrator";
import type { CodeGraph, FocusRange, RepoMemoryEntry, SymbolInfo, TourSession, TourStep } from "@thought-tour/shared";

const GENERIC_OUTSIDE_SYMBOLS = new Set([
  "__init__", "__str__", "__repr__", "__enter__", "__exit__",
  "run", "get", "set", "put", "pop", "add", "read", "write", "open", "close",
  "sleep", "init", "main", "start", "stop", "load", "save", "parse", "format",
  "render", "update", "clear", "reset", "check", "test", "probe", "query"
]);

const NOISE_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|runs|scripts|fixtures|examples|artifacts|tmp|temp)\/|^(?:tests?|runs)\/|(?:^|\/)(?:test_[^/]+|[^/]+(?:_test|\.test|\.spec)\.[^/]+)$/i;

function pickPreferredStepFileForLink(step: TourStep): string | undefined {
  if (step.actionKind === "grep") {
    const coreHit = (step.searchHits ?? []).find((h) => h.file && !NOISE_FILE_RE.test(h.file));
    if (coreHit?.file) return coreHit.file;
    const coreTarget = step.targetFiles.find((f) => f && !NOISE_FILE_RE.test(f));
    if (coreTarget) return coreTarget;
  }
  return step.primaryFile;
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
  let nextStepContext: NarratorNextStepContext | undefined;
  if (next) {
    const haystack = [
      next.toolOutputPreview,
      next.toolSummary,
      next.toolArgs ? JSON.stringify(next.toolArgs) : "",
      ...(next.searchHits ?? []).map((hit) => hit.preview ?? ""),
      next.rawReasoning,
      next.narrator.why,
      next.narrator.whatFound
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
    const pushSymRef = (symbol: SymbolInfo, fromAstEdge = false) => {
      const key = `${symbol.name}:${symbol.startLine}`;
      if (seenSymKeys.has(key)) return;
      const inRange = !focusRange || overlapsRange(symbol, focusRange);
      if (!inRange && !fromAstEdge && GENERIC_OUTSIDE_SYMBOLS.has(symbol.name)) return;
      seenSymKeys.add(key);
      const refs = inRange ? usedSymbolsFromCurrentRange : referencedSymbolsOutsideRange;
      refs.push(narratorSymbolRef(symbol));
    };
    if (step.actionKind === "read") {
      for (const symbol of matched) pushSymRef(symbol);
    }

    let symbolCallEdges: string[] | undefined;
    if (step.primaryFile && next.primaryFile && graph?.symbolEdges?.length) {
      const astEdges = graph.symbolEdges.filter(
        (edge) =>
          (edge.sourceFile === next.primaryFile && edge.targetFile === step.primaryFile) ||
          (edge.sourceFile === step.primaryFile && edge.targetFile === next.primaryFile)
      );
      if (astEdges.length) {
        symbolCallEdges = astEdges
          .slice(0, 6)
          .map(
            (edge) =>
              `${edge.sourceSymbol || basename(edge.sourceFile)} -[${edge.kind}]-> ${edge.targetSymbol} (L${edge.line})`
          );
        if (step.actionKind === "read") {
          for (const edge of astEdges) {
            if (edge.targetFile !== step.primaryFile) continue;
            const targetSym = node?.symbols.find((s) => s.name === edge.targetSymbol);
            if (targetSym) pushSymRef(targetSym, true);
          }
        }
      }
    }

    nextStepContext = {
      stepIndex: next.index,
      actionKind: next.actionKind,
      toolName: next.toolName,
      toolSummary: next.toolSummary,
      primaryFile: pickPreferredStepFileForLink(next),
      focusRange: next.focusRange,
      usedSymbolsFromCurrentRange,
      referencedSymbolsOutsideRange,
      ...(symbolCallEdges?.length ? { symbolCallEdges } : {}),
      previewExcerpt: next.toolOutputPreview?.slice(0, 900)
    };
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
      whatFound: stripInternalToolNotices(prev.narrator.whatFound).slice(0, 180) || undefined
    };
  }

  return {
    ...step,
    task: session.task,
    stepIndex: step.index,
    graph,
    language,
    definedSymbols,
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
      const target = entry.primaryFile ? ` (${entry.primaryFile})` : "";
      return `#${entry.index + 1} ${entry.toolSummary}${target}${found ? ` => 得到：${found}` : ""}`;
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
}

/**
 * Coordinates windowed & concurrency-bounded background LLM step narrations,
 * prioritizing steps nearest the user's active cursor.
 */
export class NarrationScheduler {
  private abortController = new AbortController();
  private readonly pending = new Set<number>();
  private readonly active = new Set<number>();

  constructor(private readonly concurrency: number) {}

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  cancel(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.pending.clear();
    this.active.clear();
  }

  queue(index: number, canQueue: (stepIndex: number) => boolean): boolean {
    if (!canQueue(index) || this.active.has(index) || this.pending.has(index)) return false;
    this.pending.add(index);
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
      this.queue(selectedIndex, canQueue);
      this.queue(selectedIndex + 1, canQueue);
    }
    this.pump(host);
  }

  pump(host: NarrationPumpHost): void {
    if (!host.isAlive()) return;
    const signal = this.abortController.signal;
    while (this.active.size < this.concurrency && this.pending.size) {
      const selected = host.getSelectedIndex();
      let next = [selected, selected + 1, selected + 2].find((index) => this.pending.has(index));
      if (next === undefined) {
        let minimum = Infinity;
        for (const index of this.pending) minimum = Math.min(minimum, index);
        next = minimum;
      }
      const index = next;
      this.pending.delete(index);
      if (!host.canNarrateStep(index)) continue;
      this.active.add(index);
      void host
        .narrateStep(index, signal)
        .catch(() => undefined)
        .finally(() => {
          if (signal.aborted || !host.isAlive()) return;
          this.active.delete(index);
          this.pump(host);
        });
    }
  }
}
