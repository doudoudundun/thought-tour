import { watch, type FSWatcher } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isInjectedUserPrompt, type CodeGraph, type DshSessionSummary, type SubagentRunSummary, type TourStep } from "@thought-tour/shared";
import { getDshHome } from "./dsh-credentials.js";
import {
  createSessionAccumulator,
  extractText,
  first,
  obj,
  parseArgs,
  toIso,
  type JsonRecord,
  type ParsedAgentSession
} from "./session-accumulator.js";
import {
  compactSubagentSummary, MAX_CHILD_LOG_BYTES, MAX_CHILD_LOGS, MAX_SUBAGENT_DEPTH,
  subagentStatus, summarizeChildLog, updateSubagentDelegations
} from "./subagent-metadata.js";
import { readSessionText } from "./zstd.js";

export interface IncrementalSessionFeed {
  readonly stepCount: number;
  feedLine(line: string, lineIndex: number, updatedAt: string): void;
  finalize(): ParsedAgentSession;
}

export const DSH_LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const PACKED = new Set(["assistant/chunk", "reasoning-chunks", "text-chunks", "tool-call-chunks"]);
const DSH_RUN_ID = /^[0-9a-f-]{8,}$/i;
const DSH_REPORT = /^(?:Background\s+)?subagent\s+([0-9a-f-]{8,})\s+reported:\s*([\s\S]*)$/i;

function dshHeader(body: JsonRecord) {
  const parentSessionId = first(body.parentSession, body.parentSessionId).replace(/^session-/i, "");
  return { parentSessionId, isSubagent: Boolean(parentSessionId || body.origin === "subagent") };
}

async function filesIn(path: string, directories: boolean): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) =>
      directories ? e.isDirectory() : e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function preferredDshLog(dir: string): Promise<string | undefined> {
  const logs = (await filesIn(dir, false)).flatMap((name) => {
    const match = DSH_LOG_NAME.exec(name);
    return match ? [{ name, version: Number(match[1] ?? 0), compressed: Boolean(match[2]) }] : [];
  });
  logs.sort((a, b) => b.version - a.version || Number(b.compressed) - Number(a.compressed));
  return logs[0] && join(dir, logs[0].name);
}

async function discoverDshHeader(path: string) {
  let prefix: string;
  if (path.endsWith(".zstd")) {
    prefix = (await readSessionText(path)).slice(0, 64 * 1024);
  } else {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      prefix = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  }
  for (const line of prefix.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    try {
      const row = obj(JSON.parse(line));
      if (["session", "header", "session/header"].includes(first(row.type, row.kind, row.event))) {
        return dshHeader({ ...row, ...obj(row.header), ...obj(row.entry), ...obj(row.data), ...obj(row.payload) });
      }
    } catch {
      // A prefix may finish mid-record.
    }
  }
}

