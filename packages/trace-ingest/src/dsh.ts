import { watch, type FSWatcher } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { CodeGraph, ConversationTurnSummary, DshSessionSummary, TourStep } from "@thought-tour/shared";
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
import { readSessionText } from "./zstd.js";

export interface IncrementalSessionFeed {
  readonly stepCount: number;
  feedLine(line: string, lineIndex: number, updatedAt: string): void;
  finalize(): ParsedAgentSession;
}

export const DSH_LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const PACKED = new Set(["assistant/chunk", "reasoning-chunks", "text-chunks", "tool-call-chunks"]);

async function filesIn(path: string, directories: boolean): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) =>
      directories ? e.isDirectory() : e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

export async function discoverDshSessions(
  dshHome = getDshHome(), { includeEmpty = false, limit }: { includeEmpty?: boolean; limit?: number } = {}
): Promise<DshSessionSummary[]> {
  const base = join(dshHome, "sessions");
  const candidates: Array<{ path: string; mtime: number }> = [];
  for (const workspace of await filesIn(base, true)) {
    for (const id of await filesIn(join(base, workspace), true)) {
      const dir = join(base, workspace, id);
      const logs = (await filesIn(dir, false)).flatMap((name) => {
        const match = DSH_LOG_NAME.exec(name);
        return match ? [{ name, version: Number(match[1] ?? 0), compressed: Boolean(match[2]) }] : [];
      });
      logs.sort((a, b) => b.version - a.version || Number(b.compressed) - Number(a.compressed));
      if (!logs[0]) continue;
      const path = join(dir, logs[0].name);
      const info = await lstat(path).catch(() => null);
      if (info?.isFile()) candidates.push({ path, mtime: info.mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  const sessions: DshSessionSummary[] = [];
  const max = limit === undefined ? Infinity : Math.max(0, Math.trunc(limit));
  for (const { path } of candidates) {
    if (sessions.length >= max) break;
    try {
      const { meta } = await parseDshSessionFile(path);
      if (!includeEmpty && meta.fileSize < 2048 && !meta.stepCountHint) continue;
      sessions.push(meta);
    } catch {
      // The session may be in the middle of a write or have been removed.
    }
  }
  return sessions;
}

export function createDshSessionFeed(
  logPath: string,
  fileSize: number,
  updatedAt: string,
  graph?: CodeGraph | null
): IncrementalSessionFeed {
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
      }
      const content = msg.content ?? body.content;
      const role = first(msg.role, body.role);
      if (type === "user/message" || type === "user" || role === "user") {
        acc.addUserPrompt(first(extractText(content), body.text), timestamp);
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
        acc.recordResult({
          id: first(merged.toolCallId, merged.callId, merged.tool_call_id, merged.id),
          name: first(merged.toolName, merged.name),
          input: parseArgs(merged.args ?? merged.input),
          output: merged.result ?? merged.output ?? merged.content ?? merged.text,
          timestamp,
          ordinal: index
        });
      }
    },
    finalize() {
      return acc.finalize();
    }
  };
}

export async function parseDshSessionFile(logPath: string, graph?: CodeGraph | null): Promise<ParsedAgentSession> {
  const path = resolve(logPath);
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("Session log is not a file");
  const updatedAt = info.mtime.toISOString();
  const feed = createDshSessionFeed(path, info.size, updatedAt, graph);
  const lines = (await readSessionText(path)).replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    feed.feedLine(line, index, updatedAt);
  }
  return feed.finalize();
}

export interface DshSessionWatchUpdateMeta {
  userPrompts: string[];
  turns?: ConversationTurnSummary[];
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
            const finalized = this.tail.feed.finalize();
            candidateSteps = finalized.steps.slice(prevStepCount);
            updateMeta = { userPrompts: finalized.userPrompts, turns: finalized.turns };
          } else if (!isIncrementalTick && info.size > 0) {
            // Initial file may lack a trailing newline; fall back without advancing offset yet.
            this.fullReparses += 1;
            const parsed = await this.parseFile();
            candidateSteps = parsed.steps;
            updateMeta = { userPrompts: parsed.userPrompts, turns: parsed.turns };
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
        updateMeta = { userPrompts: parsed.userPrompts, turns: parsed.turns };
      }

      if (this.stopped) return;
      const added = candidateSteps.filter((step) => {
        if (this.seen.has(step.id)) return false;
        this.seen.add(step.id);
        step.index = this.nextIndex++;
        return true;
      });
      this.fingerprint = stamp;
      if (added.length) this.options.onSteps(added, updateMeta);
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
