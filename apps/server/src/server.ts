import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { detectLanguage, scanCodeGraph } from "@thought-tour/code-graph";
import { computeTrajectoryDiff, type NarratorChatInput } from "@thought-tour/narrator";
import {
  AgentSessionWatcher, discoverAgentSessions, parseAgentSessionFile, readRepositoryText,
  RepositoryPathError, resolveAllowedAgentSessionPath, runLocalGuidedTask, runOpenCotTask
} from "@thought-tour/trace-ingest";
import {
  buildSessionOtelTrace,
  type AgentSourceId,
  type ChatMessage,
  type CodeGraph,
  type FileContentResponse,
  type ReasoningEffort,
  type SessionForkOrigin,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { SESSION_ID } from "./session-history.js";
import { dataObject, InputError, WorkbenchState, type StateOptions } from "./state.js";

const DEFAULT_PORT = 4318;

/** Resolves the static web bundle directory across source/ESM and bundled CJS VSIX builds. */
function resolveDefaultWebDist(): string {
  if (process.env.THOUGHT_TOUR_WEB_DIST) return process.env.THOUGHT_TOUR_WEB_DIST;
  const base = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
  const bundled = resolve(base, "../web");
  if (existsSync(resolve(bundled, "index.html"))) return bundled;
  return resolve(base, "../../web/dist");
}

const BODY_LIMIT = 64 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".wasm": "application/wasm"
};

export interface ServerOptions extends StateOptions {
  port?: number;
  repoRoot?: string;
  webDist?: string;
}

export interface ThoughtTourServer {
  server: Server;
  state: WorkbenchState;
  port: number;
  url: string;
  close(): Promise<void>;
}

function loopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function requestAllowed(req: IncomingMessage): boolean {
  try {
    const host = req.headers.host;
    if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)
      || !loopback(new URL("http://" + host).hostname)) return false;
    if (!req.headers.origin) return true;
    const origin = new URL(req.headers.origin);
    return (["http:", "https:"].includes(origin.protocol) && loopback(origin.hostname))
      || ["vscode-webview:", "vscode:", "vscode-insiders:"].includes(origin.protocol);
  } catch { return false; }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"] && !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"])) {
    req.resume();
    throw new InputError("Expected application/json", 415);
  }
  if (Number(req.headers["content-length"]) > BODY_LIMIT) {
    req.resume();
    throw new InputError("Request body too large", 413);
  }
  const buffers: Buffer[] = [];
  let size = 0;
  // Drain oversized bodies while dropping buffered input so the HTTP status can still be returned.
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= BODY_LIMIT) buffers.push(chunk);
  }
  if (size > BODY_LIMIT) throw new InputError("Request body too large", 413);
  try { return dataObject(JSON.parse(Buffer.concat(buffers).toString("utf8"))); }
  catch { throw new InputError("A valid JSON object is required"); }
}

function requiredText(value: unknown, key: string, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new InputError("Invalid " + key);
  }
  return value.trim();
}

function optionalInteger(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InputError(`Invalid ${field}: expected an integer between ${min} and ${max}`);
  }
  return value;
}

function relativeRepositoryPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\\:]/.test(value)) return;
  const sensitive = /^(?:\.(?:git|dsh|claude|codex|gemini|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;
  if (value.split("/").some((part) => !part || part === "." || part === ".." || sensitive.test(part))) return;
  return value;
}

const REASONING_EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);

function optionalText(value: unknown, field: string, max = 4096): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    throw new InputError("Invalid " + field);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new InputError("Invalid " + field);
  return value;
}

function optionalReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !REASONING_EFFORTS.has(value as ReasoningEffort)) {
    throw new InputError("Invalid reasoningEffort");
  }
  return value as ReasoningEffort;
}

function actorResult(steps: readonly TourStep[]): Pick<ChatMessage, "content" | "reasoning" | "stepRange"> {
  const latest = [...steps].reverse();
  const summary = latest.find((step) => step.actionKind === "summary" && step.assistantText)?.assistantText;
  const plan = latest.find((step) => step.toolName === "propose_edit")?.toolOutputPreview;
  const evidence = steps.slice(-5).map((step) => step.toolSummary).join("\n");
  return {
    content: (summary || plan || evidence || "No exploration steps were recorded.").slice(0, 8_000),
    reasoning: latest.find((step) => step.rawReasoning)?.rawReasoning.slice(0, 4_000),
    stepRange: steps.length ? { from: steps[0].index, to: steps[steps.length - 1].index } : undefined
  };
}

