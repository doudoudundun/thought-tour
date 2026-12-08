import { estimateTokens } from "@thought-tour/code-graph";

type Data = Record<string, unknown>;

export interface ContextObservationRecord {
  toolName: string;
  files?: readonly string[];
  symbolName?: string;
  summary: string;
  outputPreview?: string;
  isError?: boolean;
}

export interface ContextManagerStats {
  epochCount: number;
  totalTurns: number;
  prefixStableTurns: number;
  estimatedCharsSaved: number;
  preservedFilesCount: number;
  preservedSymbolsCount: number;
}

interface WorkingMemoryFacts {
  exploredFiles: Set<string>;
  verifiedSymbols: Set<string>;
  keyFindings: string[];
  findingSet: Set<string>;
  toolErrors: string[];
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (part && typeof part === "object" && !Array.isArray(part) && typeof (part as Data).text === "string") {
          return (part as Data).text as string;
        }
        return stringValue(part);
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

const BASE64_IMAGE_URL_RE = /data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+/g;
const IMAGE_PLACEHOLDER = "[image]".padEnd(1500, "_");

/** Masks inline base64 image payloads so budget and token estimates do not overcount image bytes. */
export function maskBase64Images(serialized: string): string {
  return serialized.replace(BASE64_IMAGE_URL_RE, IMAGE_PLACEHOLDER);
}

/** Counts serialized JSON characters across message entries for budget checks. */
export function estimateMessageChars(messages: readonly Data[]): number {
  return maskBase64Images(JSON.stringify(messages)).length;
}

function isToolOutputItem(item: Data | undefined, responsesApi: boolean): boolean {
  if (!item) return false;
  return responsesApi
    ? item.type === "function_call_output"
    : item.role === "tool";
}

function summarizeMessageForDigest(item: Data, responsesApi: boolean): string | null {
  if (isToolOutputItem(item, responsesApi)) {
    const raw = stringValue(responsesApi ? item.output : item.content).replace(/\s+/g, " ").trim();
    if (!raw) return null;
    return `- tool result: ${raw.slice(0, 140)}`;
  }
  if (item.role === "assistant" || item.type === "message") {
    const text = stringValue(item.content).replace(/\s+/g, " ").trim();
    if (text) return `- assistant note: ${text.slice(0, 120)}`;
  }
  return null;
}

/**
 * Formats a deterministic Working Memory Checkpoint message summarizing explored entities and
 * folded observations without mutating intermediate turns once emitted.
 */
export function buildWorkingMemoryCheckpoint(
  facts: Pick<WorkingMemoryFacts, "exploredFiles" | "verifiedSymbols" | "keyFindings" | "toolErrors">,
  epoch: number,
  foldedEntries: readonly Data[],
  responsesApi: boolean
): Data {
  const files = [...facts.exploredFiles].slice(0, 24);
  const symbols = [...facts.verifiedSymbols].slice(0, 24);
  const digests = foldedEntries
    .map((entry) => summarizeMessageForDigest(entry, responsesApi))
    .filter((line): line is string => Boolean(line))
    .slice(-8);

  const sections: string[] = [
    `[Working Memory Checkpoint — Epoch ${epoch} (folded ${foldedEntries.length} earlier items)]`,
    files.length ? `Explored files: ${files.join(", ")}` : "Explored files: (none yet)",
    symbols.length ? `Verified symbols: ${symbols.join(", ")}` : "Verified symbols: (none yet)"
  ];

  if (facts.keyFindings.length) {
    sections.push("Key observations:", ...facts.keyFindings.slice(-10).map((f) => `- ${f}`));
  } else if (digests.length) {
    sections.push("Folded activity:", ...digests);
  }

  if (facts.toolErrors.length) {
    sections.push("Avoid repeating errors:", ...facts.toolErrors.slice(-4).map((e) => `- ${e}`));
  }

  sections.push(
    "Note: This checkpoint only summarizes earlier tool turns. Continue fulfilling the original user task above without repeating already-read ranges."
  );

  const content = sections.join("\n").slice(0, 2_800);
  if (responsesApi) {
    return {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: content }]
    };
  }
  return { role: "user", content };
}

