import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { computeBlastRadius } from "@thought-tour/code-graph";
import type { CodeGraph, DshSessionSummary, FocusRange, SearchHit, StepActionKind, StepPhase, TourStep } from "@thought-tour/shared";
import { getDshHome } from "./dsh-credentials.js";
import { describeExploration, MAX_DISCOVERED_CANDIDATES, relativeRepositoryPath } from "./repository-tools.js";
import { readSessionText } from "./zstd.js";

type Data = Record<string, unknown>;
type ParsedSession = { meta: DshSessionSummary; steps: TourStep[]; userPrompts: string[] };

export const DSH_LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const PACKED = new Set(["assistant/chunk", "reasoning-chunks", "text-chunks", "tool-call-chunks"]);
const TOOL_KINDS: Record<string, [StepPhase, StepActionKind]> = {
  read: ["read", "read"], read_file: ["read", "read"],
  grep: ["search", "grep"], search_code: ["search", "grep"],
  glob: ["search", "glob"], list_files: ["search", "glob"],
  edit: ["edit", "edit"], apply_patch: ["edit", "edit"],
  write: ["edit", "write"], write_file: ["edit", "write"],
  bash: ["command", "bash"], exec: ["command", "bash"],
  inspect_dependencies: ["read", "deps"], todo_write: ["plan", "summary"], propose_edit: ["plan", "summary"]
};

function obj(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}
function first(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "";
}
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join("\n");
  if (value !== undefined && value !== null) {
    const item = obj(value);
    const nested = item.text ?? item.output ?? item.content ?? item.message;
    return nested === undefined ? JSON.stringify(value) : text(nested);
  }
  return "";
}
function args(value: unknown): Data {
  if (typeof value !== "string") return obj(value);
  try { return obj(JSON.parse(value)); } catch { return {}; }
}
function iso(value: unknown, fallback: string): string {
  if (typeof value !== "number" && typeof value !== "string") return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}
function positive(value: unknown): number | undefined {
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
}
function pathInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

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