function priorExploration(session: TourSession): string {
  if (!session.steps.length) return "";
  const dossier = session.dossier;
  const subGoals = dossier?.subGoals?.slice(0, 6).map((g) => `[${g.status}] ${g.title}`).join("; ");
  const gaps = dossier?.coverageGaps?.slice(0, 4).map((g) => `${g.area}: ${g.reason}`).join("; ");
  const pivots = dossier?.structuredPivots?.slice(0, 4).map((p) => `#${p.stepIndex + 1} ${p.summary}`).join("; ");
  return [
    dossier?.goal || session.task,
    dossier?.summary,
    subGoals ? `Sub-goals: ${subGoals}` : "",
    gaps ? `Coverage gaps: ${gaps}` : "",
    pivots ? `Pivots: ${pivots}` : "",
    dossier?.keyFiles.slice(0, 8).map(({ file }) => file).join(", "),
    ...session.steps.slice(-8).map((step) => [
      `Step ${step.index + 1}`, step.primaryFile, (step.narrator.whatFound || step.toolSummary).slice(0, 260)
    ].filter(Boolean).join(" · "))
  ].filter(Boolean).join("\n");
}

async function narratorFile(repoRoot: string, relPath: string, focusLine?: number): Promise<NarratorChatInput["currentFile"]> {
  try {
    const file = await readRepositoryText(repoRoot, relPath);
    const lines = file.content.split(/\r?\n/);
    const focus = Math.min(lines.length, focusLine ?? 1);
    const first = Math.max(1, Math.min(focus - 45, lines.length - 119));
    const last = Math.min(lines.length, first + 119);
    const snippet = lines.slice(first - 1, last).map((line) => line.slice(0, 1000));
    let size = snippet.reduce((total, line) => total + line.length + 1, 0);
    let start = 0;
    let end = snippet.length;
    while (size > 10_000) {
      if (focus - first - start > first + end - 1 - focus) size -= snippet[start++].length + 1;
      else size -= snippet[--end].length + 1;
    }
    return { relPath: file.relPath, startLine: first + start, focusLine: focus, content: snippet.slice(start, end).join("\n") };
  } catch {
    // Dissection can proceed from the trace if the path is unsafe or the file is unavailable.
    return undefined;
  }
}

async function workspace(path: string): Promise<CodeGraph> {
  try { return await scanCodeGraph(path); }
  catch { throw new InputError("Workspace directory is unavailable", 400); }
}