/**
 * Emits a tail-only steering hint when an exploration nears its maximum step budget.
 */
export function buildBudgetSteeringHint(
  stepsUsed: number,
  maxSteps: number,
  exploredFilesCount: number
): string | null {
  if (maxSteps < 4) return null;
  const threshold = Math.ceil(maxSteps * 0.75);
  if (stepsUsed < threshold) return null;
  const remaining = Math.max(0, maxSteps - stepsUsed);
  return (
    `[Budget Notice: ${stepsUsed}/${maxSteps} steps used (${remaining} remaining, ${exploredFilesCount} files visited). ` +
    `Avoid redundant searches; verify remaining callers/contracts and converge on a structured final answer distinguishing confirmed evidence from open assumptions.]`
  );
}

/**
 * Maintains prompt KV-cache prefix stability across Actor turns.
 * History remains byte-identical across turns until exceeding hardBudgetChars,
 * at which point older turns roll into one immutable Working Memory Checkpoint epoch.
 */
export class PrefixStableContextManager {
  private readonly hardBudgetChars: number;
  private readonly keepRecentMessages: number;
  private checkpointMessage?: Data;
  private compactedUntilIndex = 0;
  private epochCount = 0;
  private totalTurns = 0;
  private prefixStableTurns = 0;
  private estimatedCharsSaved = 0;
  private lastSerializedView: Data[] = [];
  private readonly facts: WorkingMemoryFacts = {
    exploredFiles: new Set<string>(),
    verifiedSymbols: new Set<string>(),
    keyFindings: [],
    findingSet: new Set<string>(),
    toolErrors: []
  };

  constructor(options: { hardBudgetChars?: number; keepRecentMessages?: number } = {}) {
    this.hardBudgetChars = Math.max(4_000, Math.trunc(options.hardBudgetChars ?? 48_000));
    this.keepRecentMessages = Math.max(4, Math.trunc(options.keepRecentMessages ?? 8));
  }

