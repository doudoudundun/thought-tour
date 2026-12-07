import type { ToolObservation } from "./repository-tools.js";

const READ_ONLY_TOOLS = new Set([
  "get_repo_overview",
  "list_files",
  "search_code",
  "find_symbol",
  "find_references",
  "read_symbol",
  "read_file",
  "inspect_dependencies",
  "pack_context",
  "git_diff"
]);

export interface GuardedToolOutcome {
  observation: ToolObservation;
  cacheHit: boolean;
  loopGuardTriggered: boolean;
  isError: boolean;
}

export interface LoopGuardStats {
  cacheHits: number;
  loopGuardsTriggered: number;
  duplicateCalls: number;
  consecutiveErrors: number;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSortValue);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = stableSortValue(entry);
    }
    return sorted;
  }
  if (typeof value === "string") return value.trim();
  return value;
}

/** Returns a deterministic key for tool name + normalized arguments. */
export function canonicalizeToolArgs(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(stableSortValue(args))}`;
}

/**
 * Provides session-scoped idempotent read-only tool caching and Doom-Loop /
 * sequential-paging / error-streak circuit breaking for coding agents.
 */
export class ToolCallGuard {
  private readonly cache = new Map<string, ToolObservation>();
  private readonly callCounts = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<ToolObservation>>();
  private readonly recentReadFiles: string[] = [];
  private cacheHits = 0;
  private duplicateCalls = 0;
  private loopGuardsTriggered = 0;
  private consecutiveErrors = 0;

  isCacheable(name: string): boolean {
    return READ_ONLY_TOOLS.has(name);
  }

  /** Pre-populates read-only cache with frozen prefix observations (for time-travel fork). */
  seedObservation(
    name: string,
    args: Record<string, unknown>,
    observation: ToolObservation
  ): void {
    if (!this.isCacheable(name)) return;
    const key = canonicalizeToolArgs(name, args);
    this.cache.set(key, observation);
    this.callCounts.set(key, 1);
  }

  async run(
    name: string,
    args: Record<string, unknown>,
    execute: () => Promise<ToolObservation>
  ): Promise<GuardedToolOutcome> {
    const cacheable = this.isCacheable(name);
    const key = canonicalizeToolArgs(name, args);

    if (cacheable && this.cache.has(key)) {
      const cached = this.cache.get(key)!;
      const count = (this.callCounts.get(key) ?? 1) + 1;
      this.callCounts.set(key, count);
      this.cacheHits += 1;
      this.duplicateCalls += 1;
      this.loopGuardsTriggered += 1;
      this.consecutiveErrors = 0;

      const notice =
        `[Loop Guard: cached identical ${name} call #${count} — do not repeat this exact query; ` +
        `inspect another symbol/caller with read_symbol/find_references or synthesize your findings.]`;
      return {
        observation: {
          ...cached,
          output: `${notice}\n${cached.output}`
        },
        cacheHit: true,
        loopGuardTriggered: true,
        isError: false
      };
    }

    let pending = cacheable ? this.inFlight.get(key) : undefined;
    const joinedInFlight = Boolean(pending);
    if (!pending) {
      pending = execute();
      if (cacheable) this.inFlight.set(key, pending);
    }

    let observation: ToolObservation;
    try {
      observation = await pending;
    } finally {
      if (cacheable && !joinedInFlight) {
        this.inFlight.delete(key);
      }
    }

    if (joinedInFlight) {
      const count = (this.callCounts.get(key) ?? 1) + 1;
      this.callCounts.set(key, count);
      this.cacheHits += 1;
      this.duplicateCalls += 1;
      this.loopGuardsTriggered += 1;
      const notice = `[Loop Guard: deduplicated concurrent identical ${name} call #${count}.]`;
      return {
        observation: { ...observation, output: `${notice}\n${observation.output}` },
        cacheHit: true,
        loopGuardTriggered: true,
        isError: false
      };
    }

    const isError =
      observation.summary === "Tool request rejected" ||
      observation.output.startsWith("The requested path is outside") ||
      observation.output.startsWith("The tool arguments or requested file");

    if (isError) {
      this.consecutiveErrors += 1;
      if (this.consecutiveErrors >= 2) {
        this.loopGuardsTriggered += 1;
        return {
          observation: {
            ...observation,
            output:
              `[Loop Guard: consecutive tool error #${this.consecutiveErrors} — verify exact repository paths/symbols with get_repo_overview or find_symbol before retrying.]\n` +
              observation.output
          },
          cacheHit: false,
          loopGuardTriggered: true,
          isError: true
        };
      }
      return { observation, cacheHit: false, loopGuardTriggered: false, isError: true };
    }

    this.consecutiveErrors = 0;
    if (cacheable) {
      this.cache.set(key, observation);
      this.callCounts.set(key, 1);
    }

    let loopGuardTriggered = false;
    let finalOutput = observation.output;
    if (name === "read_file" && typeof args.path === "string" && args.path.trim()) {
      const filePath = args.path.trim();
      this.recentReadFiles.push(filePath);
      if (this.recentReadFiles.length > 6) this.recentReadFiles.shift();
      const sameFileWindowCount = this.recentReadFiles.filter((p) => p === filePath).length;
      if (sameFileWindowCount >= 3) {
        loopGuardTriggered = true;
        this.loopGuardsTriggered += 1;
        finalOutput +=
          `\n\n[Loop Guard: ${sameFileWindowCount} recent read_file calls on ${filePath}. ` +
          `Prefer read_symbol or find_references to inspect definitions and callers directly.]`;
      }
    }

    return {
      observation: loopGuardTriggered ? { ...observation, output: finalOutput } : observation,
      cacheHit: false,
      loopGuardTriggered,
      isError: false
    };
  }

  getStats(): LoopGuardStats {
    return {
      cacheHits: this.cacheHits,
      loopGuardsTriggered: this.loopGuardsTriggered,
      duplicateCalls: this.duplicateCalls,
      consecutiveErrors: this.consecutiveErrors
    };
  }
}