export async function discoverDshSessions(
  dshHome = getDshHome(), { includeEmpty = false, includeSubagents = false, limit }:
    { includeEmpty?: boolean; includeSubagents?: boolean; limit?: number } = {}
): Promise<DshSessionSummary[]> {
  const base = join(dshHome, "sessions");
  const candidates: Array<{ path: string; mtime: number }> = [];
  const childrenByParent = new Map<string, number>();
  const max = limit === undefined ? Infinity : Math.max(0, Math.trunc(limit));
  if (max === 0) return [];
  for (const workspace of await filesIn(base, true)) {
    for (const id of await filesIn(join(base, workspace), true)) {
      const dir = join(base, workspace, id);
      const path = await preferredDshLog(dir);
      if (!path) continue;
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile()) continue;
      const header = await discoverDshHeader(path).catch(() => undefined);
      if (header?.parentSessionId) {
        const key = join(base, workspace, header.parentSessionId);
        childrenByParent.set(key, (childrenByParent.get(key) ?? 0) + 1);
      }
      if (includeSubagents || !header?.isSubagent) candidates.push({ path, mtime: info.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  const sessions: DshSessionSummary[] = [];
  for (const { path } of candidates) {
    if (sessions.length >= max) break;
    try {
      const { parsed: { meta } } = await readDshLog(path);
      if (!includeSubagents && meta.isSubagent) continue;
      const count = Math.max(childrenByParent.get(dirname(path)) ?? 0, meta.subagentCount ?? 0);
      if (count) meta.subagentCount = count;
      if (!includeEmpty && meta.fileSize < 2048 && !meta.stepCountHint) continue;
      sessions.push(meta);
    } catch {
      // The session may be in the middle of a write or have been removed.
    }
  }
  return sessions;
}

interface DshSessionFeed extends IncrementalSessionFeed {
  readonly descriptor: Partial<SubagentRunSummary>;
}

export function createDshSessionFeed(
  logPath: string,
  fileSize: number,
  updatedAt: string,
  graph?: CodeGraph | null
): DshSessionFeed {
  const path = resolve(logPath);
  const meta: DshSessionSummary = {
    agent: "dsh",
    sessionId: basename(dirname(path)),
    logPath: path,
    title: "",
    cwd: "",
    fileSize,
    updatedAt
  };
  const acc = createSessionAccumulator(meta, graph);
  const descriptor: Partial<SubagentRunSummary> = {};
  const reports = new Set<string>();

  const track = (record: JsonRecord) => {
    const fn = obj(record.function);
    const id = first(record.toolCallId, record.callId, record.tool_call_id, record.id);
    const name = first(record.toolName, record.name, fn.name);
    acc.trackCall(
      id,
      name,
      parseArgs(record.args ?? record.arguments ?? record.input ?? record.parameters ?? fn.arguments)
    );
  };

  return {
    descriptor,
    get stepCount() {
      return acc.steps.length;
    },
    feedLine(line: string, index: number, lineFallbackTs: string) {
      if (!line.trim()) return;
      let outer: JsonRecord;
      try { outer = obj(JSON.parse(line)); } catch { return; }
      const header = obj(outer.header);
      const entry = obj(outer.entry);
      const body = { ...outer, ...header, ...entry, ...obj(outer.data), ...obj(outer.payload) };
      const msg = obj(body.message);
      const type = first(outer.type, outer.kind, outer.event, body.type, body.kind);
      if (PACKED.has(type) || PACKED.has(first(body.type, body.kind))) return;
      const timestamp = toIso(body.timestamp ?? body.createdAt ?? body.ts, lineFallbackTs);
      const model = (value: unknown) => first(value, obj(value).id, obj(value).modelId, obj(value).name);
      meta.model = model(msg.model ?? body.model ?? body.modelId ?? obj(body.config).model) || meta.model;
      if (!meta.cwd) meta.cwd = first(body.cwd, body.projectPath, body.workspaceRoot, obj(body.workspace).cwd, obj(body.workspace).path);
      const title = first(body.title, body.sessionName, type.includes("title") ? body.text : undefined);
      if (title) meta.title = title;
      if (type === "header" || type === "session" || type === "session/header") {
        meta.sessionId = first(body.sessionId, body.id) || meta.sessionId;
        const { parentSessionId, isSubagent } = dshHeader(body);
        if (isSubagent) meta.isSubagent = true;
        if (parentSessionId) meta.parentSessionId = parentSessionId;
      }
      if (type === "subagent/descriptor") {
        const details = { ...body, ...obj(body.descriptor) };
        const mode = first(details.mode);
        descriptor.label = first(details.label, details.name) || descriptor.label;
        descriptor.agentModel = first(details.agentModel, meta.model) || descriptor.agentModel;
        descriptor.agentType = first(details.agentProvider) || descriptor.agentType;
        if (mode === "sync" || mode === "async" || mode === "continuable") descriptor.mode = mode;
      }
      const content = msg.content ?? body.content;
      const role = first(msg.role, body.role);
      const inbox = type === "agent/inbox/spliced";
      if (inbox || type === "user/message" || type === "user" || role === "user") {
        const prompt = first(extractText(content), body.text, msg.text, body.message, inbox ? extractText(body.item) : "").trim();
        const report = DSH_REPORT.exec(prompt);
        if (report) {
          const id = report[1].toLowerCase();
          reports.add(id);
          acc.registerSubagentRun(id, {
            logFormat: "dsh-session", status: "completed", endedAt: timestamp,
            summary: compactSubagentSummary(report[2])
          });
        } else if (!inbox && !isInjectedUserPrompt(prompt)) {
          acc.addUserPrompt(prompt, timestamp);
        }
        return;
      }
      if (type === "assistant/message" || type === "assistant" || role === "assistant") {
        const blocks = Array.isArray(content) ? content.map(obj) : [];
        const reasoning = [
          first(msg.reasoning_content, msg.reasoning, body.reasoning_content, body.reasoning),
          ...blocks.filter((b) => ["reasoning", "thinking"].includes(first(b.type, b.kind)))
            .map((b) => first(b.reasoning, b.thinking, b.text, b.content))
        ].filter(Boolean).join("\n").slice(0, 16_000);
        const assistant = [
          typeof content === "string" ? content : first(msg.text, body.text),
          ...blocks.filter((b) => first(b.type, b.kind) === "text").map((b) => first(b.text, b.content))
        ].filter(Boolean).join("\n").slice(0, 16_000);
        acc.setThought(reasoning, assistant);
        const calls = [
          ...blocks.filter((b) => ["tool-call", "toolCall", "tool_call"].includes(first(b.type, b.kind))),
          ...(Array.isArray(msg.tool_calls ?? body.tool_calls) ? (msg.tool_calls ?? body.tool_calls) as JsonRecord[] : [])
        ];
        for (const call of calls) track(obj(call));
        if (!calls.length && (reasoning || assistant)) {
          acc.emitThoughtMessage("message:" + index, timestamp, reasoning, assistant);
        }
        return;
      }
      if (type === "tool/call" || type === "tool-call") track({ ...body, ...obj(body.toolCall ?? body.call) });
      if (type === "tool/result" || type === "tool-result" || role === "toolResult" || role === "tool") {
        const merged = { ...body, ...msg, ...obj(body.toolResult) };
        const output = merged.result ?? merged.output ?? merged.content ?? merged.text;
        const step = acc.recordResult({
          id: first(merged.toolCallId, merged.callId, merged.tool_call_id, merged.id),
          name: first(merged.toolName, merged.name),
          input: parseArgs(merged.args ?? merged.input),
          output,
          timestamp,
          ordinal: index
        });
        if (step?.actionKind === "delegate" && step.toolName?.toLowerCase().split("__").at(-1) === "subagent") {
          const id = /\bstarted subagent\s+([0-9a-f-]{8,})\b/i.exec(extractText(output))?.[1].toLowerCase();
          if (id) {
            const label = first(step.toolArgs?.label, step.toolArgs?.description, step.toolArgs?.name);
            const run = acc.registerSubagentRun(id, {
              logFormat: "dsh-session", startedAt: timestamp,
              ...(reports.has(id) ? {} : { status: "running" }),
              ...(label ? { label: label.slice(0, 160) } : {})
            });
            acc.attachStepDelegation(step, run);
          }
        }
      }
      if (meta.isSubagent && /^(?:subagent|session)\/(?:completed|failed|killed|finished|ended)$/.test(type)) {
        descriptor.status = subagentStatus(body.status) ?? subagentStatus(type.split("/").at(-1)) ?? "completed";
        descriptor.endedAt = timestamp;
        descriptor.summary = compactSubagentSummary(first(body.summary, body.text, extractText(body.result))) || descriptor.summary;
      }
    },
    finalize() {
      return acc.finalize();
    }
  };
}

async function readDshLog(logPath: string, graph?: CodeGraph | null, maxBytes?: number) {
  const path = resolve(logPath);
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("Session log is not a file");
  const updatedAt = info.mtime.toISOString();
  const feed = createDshSessionFeed(path, info.size, updatedAt, graph);
  const lines = (await readSessionText(path, maxBytes)).replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    feed.feedLine(line, index, updatedAt);
  }
  return { parsed: feed.finalize(), descriptor: feed.descriptor };
}

async function readDshChildMetadata(logPath: string, graph?: CodeGraph | null) {
  const { parsed, descriptor } = await readDshLog(logPath, graph, MAX_CHILD_LOG_BYTES);
  return { meta: parsed.meta, runs: parsed.subagentRuns, descriptor, stats: summarizeChildLog(parsed) };
}

export async function loadSubagentMetadata(parsed: ParsedAgentSession, graph?: CodeGraph | null): Promise<ParsedAgentSession> {
  if (!parsed.subagentRuns?.length) return parsed;
  const workspace = await realpath(dirname(dirname(parsed.meta.logPath))).catch(() => "");
  if (!workspace) return parsed;
  const visitedRunIds = new Set([parsed.meta.sessionId.replace(/^session-/i, "").toLowerCase(), basename(dirname(parsed.meta.logPath)).toLowerCase()]);
  let remainingLogs = MAX_CHILD_LOGS;
  async function enrich(runs: SubagentRunSummary[], parentIds: string[], depth: number): Promise<SubagentRunSummary[]> {
    const summaries: SubagentRunSummary[] = [];
    for (const run of runs) {
      const id = run.id.toLowerCase();
      if (visitedRunIds.has(id)) continue;
      visitedRunIds.add(id);
      const summary: SubagentRunSummary = { ...run, depth };
      summaries.push(summary);
      if (!DSH_RUN_ID.test(id) || remainingLogs <= 0) continue;
      const childDir = join(workspace, id);
      if (!(await lstat(childDir).catch(() => null))?.isDirectory()) continue;
      const logPath = await preferredDshLog(childDir);
      if (!logPath) continue;
      remainingLogs -= 1;
      const child = await readDshChildMetadata(logPath, graph).catch(() => undefined);
      if (!child?.meta.isSubagent) continue;
      const { descriptor, stats, meta } = child;
      if (meta.parentSessionId && !parentIds.some((parent) => parent.toLowerCase() === meta.parentSessionId?.toLowerCase())) continue;
      Object.assign(summary, stats, {
        logPath,
        label: descriptor.label || (run.label === id ? child.meta.title : run.label),
        agentModel: descriptor.agentModel ?? child.meta.model ?? run.agentModel,
        agentType: descriptor.agentType ?? run.agentType,
        mode: descriptor.mode ?? run.mode,
        status: run.status === "running" || run.status === "unknown" ? descriptor.status ?? run.status : run.status,
        endedAt: run.endedAt ?? descriptor.endedAt,
        summary: run.summary || descriptor.summary || stats.summary
      });
      if (depth < MAX_SUBAGENT_DEPTH && child.runs?.length) {
        summaries.push(...await enrich(child.runs, [id, child.meta.sessionId.replace(/^session-/i, "")], depth + 1));
      }
    }
    return summaries;
  }
  const { sessionId, logPath } = parsed.meta;
  parsed.subagentRuns = await enrich(parsed.subagentRuns, [sessionId.replace(/^session-/i, ""), basename(dirname(logPath))], 1);
  parsed.meta.subagentCount = parsed.subagentRuns.length;
  return updateSubagentDelegations(parsed);
}

export async function parseDshSessionFile(
  logPath: string, graph?: CodeGraph | null, options: { enrichSubagents?: boolean; maxBytes?: number } = {}
): Promise<ParsedAgentSession> {
  const { parsed } = await readDshLog(logPath, graph, options.maxBytes);
  return options.enrichSubagents === false ? parsed : loadSubagentMetadata(parsed, graph);
}

export interface DshSessionWatchUpdateMeta {
  userPrompts: string[];
  turns?: ParsedAgentSession["turns"];
  subagentRuns?: SubagentRunSummary[];
}

export interface DshSessionWatcherOptions {
  graph?: CodeGraph | null;
  onSteps: (steps: TourStep[], meta?: DshSessionWatchUpdateMeta) => void;
  initialSteps?: TourStep[];
  /** Additional raw step IDs already processed (e.g. previously filtered noise/history steps). */
  initialSeenIds?: Iterable<string>;
  onError?: () => void;
}

interface IncrementalTailState {
  ino: number;
  byteOffset: number;
  lineIndex: number;
  feed: IncrementalSessionFeed;
}

export class DshSessionWatcher {
  private watcher?: FSWatcher;
  private poll?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private readonly seen: Set<string>;
  private fingerprint = "";
  private running = false;
  private stopped = false;
  private nextIndex: number;
  private tail?: IncrementalTailState;
  private incrementalReads = 0;
  private fullReparses = 0;
  private subagentFingerprint = "[]";
  private turnsFingerprint = "[[],[]]";

  constructor(private readonly logPath: string, private readonly options: DshSessionWatcherOptions) {
    this.seen = new Set(options.initialSteps?.map((s) => s.id));
    if (options.initialSeenIds) {
      for (const id of options.initialSeenIds) {
        if (id) this.seen.add(id);
      }
    }
    this.nextIndex = options.initialSteps?.length ?? 0;
  }

  get tailStats(): { byteOffset: number; incrementalReads: number; fullReparses: number } {
    return {
      byteOffset: this.tail?.byteOffset ?? 0,
      incrementalReads: this.incrementalReads,
      fullReparses: this.fullReparses
    };
  }

  protected parseFile(): Promise<ParsedAgentSession> {
    return parseDshSessionFile(this.logPath, this.options.graph);
  }

  protected createIncrementalFeed(fileSize: number, updatedAt: string): IncrementalSessionFeed | null {
    if (this.logPath.toLowerCase().endsWith(".zstd")) return null;
    return createDshSessionFeed(this.logPath, fileSize, updatedAt, this.options.graph);
  }

  protected enrichIncrementalMetadata(parsed: ParsedAgentSession): Promise<ParsedAgentSession> {
    return loadSubagentMetadata(parsed, this.options.graph);
  }

  start(): void {
    if (this.poll || this.stopped) return;
    const schedule = () => {
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => void this.check(), 150);
    };
    try {
      // Watching the directory survives atomic replacement of the log file.
      this.watcher = watch(dirname(this.logPath), (_event, name) => {
        if (!name || name.toString() === basename(this.logPath)) schedule();
      });
      this.watcher.on("error", () => this.watcher?.close());
    } catch {
      // Polling also covers hosts where directory watches cannot be opened.
    }
    this.poll = setInterval(() => void this.check(), 1000);
    void this.check();
  }

  private async check(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const info = await lstat(this.logPath);
      const stamp = [info.ino, info.mtimeMs, info.size].join(":");
      if (stamp === this.fingerprint || this.stopped) return;

      const updatedAt = info.mtime.toISOString();
      if (this.tail && (info.ino !== this.tail.ino || info.size < this.tail.byteOffset)) {
        this.tail = undefined;
      }

      if (!this.tail) {
        const feed = this.createIncrementalFeed(info.size, updatedAt);
        if (feed) {
          this.tail = { ino: info.ino, byteOffset: 0, lineIndex: 0, feed };
        }
      }

      let candidateSteps: TourStep[] | undefined;
      let updateMeta: DshSessionWatchUpdateMeta | undefined;
      if (this.tail) {
        const isIncrementalTick = this.tail.byteOffset > 0;
        const toRead = info.size - this.tail.byteOffset;
        if (toRead > 0) {
          const buf = Buffer.allocUnsafe(toRead);
          const fh = await open(this.logPath, "r");
          let bytesRead = 0;
          try {
            while (bytesRead < toRead) {
              const res = await fh.read(buf, bytesRead, toRead - bytesRead, this.tail.byteOffset + bytesRead);
              if (res.bytesRead <= 0) break;
              bytesRead += res.bytesRead;
            }
          } finally {
            await fh.close();
          }
          if (this.stopped) return;

          const slice = buf.subarray(0, bytesRead);
          const lastNl = slice.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const hadPrevOffset = this.tail.byteOffset > 0;
            let text = slice.subarray(0, lastNl + 1).toString("utf8");
            if (!hadPrevOffset) text = text.replace(/^\uFEFF/, "");
            this.tail.byteOffset += lastNl + 1;
            const normalized = text.endsWith("\r\n")
              ? text.slice(0, -2)
              : text.endsWith("\n")
                ? text.slice(0, -1)
                : text;
            const prevStepCount = this.tail.feed.stepCount;
            for (const line of normalized.split(/\r?\n/)) {
              const idx = this.tail.lineIndex++;
              this.tail.feed.feedLine(line, idx, updatedAt);
            }
            if (isIncrementalTick) this.incrementalReads += 1;
            const finalized = await this.enrichIncrementalMetadata(this.tail.feed.finalize());
            candidateSteps = finalized.steps.slice(prevStepCount);
            updateMeta = { userPrompts: finalized.userPrompts, turns: finalized.turns, subagentRuns: finalized.subagentRuns };
          } else if (!isIncrementalTick && info.size > 0) {
            // Initial file may lack a trailing newline; fall back without advancing offset yet.
            this.fullReparses += 1;
            const parsed = await this.parseFile();
            candidateSteps = parsed.steps;
            updateMeta = { userPrompts: parsed.userPrompts, turns: parsed.turns, subagentRuns: parsed.subagentRuns };
          } else {
            candidateSteps = [];
          }
        } else {
          candidateSteps = [];
        }
      } else {
        this.fullReparses += 1;
        const parsed = await this.parseFile();
        candidateSteps = parsed.steps;
        updateMeta = { userPrompts: parsed.userPrompts, turns: parsed.turns, subagentRuns: parsed.subagentRuns };
      }

      if (this.stopped) return;
      const added = candidateSteps.filter((step) => {
        if (this.seen.has(step.id)) return false;
        this.seen.add(step.id);
        step.index = this.nextIndex++;
        return true;
      });
      this.fingerprint = stamp;
      const subagentFingerprint = JSON.stringify(updateMeta?.subagentRuns ?? []);
      const turnsFingerprint = JSON.stringify([updateMeta?.turns ?? [], updateMeta?.userPrompts ?? []]);
      const subagentsChanged = updateMeta && subagentFingerprint !== this.subagentFingerprint;
      const turnsChanged = updateMeta && turnsFingerprint !== this.turnsFingerprint;
      if (updateMeta) {
        this.subagentFingerprint = subagentFingerprint;
        this.turnsFingerprint = turnsFingerprint;
      }
      if (added.length || subagentsChanged || turnsChanged) this.options.onSteps(added, updateMeta);
    } catch {
      if (!this.stopped) this.options.onError?.();
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    clearInterval(this.poll);
    clearTimeout(this.debounce);
  }
}
