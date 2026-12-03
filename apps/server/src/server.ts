import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { detectLanguage, scanCodeGraph } from "@thought-tour/code-graph";
import {
  discoverDshSessions, DSH_LOG_NAME, DshSessionWatcher, listWorkspaceFiles, parseDshSessionFile, readRepositoryText,
  RepositoryPathError, runLocalGuidedTask, runOpenCotTask
} from "@thought-tour/trace-ingest";
import type { CodeGraph, FileContentResponse } from "@thought-tour/shared";
import { dataObject, InputError, WorkbenchState, type StateOptions } from "./state.js";

const DEFAULT_PORT = 4318;
const WEB_DIST = fileURLToPath(new URL("../../web/dist/", import.meta.url));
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

function requestAllowed(req: IncomingMessage, ws = false): boolean {
  try {
    const host = req.headers.host;
    if (!host || !loopback(new URL("http://" + host).hostname)) return false;
    if (!req.headers.origin) return true;
    const origin = new URL(req.headers.origin);
    return (["http:", "https:"].includes(origin.protocol) && loopback(origin.hostname))
      || (ws && ["vscode-webview:", "vscode:","vscode-insiders:"].includes(origin.protocol));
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

async function workspace(path: string): Promise<CodeGraph> {
  try { return await scanCodeGraph(path); }
  catch { throw new InputError("Workspace directory is unavailable", 400); }
}

async function sessionPath(path: string): Promise<string> {
  if (!DSH_LOG_NAME.test(basename(path))) throw new InputError("Expected a DSH session log filename");
  const canonical = await realpath(path).catch(() => "");
  if (!canonical || !DSH_LOG_NAME.test(basename(canonical))) throw new InputError("Session log is unavailable", 404);
  if (!(await stat(canonical)).isFile()) throw new InputError("Session log is unavailable", 404);
  return canonical;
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
  const state = await WorkbenchState.create(options);
  if (options.repoRoot) state.setGraph(await workspace(options.repoRoot));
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
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type"
      });
      res.end();
      return;
    }
    if (method === "GET" && path === "/api/health") return json(200, { ok: true });
    if (method === "GET" && path === "/api/state") {
      await state.refreshProviders();
      return json(200, state.snapshot());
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
      const response = await listWorkspaceFiles(graph).catch(() => {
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
    if (method === "GET" && path === "/api/dsh/sessions") {
      await state.refreshProviders();
      const includeEmpty = url.searchParams.get("includeEmpty") === "true";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)) throw new InputError("Invalid limit");
      return json(200, { sessions: await discoverDshSessions(state.dshHome, { includeEmpty, limit }) });
    }
    if (method === "POST" && (path === "/api/workspace/scan" || path === "/api/dsh/import")) {
      if (workspaceBusy || startingTask) throw new InputError("A workspace operation is already in progress", 409);
      workspaceBusy = true;
      try {
        const body = await readJson(req);
        await state.refreshProviders();
        if (path === "/api/workspace/scan") {
          const graph = await workspace(requiredText(body.repoRoot, "repoRoot"));
          if (closing) throw new InputError("Server is closing", 503);
          state.setGraph(graph);
          return json(200, { graph });
        }
        const liveWatch = body.liveWatch ?? false;
        if (typeof liveWatch !== "boolean") throw new InputError("Invalid liveWatch");
        const override = body.repoRootOverride === undefined || body.repoRootOverride === ""
          ? undefined : requiredText(body.repoRootOverride, "repoRootOverride");
        const logPath = await sessionPath(requiredText(body.logPath, "logPath"));
        let { meta, steps } = await parseDshSessionFile(logPath)
          .catch(() => { throw new InputError("Could not parse DSH session log", 422); });
        const graph = override ? await workspace(override) : meta.cwd && isAbsolute(meta.cwd)
          ? await workspace(meta.cwd).catch(() => null) : null;
        const importGraph = graph ?? (!meta.cwd ? state.graph : null);
        if (importGraph) ({ meta, steps } = await parseDshSessionFile(logPath, importGraph)
          .catch(() => { throw new InputError("Could not parse DSH session log", 422); }));
        if (closing) throw new InputError("Server is closing", 503);
        if (importGraph) state.setGraph(importGraph);
        else state.graph = null;
        const session = state.newSession({
          title: meta.title, task: meta.title, repoRoot: importGraph?.repoRoot ?? meta.cwd,
          sourceKind: liveWatch ? "dsh-live" : "dsh-replay", status: liveWatch ? "watching" : "completed",
          actorModel: meta.model, dshLogPath: logPath
        }, steps);
        if (liveWatch) {
          let publishPending = Promise.resolve();
          const watcher = new DshSessionWatcher(logPath, {
            graph: importGraph, initialSteps: steps,
            onSteps: (added) => {
              publishPending = publishPending.then(async () => {
                if (state.session !== session || state.watcher !== watcher) return;
                await state.refreshProviders();
                if (state.session !== session || state.watcher !== watcher) return;
                for (const step of added) state.addStep(session, step);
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
    if (method === "POST" && path === "/api/tasks/run") {
      if (workspaceBusy || startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++taskTicket;
      startingTask = true;
      try {
        const body = await readJson(req);
        const task = requiredText(body.task, "task", 12_000);
        const mode = body.mode ?? "auto";
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided") throw new InputError("Invalid task mode");
        const maxSteps = body.maxSteps;
        if (maxSteps !== undefined && (typeof maxSteps !== "number" || !Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > 40)) {
          throw new InputError("maxSteps must be an integer between 1 and 40");
        }
        await state.refreshProviders();
        const endpoint = mode === "local-guided" ? null : await state.endpoint("actor");
        if (mode === "open-cot-api" && !endpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== taskTicket) throw new InputError("Task start was cancelled", 409);
        const session = state.newSession({
          title: task.split(/\r?\n/, 1)[0].slice(0, 120), task, repoRoot: graph.repoRoot,
          sourceKind: endpoint ? "open-cot-api" : "local-guided", status: "running", actorModel: endpoint?.model
        });
        const controller = new AbortController();
        state.abort = controller;
        const input = {
          task, repoRoot: graph.repoRoot, graph, signal: controller.signal,
          onStep: (step: Parameters<WorkbenchState["addStep"]>[1]) => {
            if (!controller.signal.aborted) state.addStep(session, step);
          }
        };
        json(202, { session });
        const run = endpoint
          ? runOpenCotTask({ ...input, endpoint, maxSteps, redact: state.redact })
          : runLocalGuidedTask(input);
        void run.then(() => {
          if (!controller.signal.aborted) state.setStatus(session, "completed");
        }, () => {
          if (!controller.signal.aborted) state.setStatus(session, "error",
            endpoint ? "The actor endpoint could not complete the task" : "The local explorer could not complete the task");
        }).finally(() => {
          if (state.abort === controller) state.abort = undefined;
        });
        return;
      } finally {
        startingTask = false;
      }
    }
    if (method === "POST" && path === "/api/tasks/stop") {
      ++taskTicket;
      state.stop();
      return json(200, { session: state.session });
    }
    if (method === "POST" && path === "/api/session/clear") {
      if (workspaceBusy || startingTask) throw new InputError("An operation is already in progress", 409);
      state.clearSession();
      return json(200, { ok: true, session: null });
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
      && await serveWeb(path, options.webDist ?? WEB_DIST, res, state)) return;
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
  server.requestTimeout = 30_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  server.on("upgrade", (req, socket, head) => {
    if (closing || req.url?.split("?")[0] !== "/ws" || !requestAllowed(req, true)) {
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
        }
      } catch {
        // Malformed navigation messages have no effect on shared state.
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
    state.close();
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
      state.close();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      closed = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
      server.closeAllConnections();
      return closed;
    }
  };
}

export { startServer as createThoughtTourServer };