  recordObservation(obs: ContextObservationRecord): void {
    for (const file of obs.files ?? []) {
      if (file) this.facts.exploredFiles.add(file);
    }
    if (obs.symbolName) {
      this.facts.verifiedSymbols.add(obs.symbolName);
    }

    const previewLine = (obs.outputPreview ?? "")
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0)
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);

    const fileSuffix = obs.files?.length ? ` [${obs.files.slice(0, 2).join(", ")}]` : "";
    const finding = `${obs.toolName}: ${obs.summary}${fileSuffix}${previewLine ? ` -> ${previewLine}` : ""}`.slice(0, 240);

    if (obs.isError) {
      if (!this.facts.toolErrors.includes(finding)) {
        this.facts.toolErrors.push(finding);
        if (this.facts.toolErrors.length > 8) this.facts.toolErrors.shift();
      }
      return;
    }

    if (!this.facts.findingSet.has(finding)) {
      this.facts.findingSet.add(finding);
      this.facts.keyFindings.push(finding);
      if (this.facts.keyFindings.length > 32) {
        const dropped = this.facts.keyFindings.shift();
        if (dropped) this.facts.findingSet.delete(dropped);
      }
    }
  }

  get exploredFilesCount(): number {
    return this.facts.exploredFiles.size;
  }

  prepareMessages(rawHistory: readonly Data[], responsesApi: boolean): Data[] {
    if (!rawHistory.length) return [];

    // Preserve leading system instruction and the original user task message intact across all epochs
    // so KV-cache prefixes stay stable and compaction never drops the user's goal.
    const systemAnchorCount = !responsesApi && rawHistory[0]?.role === "system" ? 1 : 0;
    let firstTurnIndex = systemAnchorCount;
    while (firstTurnIndex < rawHistory.length && rawHistory[firstTurnIndex]?.role === "user") {
      firstTurnIndex++;
    }
    const taskMessageIndex = firstTurnIndex > systemAnchorCount ? firstTurnIndex - 1 : -1;
    const preserveTaskMessage =
      taskMessageIndex >= 0 &&
      estimateMessageChars([rawHistory[taskMessageIndex]]) <= Math.floor(this.hardBudgetChars * 0.35);

    const anchorIndices: number[] = [];
    for (let i = 0; i < systemAnchorCount; i++) anchorIndices.push(i);
    if (preserveTaskMessage) anchorIndices.push(taskMessageIndex);
    const anchorSet = new Set(anchorIndices);

    const initialCompactionFloor =
      preserveTaskMessage && taskMessageIndex === systemAnchorCount
        ? systemAnchorCount + 1
        : systemAnchorCount;
    if (this.compactedUntilIndex < initialCompactionFloor) {
      this.compactedUntilIndex = initialCompactionFloor;
    }

    const buildView = () => {
      if (!this.checkpointMessage) {
        return rawHistory.map((item) => ({ ...item }));
      }
      const view: Data[] = [];
      for (const idx of anchorIndices) {
        view.push({ ...rawHistory[idx] });
      }
      view.push({ ...this.checkpointMessage });
      for (let i = this.compactedUntilIndex; i < rawHistory.length; i++) {
        if (anchorSet.has(i)) continue;
        view.push({ ...rawHistory[i] });
      }
      return view;
    };

    let currentView = buildView();
    let totalChars = estimateMessageChars(currentView);

    if (totalChars > this.hardBudgetChars && rawHistory.length - this.compactedUntilIndex > 2) {
      const softTargetChars = Math.floor(this.hardBudgetChars * 0.55);
      const minKeepTail = 2;
      let cutIndex = Math.max(
        this.compactedUntilIndex + 1,
        Math.min(rawHistory.length - minKeepTail, rawHistory.length - this.keepRecentMessages)
      );

      // Advance cutIndex across older turns if needed so the surviving tail sits cleanly under softTargetChars
      // and leaves room for multiple prefix-stable turns before the next epoch rollover.
      while (cutIndex < rawHistory.length - minKeepTail) {
        const provisionalTailChars = estimateMessageChars(rawHistory.slice(cutIndex));
        if (provisionalTailChars + 1_200 <= softTargetChars) break;
        cutIndex++;
      }

      // Align cutIndex to a non-tool boundary so we never orphan tool outputs from their assistant call.
      while (cutIndex > this.compactedUntilIndex + 1 && isToolOutputItem(rawHistory[cutIndex], responsesApi)) {
        cutIndex--;
      }

      if (cutIndex > this.compactedUntilIndex) {
        const foldedSlice = rawHistory
          .slice(this.compactedUntilIndex, cutIndex)
          .filter((_, offset) => !anchorSet.has(this.compactedUntilIndex + offset));
        this.epochCount += 1;
        this.checkpointMessage = buildWorkingMemoryCheckpoint(
          this.facts,
          this.epochCount,
          foldedSlice,
          responsesApi
        );
        this.compactedUntilIndex = cutIndex;
        const compactedView = buildView();
        const afterChars = estimateMessageChars(compactedView);
        if (totalChars > afterChars) {
          this.estimatedCharsSaved += totalChars - afterChars;
        }
        currentView = compactedView;
        totalChars = afterChars;
      }
    }

    this.totalTurns += 1;
    if (this.lastSerializedView.length > 0 && currentView.length >= this.lastSerializedView.length) {
      const prefixMatches = this.lastSerializedView.every(
        (prevItem, idx) => JSON.stringify(prevItem) === JSON.stringify(currentView[idx])
      );
      if (prefixMatches) {
        this.prefixStableTurns += 1;
      }
    }
    this.lastSerializedView = currentView;
    return currentView;
  }

  getStats(): ContextManagerStats {
    return {
      epochCount: this.epochCount,
      totalTurns: this.totalTurns,
      prefixStableTurns: this.prefixStableTurns,
      estimatedCharsSaved: this.estimatedCharsSaved,
      preservedFilesCount: this.facts.exploredFiles.size,
      preservedSymbolsCount: this.facts.verifiedSymbols.size
    };
  }

  estimatePromptTokens(messages: readonly Data[]): number {
    return estimateTokens(JSON.stringify(messages));
  }
}