export async function parseDshSessionFile(logPath: string, graph?: CodeGraph | null): Promise<ParsedSession> {
  const path = resolve(logPath);
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("Session log is not a file");
  const updatedAt = info.mtime.toISOString();
  const meta: DshSessionSummary = {
    sessionId: basename(dirname(path)), logPath: path, title: "", cwd: "", fileSize: info.size, updatedAt
  };
  const steps: TourStep[] = [];
  const graphIds = new Set(graph?.nodes.map((node) => node.id));
  const pending = new Map<string, { name: string; input: Data; reasoning: string; assistant: string }>();
  const completed = new Set<string>();
  let reasoning = "";
  let assistant = "";
  const userPrompts: string[] = [];

  function normalize(candidate: string): string | undefined {
    const clean = candidate.trim().replace(/^["']|["']$/g, "");
    if (!clean || clean.includes("\0") || clean.includes("\\") || /^(?:[a-z]:|\/dev\/null|https?:\/\/)/i.test(clean)) return;
    const workspace = graph?.repoRoot || meta.cwd;
    if (!workspace && isAbsolute(clean)) return;
    const root = workspace || process.cwd();
    const sourceRoot = isAbsolute(meta.cwd) ? meta.cwd : root;
    const abs = resolve(sourceRoot, clean);
    try {
      if (pathInside(root, abs)) return relativeRepositoryPath(root, abs);
      // An override may point to a different checkout of the same repository.
      if (graph && pathInside(sourceRoot, abs)) {
        const rebased = relativeRepositoryPath(sourceRoot, abs);
        if (graphIds.has(rebased)) return rebased;
      }
    } catch { return undefined; }
  }

  function hits(output: unknown, preview: string): SearchHit[] {
    const value = obj(output);
    const details = obj(value.details);
    const items = Array.isArray(output) ? output : value.matches ?? value.hits ?? value.results ?? details.matches ?? details.hits;
    const results: SearchHit[] = [];
    if (Array.isArray(items)) {
      for (const item of items) {
        const match = obj(item);
        const file = normalize(first(match.file, match.path, match.filePath));
        if (file) results.push({ file, line: positive(match.line ?? match.lineNumber), preview: first(match.preview, match.text, match.content).slice(0, 250) });
        if (results.length >= 100) break;
      }
    }
    if (results.length) return results;
    let sectionFile: string | undefined;
    for (const row of preview.split(/\r?\n/)) {
      const match = /^(.*?):(\d+)(?::|:\s+|\s|$)(.*)$/.exec(row.trim());
      if (match) {
        const file = normalize(match[1]);
        if (file) results.push({ file, line: positive(match[2]), preview: match[3].trim().slice(0, 250) });
      } else if (/^[^#\s].+\.[\w-]+$/.test(row.trim())) {
        sectionFile = normalize(row.trim());
      } else {
        const numbered = /^\s*(\d+)[:|]\s*(.*)$/.exec(row);
        if (sectionFile && numbered) results.push({ file: sectionFile, line: positive(numbered[1]), preview: numbered[2].slice(0, 250) });
      }
      if (results.length >= 100) break;
    }
    return results;
  }

  function scopedListing(name: string, input: Data, output: unknown, preview: string): string[] {
    const selector = first(input.path, input.directory, input.cwd);
    // A glob can narrow the workspace through its literal directory prefix.
    const wildcard = /[*?\[\]{}]/u;
    function literalParent(pattern: string): string {
      const literal = pattern.split(wildcard, 1)[0];
      return literal.slice(0, literal.lastIndexOf("/") + 1);
    }
    const explicitPath = name === "glob" && wildcard.test(selector) ? literalParent(selector) : selector;
    const explicitScope = normalize(explicitPath);
    const sourceRoot = isAbsolute(meta.cwd) ? meta.cwd : graph?.repoRoot || process.cwd();
    const resolvedPath = resolve(sourceRoot, explicitPath);
    const atRoot = resolvedPath === resolve(sourceRoot) || resolvedPath === graph?.repoRoot;
    const scope = explicitScope ?? (name === "glob" && atRoot ? normalize(literalParent(first(input.pattern, input.glob))) : undefined);
    if (!scope) return [];

    const data = obj(output);
    const listed = Array.isArray(output) ? output : data.files ?? data.matches ?? obj(data.details).files;
    const rows = Array.isArray(listed) ? listed : preview.split(/\r?\n/);
    const files = new Set<string>();
    const withinScope = (file: string) => file === scope || file.startsWith(scope + "/");
    for (const row of rows) {
      const raw = (typeof row === "string" ? row : first(obj(row).file, obj(row).path, obj(row).filePath)).trim();
      let file = normalize(raw);
      if (explicitScope && file && !withinScope(file) && !isAbsolute(raw)) {
        const rebased = normalize(scope + "/" + raw);
        if (rebased && (!graphIds.has(file) || graphIds.has(rebased))) file = rebased;
      }
      if (!file || !withinScope(file)) continue;
      if (!graphIds.has(file) && !/^[^:]+\.[\w-]+$/u.test(raw)) continue;
      files.add(file);
      if (files.size >= MAX_DISCOVERED_CANDIDATES) break;
    }
    return [...files];
  }

  function emit(step: Omit<TourStep, "index" | "narrator" | "blastRadiusFiles">) {
    const blast = graph && step.primaryFile && graphIds.has(step.primaryFile)
      ? computeBlastRadius(graph, step.primaryFile).downstream : [];
    steps.push({
      ...step, index: steps.length, blastRadiusFiles: blast,
      narrator: { source: "heuristic", status: "pending", title: step.toolSummary, why: "", whatFound: "" }
    });
  }

  function trackCall(record: Data): void {
    const fn = obj(record.function);
    const id = first(record.toolCallId, record.callId, record.tool_call_id, record.id);
    const name = first(record.toolName, record.name, fn.name);
    if (!id || !name || completed.has(id)) return;
    const current = pending.get(id);
    pending.set(id, {
      name,
      input: { ...current?.input, ...args(record.args ?? record.arguments ?? record.input ?? record.parameters ?? fn.arguments) },
      reasoning: current?.reasoning || reasoning, assistant: current?.assistant || assistant
    });
  }

  function result(record: Data, timestamp: string, ordinal: number) {
    const id = first(record.toolCallId, record.callId, record.tool_call_id, record.id);
    if (id && completed.has(id)) return;
    const call = pending.get(id);
    const output = record.result ?? record.output ?? record.content ?? record.text;
    const name = call?.name ?? first(record.toolName, record.name);
    if (!name) return;
    if (id) {
      completed.add(id);
      pending.delete(id);
    }
    const input = call?.input ?? args(record.args ?? record.input);
    const kind = name.toLowerCase();
    const [phase, actionKind] = Object.hasOwn(TOOL_KINDS, kind)
      ? TOOL_KINDS[kind] : ["command", "summary"] as const;
    const outputText = text(output);
    const preview = actionKind === "glob" ? outputText : outputText.slice(0, 24_000);
    const searchHits = actionKind === "grep" ? hits(output, preview) : undefined;
    const diffFiles = (actionKind === "edit" || actionKind === "write")
      ? [...(preview + "\n" + first(input.patch, input.diff)).matchAll(/^(?:\*\*\* (?:Update|Add|Delete) File: |(?:\+\+\+|---) [ab]\/)([^\t\r\n]+)/gm)].map((m) => m[1])
      : [];
    const proposed = kind === "propose_edit" && Array.isArray(input.files) ? input.files.slice(0, 20) : [];
    const pathArgs = [input.filePath, input.file_path, input.path, input.filename, input.file, ...diffFiles, ...proposed]
      .flatMap((path) => typeof path === "string" ? normalize(path) ?? [] : []);
    const files = actionKind === "glob" ? scopedListing(kind, input, output, preview) : [...new Set(pathArgs)];
    const [file] = files;
    let focusRange: FocusRange | undefined;
    if (actionKind === "read" && file) {
      const numbered = [...preview.matchAll(/^[ \t]*(\d+)[:|\t]/gm)];
      const start = positive(input.offset ?? input.startLine ?? input.start_line) ?? positive(numbered[0]?.[1]) ?? 1;
      const limit = positive(input.limit);
      const last = positive(numbered.at(-1)?.[1]);
      const node = graph?.nodes.find((n) => n.id === file);
      const end = positive(input.endLine ?? input.end_line) ?? last ?? (limit ? start + limit - 1 : node?.lineCount);
      const endLine = Math.max(start, Math.min(end ?? start, node?.lineCount || Infinity, limit ? start + limit - 1 : Infinity));
      const symbolName = first(input.symbolName, input.symbol_name)
        || node?.symbols.find((symbol) => symbol.startLine <= endLine && symbol.endLine >= start)?.name;
      focusRange = { startLine: start, endLine, symbolName };
    } else if (actionKind === "edit" || actionKind === "write") {
      const diff = /@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(preview + "\n" + first(input.patch, input.diff));
      const start = positive(diff?.[1] ?? input.startLine ?? input.line);
      if (start) focusRange = { startLine: start, endLine: start + (positive(diff?.[2]) ?? 1) - 1 };
    }
    const exploration = describeExploration(graph, actionKind, files, { toolName: kind, focusRange, searchHits });
    const targetFiles = exploration.transitionLabel ? exploration.discoveredFiles.map((signal) => signal.file) : files;
    const primaryFile = targetFiles[0];
    const searchLine = actionKind === "grep" ? exploration.discoveredFiles[0]?.line : undefined;
    if (searchLine) focusRange = { startLine: searchLine, endLine: searchLine };
    const argument = first(input.pattern, input.query, input.command);
    emit({
      id: "tool:" + (id || ordinal), timestamp, phase, actionKind, toolName: name,
      toolArgs: input, toolSummary: [name, primaryFile || argument.slice(0, 120)].filter(Boolean).join(" "),
      toolOutputPreview: actionKind === "glob" ? preview : preview.slice(0, 4000), rawReasoning: call?.reasoning ?? reasoning,
      assistantText: (call?.assistant ?? assistant) || undefined, targetFiles, primaryFile, focusRange, searchHits, ...exploration
    });
  }

  const lines = (await readSessionText(path)).replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let outer: Data;
    try { outer = obj(JSON.parse(line)); } catch { continue; }
    const header = obj(outer.header);
    const entry = obj(outer.entry);
    const body = { ...outer, ...header, ...entry, ...obj(outer.data), ...obj(outer.payload) };
    const msg = obj(body.message);
    const type = first(outer.type, outer.kind, outer.event, body.type, body.kind);
    if (PACKED.has(type) || PACKED.has(first(body.type, body.kind))) continue;
    const timestamp = iso(body.timestamp ?? body.createdAt ?? body.ts, updatedAt);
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
      const prompt = first(text(content), body.text).trim();
      if (prompt) {
        // Keep the original goal and the most recent questions for session analysis.
        if (userPrompts.length === 10) userPrompts.splice(1, 1);
        userPrompts.push(prompt.slice(0, 12_000));
      }
      continue;
    }
    if (type === "assistant/message" || type === "assistant" || role === "assistant") {
      const blocks = Array.isArray(content) ? content.map(obj) : [];
      reasoning = [first(msg.reasoning_content, msg.reasoning, body.reasoning_content, body.reasoning),
        ...blocks.filter((b) => ["reasoning", "thinking"].includes(first(b.type, b.kind)))
          .map((b) => first(b.reasoning, b.thinking, b.text, b.content))].filter(Boolean).join("\n").slice(0, 16_000);
      assistant = [typeof content === "string" ? content : first(msg.text, body.text),
        ...blocks.filter((b) => first(b.type, b.kind) === "text").map((b) => first(b.text, b.content))]
        .filter(Boolean).join("\n").slice(0, 16_000);
      const calls = [...blocks.filter((b) => ["tool-call", "toolCall", "tool_call"].includes(first(b.type, b.kind))),
        ...(Array.isArray(msg.tool_calls ?? body.tool_calls) ? (msg.tool_calls ?? body.tool_calls) as Data[] : [])];
      for (const call of calls) trackCall(obj(call));
      if (!calls.length && (reasoning || assistant)) {
        emit({
          id: "message:" + index, timestamp, phase: assistant ? "plan" : "think",
          actionKind: assistant ? "summary" : "thought", toolSummary: assistant ? "Assistant summary" : "Assistant reasoning",
          rawReasoning: reasoning, assistantText: assistant || undefined, targetFiles: [], discoveredFiles: []
        });
      }
      continue;
    }
    if (type === "tool/call" || type === "tool-call") trackCall({ ...body, ...obj(body.toolCall ?? body.call) });
    if (type === "tool/result" || type === "tool-result" || role === "toolResult" || role === "tool") {
      result({ ...body, ...msg, ...obj(body.toolResult) }, timestamp, index);
    }
  }

  meta.title ||= userPrompts[0]?.split(/\r?\n/, 1)[0].slice(0, 120) || meta.sessionId;
  meta.stepCountHint = steps.length;
  return { meta, steps, userPrompts };
}

export interface DshSessionWatcherOptions {
  graph?: CodeGraph | null;
  onSteps: (steps: TourStep[]) => void;
  initialSteps?: TourStep[];
  onError?: () => void;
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

  constructor(private readonly logPath: string, private readonly options: DshSessionWatcherOptions) {
    this.seen = new Set(options.initialSteps?.map((s) => s.id));
    this.nextIndex = options.initialSteps?.length ?? 0;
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
      const { steps } = await parseDshSessionFile(this.logPath, this.options.graph);
      if (this.stopped) return;
      const added = steps.filter((step) => {
        if (this.seen.has(step.id)) return false;
        this.seen.add(step.id);
        step.index = this.nextIndex++;
        return true;
      });
      this.fingerprint = stamp;
      if (added.length) this.options.onSteps(added);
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