async function agentSessionPath(
  path: string,
  state: WorkbenchState
): Promise<{ canonical: string; agent: AgentSourceId }> {
  const resolved = await resolveAllowedAgentSessionPath(path, state.agentHomes);
  if (!resolved) throw new InputError("Session log is unavailable", 404);
  return resolved;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function serveWeb(pathname: string, root: string, res: ServerResponse, state: WorkbenchState): Promise<boolean> {
  const canonical = await realpath(root).catch(() => "");
  if (!canonical) return false;
  let urlPath: string;
  try { urlPath = decodeURIComponent(pathname); }
  catch { throw new InputError("Invalid URL path"); }
  if (urlPath.includes("\0") || urlPath.includes("\\")) throw new InputError("Invalid URL path");
  const requested = resolve(canonical, "." + urlPath);
  if (requested !== canonical && !inside(canonical, requested)) throw new InputError("Forbidden path", 403);
  for (const candidate of [requested, resolve(canonical, "index.html")]) {
    const path = await realpath(candidate).catch(() => "");
    if (!path || !inside(canonical, path) || !(await stat(path).catch(() => null))?.isFile()) continue;
    const type = Object.hasOwn(MIME, extname(path)) ? MIME[extname(path)] : "application/octet-stream";
    const content = await readFile(path);
    res.writeHead(200, { "Content-Type": type, "X-Content-Type-Options": "nosniff" });
    res.end(type.includes("charset") || type === "image/svg+xml" ? state.redact(content.toString("utf8")) : content);
    return true;
  }
  return false;
}

export async function startServer(options: ServerOptions = {}): Promise<ThoughtTourServer> {
  const webDistDir = options.webDist ?? resolveDefaultWebDist();
  const state = await WorkbenchState.create(options);
  if (options.repoRoot) await state.setGraph(await workspace(options.repoRoot));
  let workspaceBusy = false;
  let startingTask = false;
  let taskTicket = 0;
  let closing = false;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    function json(status: number, payload: unknown) {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(JSON.stringify(state.safe(payload)));
    }
    if (!requestAllowed(req)) return json(403, { error: "Only local requests are allowed" });
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Vary", "Origin");
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (method === "OPTIONS" && path.startsWith("/api/")) {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type"
      });
      res.end();
      return;
    }
    if (method === "GET" && path === "/api/health") return json(200, { ok: true });
    if (method === "GET" && path === "/api/state") {
      await Promise.all([state.refreshProviders(), state.refreshSkills()]);
      return json(200, state.snapshot());
    }
    if (method === "GET" && path === "/api/skills") {
      await state.refreshSkills();
      return json(200, { skills: state.skillSummaries() });
    }
    if (method === "GET" && path === "/api/telemetry") {
      return json(200, { telemetry: state.session?.telemetry ?? null });
    }
    if (method === "GET" && path === "/api/session/otel") {
      if (!state.session) throw new InputError("No active session", 404);
      return json(200, buildSessionOtelTrace(state.session));
    }
    if (method === "GET" && path === "/api/memory") {
      const query = optionalText(url.searchParams.get("query") ?? undefined, "query", 512);
      const fileParam = optionalText(url.searchParams.get("file") ?? undefined, "file", 512);
      const focusFiles = fileParam ? fileParam.split(",").map((f) => f.trim()).filter(Boolean) : undefined;
      return json(200, await state.recallRepoMemory(query, focusFiles));
    }
    if (method === "POST" && path === "/api/memory/distill") {
      return json(200, await state.distillActiveSessionMemory());
    }
    const memoryEntry = /^\/api\/memory\/([^/]+)$/.exec(path);
    if (memoryEntry && method === "DELETE") {
      let id: string;
      try { id = decodeURIComponent(memoryEntry[1]); }
      catch { throw new InputError("Invalid memory ID"); }
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) throw new InputError("Invalid memory ID");
      const deleted = await state.deleteRepoMemory(id);
      if (!deleted) throw new InputError("Memory entry not found", 404);
      return json(200, { ok: true, id });
    }
    if (path === "/api/config") {
      if (method === "POST") {
        const body = await readJson(req);
        await state.update(body.config ?? body);
      } else if (method === "GET") await state.refreshProviders();
      else throw new InputError("Method not allowed", 405);
      return json(200, state.configResponse());
    }
    if (method === "GET" && path === "/api/files") {
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const { searchParams } = url;
      if (searchParams.has("path") || searchParams.has("relPath")) {
        throw new InputError("The file list covers the selected workspace");
      }
      const response = await state.workspaceFiles(graph).catch(() => {
        throw new InputError("Workspace directory is unavailable", 404);
      });
      return json(200, response);
    }
    if (method === "GET" && path === "/api/file") {
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const relPath = requiredText(url.searchParams.get("relPath"), "relPath");
      try {
        await state.refreshProviders();
        const file = await readRepositoryText(graph.repoRoot, relPath);
        const response: FileContentResponse = {
          ...file, language: detectLanguage(file.relPath),
          totalLines: file.content ? file.content.split(/\r?\n/).length : 0
        };
        return json(200, response);
      } catch (error) {
        if (error instanceof RepositoryPathError) throw new InputError("File is outside allowed workspace paths", 403);
        throw new InputError("File is unavailable or is not supported text", 404);
      }
    }
    if (method === "GET" && (path === "/api/agent/sessions" || path === "/api/dsh/sessions")) {
      await state.refreshProviders();
      const includeEmpty = url.searchParams.get("includeEmpty") === "true";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)) throw new InputError("Invalid limit");
      const rawAgents = url.searchParams.get("agent");
      const allowedAgents = new Set<AgentSourceId>(["dsh", "claude-code", "codex", "gemini-cli"]);
      const agents = rawAgents
        ? rawAgents.split(",").map((item) => item.trim()).filter(Boolean) as AgentSourceId[]
        : undefined;
      if (agents?.some((item) => !allowedAgents.has(item))) throw new InputError("Invalid agent filter");
      return json(200, { sessions: await discoverAgentSessions(state.agentHomes, { agents, includeEmpty, limit }) });
    }
    if (method === "GET" && path === "/api/sessions") {
      return json(200, { sessions: await state.listSavedSessions() });
    }
    const savedSessionDiff = /^\/api\/sessions\/([^/]+)\/diff$/.exec(path);
    if (savedSessionDiff && method === "GET") {
      let candidateId: string;
      try { candidateId = decodeURIComponent(savedSessionDiff[1]); }
      catch { throw new InputError("Invalid session ID"); }
      if (!SESSION_ID.test(candidateId)) throw new InputError("Invalid session ID");
      const rawCompareTo = url.searchParams.get("compareTo");
      const compareTo = rawCompareTo && rawCompareTo.trim() ? rawCompareTo.trim() : undefined;
      if (compareTo && !SESSION_ID.test(compareTo)) throw new InputError("Invalid compareTo session ID");
      const candidate = await state.loadSessionSnapshot(candidateId);
      if (!candidate) throw new InputError("Saved session not found", 404);
      const baselineId = compareTo || candidate.forkOrigin?.parentSessionId;
      if (!baselineId) throw new InputError("No baseline session to compare against", 400);
      const baseline = await state.loadSessionSnapshot(baselineId);
      if (!baseline) throw new InputError("Baseline session not found", 404);
      return json(200, { diff: computeTrajectoryDiff(baseline, candidate, state.graph) });
    }
    const savedSessionOtel = /^\/api\/sessions\/([^/]+)\/otel$/.exec(path);
    if (savedSessionOtel && method === "GET") {
      let targetId: string;
      try { targetId = decodeURIComponent(savedSessionOtel[1]); }
      catch { throw new InputError("Invalid session ID"); }
      if (!SESSION_ID.test(targetId)) throw new InputError("Invalid session ID");
      const target = await state.loadSessionSnapshot(targetId);
      if (!target) throw new InputError("Saved session not found", 404);
      return json(200, buildSessionOtelTrace(target));
    }
    const savedSession = /^\/api\/sessions\/([^/]+)(\/load)?$/.exec(req.url?.split("?", 1)[0] ?? "");
    if (savedSession && method === "POST" && savedSession[2]) {
      if (workspaceBusy || startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      workspaceBusy = true;
      try {
        return json(200, await state.loadSavedSession(savedSession[1]));
      } finally {
        workspaceBusy = false;
      }
    }
    if (savedSession && method === "DELETE" && !savedSession[2]) {
      await state.deleteSavedSession(savedSession[1]);
      return json(200, { ok: true });
    }
    if (method === "POST" && (path === "/api/workspace/scan" || path === "/api/agent/import" || path === "/api/dsh/import")) {
      if (workspaceBusy || startingTask) throw new InputError("A workspace operation is already in progress", 409);
      workspaceBusy = true;
      try {
        const body = await readJson(req);
        const isImport = path === "/api/agent/import" || path === "/api/dsh/import";
        await state.refreshProviders(isImport);
        if (path === "/api/workspace/scan") {
          const graph = await workspace(requiredText(body.repoRoot, "repoRoot"));
          if (closing) throw new InputError("Server is closing", 503);
          await state.setGraph(graph);
          return json(200, { graph });
        }
        const liveWatch = body.liveWatch ?? false;
        if (typeof liveWatch !== "boolean") throw new InputError("Invalid liveWatch");
        const override = body.repoRootOverride === undefined || body.repoRootOverride === ""
          ? undefined : requiredText(body.repoRootOverride, "repoRootOverride");
        const { canonical: logPath, agent } = await agentSessionPath(requiredText(body.logPath, "logPath"), state);
        const initialGraphHint = override
          ? (state.graph?.repoRoot === override ? state.graph : undefined)
          : state.graph;
        let { meta, steps, userPrompts } = await parseAgentSessionFile(logPath, initialGraphHint, agent)
          .catch(() => { throw new InputError("Could not parse agent session log", 422); });
        const graph = override
          ? (state.graph?.repoRoot === override ? state.graph : await workspace(override))
          : meta.cwd && isAbsolute(meta.cwd)
            ? (state.graph?.repoRoot === meta.cwd ? state.graph : await workspace(meta.cwd).catch(() => null))
            : null;
        const importGraph = graph ?? (!meta.cwd ? state.graph : null);
        if (importGraph && importGraph !== initialGraphHint && importGraph.repoRoot !== initialGraphHint?.repoRoot) {
          ({ meta, steps, userPrompts } = await parseAgentSessionFile(logPath, importGraph, agent)
            .catch(() => { throw new InputError("Could not parse agent session log", 422); }));
        }
        if (closing) throw new InputError("Server is closing", 503);
        await state.setGraph(importGraph);
        const sourceKind = agent === "dsh"
          ? (liveWatch ? "dsh-live" : "dsh-replay")
          : (liveWatch ? "agent-live" : "agent-replay");
        const session = await state.newSession({
          title: meta.title, task: userPrompts[0] || meta.title, repoRoot: importGraph?.repoRoot ?? meta.cwd,
          sourceKind, agentSource: agent, status: liveWatch ? "watching" : "completed",
          actorModel: meta.model, dshLogPath: logPath
        }, steps, userPrompts);
        let importedAssistant: ChatMessage | undefined;
        function refreshImportedRun(triggerDossier: boolean) {
          if (!session.steps.length) return;
          const summary = { ...actorResult(session.steps), model: session.actorModel, status: "ready" as const };
          if (importedAssistant) state.updateChatMessage(session, "actor", importedAssistant.id, summary);
          else {
            state.appendChatMessage(session, { channel: "actor", role: "user", content: session.task });
            importedAssistant = state.appendChatMessage(session, { channel: "actor", role: "assistant", ...summary });
          }
          if (triggerDossier) state.refreshDossier(session);
        }
        refreshImportedRun(true);
        if (liveWatch) {
          let publishPending = Promise.resolve();
          const watcher = new AgentSessionWatcher(logPath, {
            agent,
            graph: importGraph,
            initialSteps: steps,
            onSteps: (added) => {
              publishPending = publishPending.then(async () => {
                if (state.session !== session || state.watcher !== watcher) return;
                await state.refreshProviders();
                if (state.session !== session || state.watcher !== watcher) return;
                state.addStepsBatch(session, added);
                refreshImportedRun(false);
              }).catch(() => undefined);
            }
          });
          state.watcher = watcher;
          watcher.start();
        }
        return json(200, { session, graph: state.graph });
      } finally {
        workspaceBusy = false;
      }
    }
    function startActorBackgroundRun(params: {
      session: TourSession;
      task: string;
      graph: CodeGraph;
      endpoint: Awaited<ReturnType<WorkbenchState["endpoint"]>>;
      assistantMessage: ChatMessage;
      maxSteps?: number;
      priorMessages?: Array<{ role: "user" | "assistant"; content: string }>;
      priorExploredSummary?: string;
      forkPrefixSteps?: readonly TourStep[];
      forkGuidance?: string;
      repoMemoryContext?: string;
    }): void {
      const { session, task, graph, endpoint, assistantMessage } = params;
      const controller = new AbortController();
      state.abort = controller;
      const turnSteps: TourStep[] = [];
      const input = {
        task,
        repoRoot: graph.repoRoot,
        graph,
        signal: controller.signal,
        maxSteps: params.maxSteps,
        priorMessages: params.priorMessages,
        priorExploredSummary: params.priorExploredSummary,
        stepOffset: session.steps.length,
        ...(params.repoMemoryContext ? { repoMemoryContext: params.repoMemoryContext } : {}),
        ...(params.forkPrefixSteps !== undefined ? { forkPrefixSteps: params.forkPrefixSteps } : {}),
        ...(params.forkGuidance !== undefined ? { forkGuidance: params.forkGuidance } : {}),
        onStep: (step: TourStep) => {
          if (controller.signal.aborted || state.session !== session) return;
          turnSteps.push(step);
          state.addStep(session, step);
        }
      };
      const run = endpoint
        ? runOpenCotTask({
          ...input, endpoint, redact: state.redact,
          onTelemetry: (entry) => {
            state.recordTelemetry(session, entry);
          },
          onDelta: ({ textDelta, reasoningDelta }) => {
            if (!controller.signal.aborted) {
              state.appendChatDelta(session, "actor", assistantMessage.id, { contentDelta: textDelta, reasoningDelta });
            }
          }
        })
        : runLocalGuidedTask(input);
      function finish(error?: string) {
        if (closing || state.session !== session) return;
        const result = actorResult(turnSteps);
        if (controller.signal.aborted) error = "Actor turn stopped";
        state.updateChatMessage(session, "actor", assistantMessage.id, {
          ...result, content: error || result.content, status: error ? "error" : "ready"
        });
        if (!controller.signal.aborted) {
          state.setStatus(session, error ? "error" : "completed", error);
          state.refreshDossier(session);
        } else if (session.status === "stopped" && turnSteps.length) state.refreshDossier(session);
      }
      void run.then(() => finish(), (error) => {
        const detail = error instanceof Error ? state.redact(error.message) : "";
        const rawCause = error instanceof Error
          ? (error.cause instanceof Error
              ? error.cause.message
              : typeof error.cause === "object" && error.cause !== null && "code" in error.cause
                ? String((error.cause as { code?: unknown }).code ?? "")
                : "")
          : "";
        const cause = rawCause ? state.redact(rawCause) : "";
        if (detail) console.error("[actor]", cause ? `${detail} (${cause})` : detail);
        const status = /\(HTTP \d{3}\)/.exec(detail)?.[0];
        finish(
          endpoint
            ? `The actor endpoint could not complete the task${status ? " " + status : ""}`
            : "The local explorer could not complete the task"
        );
      }).finally(() => {
        if (state.abort === controller) state.abort = undefined;
      }).catch(() => undefined);
    }

    if (method === "POST" && (path === "/api/tasks/run" || path === "/api/chat/actor")) {
      if (workspaceBusy || startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++taskTicket;
      startingTask = true;
      try {
        const body = await readJson(req);
        const isChat = path === "/api/chat/actor";
        const task = isChat ? requiredText(body.message, "message", 8_000) : requiredText(body.task, "task", 12_000);
        const reset = !isChat || optionalBoolean(body.reset, "reset");
        const mode = body.mode === undefined ? "auto" : body.mode;
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided") throw new InputError("Invalid task mode");
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 60);
        await Promise.all([state.refreshProviders(), state.refreshSkills()]);
        const endpoint = mode === "local-guided" ? null : await state.endpoint("actor");
        if (mode === "open-cot-api" && !endpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== taskTicket) throw new InputError("Task start was cancelled", 409);
        const sourceKind = endpoint ? "open-cot-api" : "local-guided";
        const priorSession = !reset && state.session?.repoRoot === graph.repoRoot ? state.session : null;
        const session = priorSession ?? await state.newSession({
          title: task.split(/\r?\n/, 1)[0].slice(0, 120), task, repoRoot: graph.repoRoot,
          sourceKind, status: "running", actorModel: endpoint?.model
        });
        if (closing || ticket !== taskTicket) {
          if (!priorSession) state.setStatus(session, "stopped");
          throw new InputError("Task start was cancelled", 409);
        }
        const priorMessages = session.actorMessages?.filter(({ status }) => status !== "pending" && status !== "error")
          .slice(-10).map(({ role, content }) => ({ role, content }));
        const priorExploredSummary = priorExploration(session);
        const repoMemoryContext = endpoint ? await state.promptRepoMemoryContext(task) : "";
        if (closing || ticket !== taskTicket) throw new InputError("Task start was cancelled", 409);
        if (priorSession) state.startActorTurn(session, task, sourceKind, endpoint?.model);
        const userMessage = state.appendChatMessage(session, { channel: "actor", role: "user", content: task });
        const assistantMessage = state.appendChatMessage(session, {
          channel: "actor", role: "assistant", content: "", status: "pending", model: endpoint?.model
        });
        json(202, { session, userMessage, assistantMessage });
        startActorBackgroundRun({
          session,
          task,
          graph,
          endpoint,
          assistantMessage,
          maxSteps,
          priorMessages,
          priorExploredSummary,
          repoMemoryContext
        });
        return;
      } finally {
        startingTask = false;
      }
    }
    if (method === "POST" && path === "/api/session/fork") {
      if (workspaceBusy || startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++taskTicket;
      startingTask = true;
      try {
        const body = await readJson(req);
        const sourceSessionId = optionalText(body.sourceSessionId, "sourceSessionId", 120);
        if (sourceSessionId && !SESSION_ID.test(sourceSessionId)) throw new InputError("Invalid sourceSessionId");
        const sourceSession = sourceSessionId
          ? await state.loadSessionSnapshot(sourceSessionId)
          : state.session ? state.safe(structuredClone(state.session)) : null;
        if (!sourceSession) {
          throw new InputError(sourceSessionId ? "Source session not found" : "No active session to fork", sourceSessionId ? 404 : 409);
        }
        if (sourceSession.repoRoot !== graph.repoRoot) {
          throw new InputError("Active workspace does not match source session repository", 409);
        }
        const forkStepIndex = optionalInteger(body.forkStepIndex, "forkStepIndex", 0, sourceSession.steps.length);
        if (forkStepIndex === undefined) throw new InputError("forkStepIndex is required");
        const guidance = optionalText(body.guidance, "guidance", 4_000);
        const mode = body.mode === undefined ? "auto" : body.mode;
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided") throw new InputError("Invalid task mode");
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 60);
        const actorModelOverride = optionalText(body.actorModel, "actorModel", 200);
        if (actorModelOverride && /[\x00-\x1f]/.test(actorModelOverride)) throw new InputError("Invalid actorModel");
        const reasoningEffortOverride = optionalReasoningEffort(body.reasoningEffort);

        await Promise.all([state.refreshProviders(), state.refreshSkills()]);
        const baseEndpoint = mode === "local-guided" ? null : await state.endpoint("actor");
        if (mode === "open-cot-api" && !baseEndpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== taskTicket) throw new InputError("Task start was cancelled", 409);

        const effectiveEndpoint = baseEndpoint
          ? {
              ...baseEndpoint,
              ...(actorModelOverride ? { model: actorModelOverride } : {}),
              ...(reasoningEffortOverride ? { reasoningEffort: reasoningEffortOverride } : {})
            }
          : null;
        const sourceKind = effectiveEndpoint ? "open-cot-api" : "local-guided";
        const prefixSteps = structuredClone(sourceSession.steps.slice(0, forkStepIndex));
        const forkOrigin: SessionForkOrigin = {
          parentSessionId: sourceSession.id,
          parentTitle: sourceSession.title,
          forkedFromStepIndex: forkStepIndex,
          parentTotalSteps: sourceSession.steps.length,
          ...(guidance ? { guidance } : {}),
          ...(actorModelOverride ? { overrideModel: actorModelOverride } : {}),
          ...(reasoningEffortOverride ? { overrideReasoningEffort: reasoningEffortOverride } : {}),
          createdAt: new Date().toISOString()
        };
        const baseTitle = (sourceSession.title || sourceSession.task || "Untitled").replace(/^Fork #\d+\s*·\s*/, "");
        const title = `Fork #${forkStepIndex + 1} · ${baseTitle}`.slice(0, 120);
        const task = sourceSession.task || sourceSession.title || "Forked exploration";

        const session = await state.newSession({
          title,
          task,
          repoRoot: graph.repoRoot,
          sourceKind,
          status: "running",
          actorModel: effectiveEndpoint?.model,
          forkOrigin
        }, prefixSteps);
        if (closing || ticket !== taskTicket) {
          state.setStatus(session, "stopped");
          throw new InputError("Task start was cancelled", 409);
        }

        const userPrompt = guidance
          ? `[Fork #${forkStepIndex + 1}] ${guidance}`
          : `[Fork #${forkStepIndex + 1}] 从第 #${forkStepIndex + 1} 步重跑`;
        const userMessage = state.appendChatMessage(session, { channel: "actor", role: "user", content: userPrompt });
        const assistantMessage = state.appendChatMessage(session, {
          channel: "actor", role: "assistant", content: "", status: "pending", model: effectiveEndpoint?.model
        });

        json(202, { session, parentSessionId: sourceSession.id, userMessage, assistantMessage });
        startActorBackgroundRun({
          session,
          task,
          graph,
          endpoint: effectiveEndpoint,
          assistantMessage,
          maxSteps,
          forkPrefixSteps: prefixSteps,
          forkGuidance: guidance
        });
        return;
      } finally {
        startingTask = false;
      }
    }
    if (method === "POST" && path === "/api/session/analyze") {
      const body = await readJson(req);
      await state.refreshSkills();
      if (workspaceBusy) throw new InputError("A workspace operation is already in progress", 409);
      const skillId = body.skillId === undefined ? undefined : state.validateSkillId(body.skillId);
      const forceLlm = optionalBoolean(body.forceLlm, "forceLlm");
      const session = state.session ?? await state.ensureIdleSession(state.graph?.repoRoot ?? "");
      if (skillId) state.selectSkill(session, skillId);
      await state.analyzeSession(session, forceLlm);
      if (state.session !== session) throw new InputError("Session changed during analysis", 409);
      return json(200, { dossier: session.dossier ?? null, activeSkillId: session.activeSkillId });
    }
    if (method === "POST" && path === "/api/chat/narrator") {
      const body = await readJson(req);
      await state.refreshSkills();
      if (workspaceBusy) throw new InputError("A workspace operation is already in progress", 409);
      const question = requiredText(body.message, "message", 8_000);
      const skillId = body.skillId === undefined ? undefined : state.validateSkillId(body.skillId);
      const stepIndex = optionalInteger(body.stepIndex, "stepIndex", -1);
      const focusLine = optionalInteger(body.focusLine, "focusLine", 1);
      const relPath = body.relPath === undefined ? undefined : requiredText(body.relPath, "relPath");
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const current = state.session?.repoRoot === graph.repoRoot ? state.session : undefined;
      const idleStep = stepIndex === 0 && !current?.steps.length;
      if (stepIndex !== undefined && stepIndex >= 0 && !idleStep && !current?.steps[stepIndex]) {
        throw new InputError("Step not found", 404);
      }
      const session = current ?? await state.ensureIdleSession(graph.repoRoot);
      if (skillId) state.selectSkill(session, skillId);
      const activeStep = session.steps[stepIndex ?? session.activeStepIndex];
      const skill = state.skill(session.activeSkillId);
      const dossier = session.dossier ?? state.analyzeInstant(session);
      const contextPath = relPath ?? activeStep?.primaryFile;
      const signal = state.narratorChatAbort.signal;
      const history = session.narratorMessages?.slice();
      const messageContext = { skillId: skill.id, contextStepIndex: activeStep?.index, contextFile: contextPath };
      const userMessage = state.appendChatMessage(session, { ...messageContext, channel: "narrator", role: "user", content: question });
      const pending = state.appendChatMessage(session, { ...messageContext, channel: "narrator", role: "assistant", content: "", status: "pending" });
      const [config, currentFile] = await Promise.all([
        state.narratorConfig(session),
        contextPath
          ? narratorFile(
              graph.repoRoot,
              contextPath,
              focusLine ?? (contextPath === activeStep?.primaryFile ? activeStep?.focusRange?.startLine : undefined)
            )
          : undefined
      ]);
      if (signal.aborted || state.session !== session) throw new InputError("Session changed during chat", 409);
      const context = state.safe({
        question,
        skill,
        dossier,
        activeStep,
        currentFile,
        history,
        recentSteps: session.steps.slice(-8),
        allSteps: session.steps
      });
      const reply = await state.narrator.chat({
        ...context,
        graph,
        readFileLines: async (fileRelPath, startLine, endLine) => {
          try {
            const loaded = await readRepositoryText(graph.repoRoot, fileRelPath);
            const lines = loaded.content.split(/\r?\n/);
            const from = Math.max(1, Math.trunc(startLine));
            const to = Math.min(lines.length, Math.max(from, Math.trunc(endLine)));
            const body = lines
              .slice(from - 1, to)
              .map((line, i) => `${from + i}: ${line.slice(0, 500)}`)
              .join("\n");
            return state.redact(body);
          } catch {
            return null;
          }
        },
        onToolTrace: (trace) => {
          if (!signal.aborted) {
            state.appendChatToolTrace(session, "narrator", pending.id, state.safe(trace));
          }
        },
        onDelta: (delta) => {
          if (!signal.aborted) state.appendChatDelta(session, "narrator", pending.id, { contentDelta: delta });
        }
      }, config, signal);
      if (signal.aborted || state.session !== session) throw new InputError("Session changed during chat", 409);
      const assistantMessage = state.updateChatMessage(session, "narrator", pending.id, {
        content: reply.content,
        model: reply.model,
        toolTraces: reply.toolTraces,
        grounding: reply.grounding,
        status: "ready"
      });
      return json(200, { session, userMessage, assistantMessage });
    }
    if (method === "POST" && path === "/api/tasks/stop") {
      ++taskTicket;
      state.stop();
      return json(200, { session: state.session });
    }
    if (method === "POST" && path === "/api/session/clear") {
      if (workspaceBusy || startingTask) throw new InputError("An operation is already in progress", 409);
      workspaceBusy = true;
      try {
        await state.clearSession();
        return json(200, { ok: true, session: null });
      } finally {
        workspaceBusy = false;
      }
    }
    const step = /^\/api\/steps\/(\d+)\/(select|narrate)$/.exec(path);
    if (method === "POST" && step) {
      const index = Number(step[1]);
      const session = state.session;
      if (!session || !session.steps[index]) throw new InputError("Step not found", 404);
      if (step[2] === "select") {
        state.select(index);
        return json(200, { activeStepIndex: session.activeStepIndex, liveFollow: session.liveFollow });
      }
      await state.narrate(session, index);
      return json(200, { stepIndex: index, narrator: session.steps[index].narrator });
    }
    if (method === "GET" && !/^\/(?:api|ws)(?:\/|$)/.test(path)
      && await serveWeb(path, webDistDir, res, state)) return;
    json(404, { error: "Not found" });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      const status = error instanceof InputError ? error.status : 500;
      const message = error instanceof InputError ? error.message : "Internal server error";
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(state.safe({ error: message })));
    });
  });
  server.requestTimeout = 120_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  server.on("upgrade", (req, socket, head) => {
    if (closing || req.url?.split("?")[0] !== "/ws" || !requestAllowed(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client, req));
  });
  wss.on("connection", (socket) => {
    state.clients.set(socket, null);
    state.send(socket, state.sessionEvent());
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      state.clients.delete(socket);
      state.broadcast({ type: "clients.status", clients: state.clientsStatus });
    });
    socket.on("message", (raw, binary) => {
      if (binary) return;
      try {
        const command = dataObject(JSON.parse(raw.toString()));
        const session = state.session;
        switch (command.type) {
          case "client.hello":
            if (command.role === "web" || command.role === "vscode") state.setClientRole(socket, command.role);
            break;
          case "nav.select":
            if (typeof command.stepIndex === "number") state.select(command.stepIndex);
            break;
          case "nav.next":
          case "nav.prev":
            if (session?.steps.length) {
              const direction = command.type === "nav.next" ? 1 : -1;
              state.select(Math.min(session.steps.length - 1, Math.max(0, session.activeStepIndex + direction)));
            }
            break;
          case "nav.liveFollow":
            if (typeof command.liveFollow === "boolean") state.follow(command.liveFollow);
            break;
          case "editor.focus": {
            const relPath = relativeRepositoryPath(command.relPath);
            if (!relPath) break;
            const startLine = optionalInteger(command.startLine, "startLine", 1);
            const endLine = optionalInteger(command.endLine, "endLine", 1);
            if (startLine !== undefined && endLine !== undefined && endLine < startLine) break;
            state.broadcast({ type: "editor.focus", relPath, startLine, endLine });
            break;
          }
        }
      } catch {
        // Ignore malformed commands.
      }
    });
  });

  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? DEFAULT_PORT, "127.0.0.1", () => {
        server.removeListener("error", reject);
        accept();
      });
    });
  } catch (error) {
    wss.close();
    await state.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server has no TCP address");
  const port = address.port;
  let closed: Promise<void> | undefined;
  return {
    server, state, port, url: "http://127.0.0.1:" + port,
    close() {
      if (closed) return closed;
      closing = true;
      const persistence = state.close();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      const http = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
      closed = Promise.all([persistence, http]).then(() => undefined);
      server.closeAllConnections();
      return closed;
    }
  };
}

export { startServer as createThoughtTourServer };
