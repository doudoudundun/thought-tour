import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, request, type ServerResponse } from "node:http";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readRepositoryText, RepositoryPathError } from "@thought-tour/trace-ingest";
import {
  DOSSIER_RULE_VERSION,
  validateOtelTracePayload,
  type ChatMessage,
  type CodeGraph,
  type DshSessionSummary,
  type DualModelConfigSummary,
  type OtelExportTraceServiceRequest,
  type RepoMemoryValidationResult,
  type SavedSessionSummary,
  type ServerWsEvent,
  type StepPinnedNote,
  type TourSession,
  type TourStep,
  type TrajectoryDiffReport,
  type WorkbenchStateResponse,
  type WorkspaceFilesResponse
} from "@thought-tour/shared";
import { startServer, type ThoughtTourServer } from "./server.js";

const MANUAL_FIXTURE = "test-fixture-manual-secret";
const DSH_FIXTURE = "test-fixture-dsh-secret";
const HEADER_FIXTURE = "test-fixture-provider-header";
let root: string;
let repo: string;
let configPath: string;
let dshHome: string;
let webDist: string;
let app: ThoughtTourServer;
let hasEscapeFileSymlink = false;
const clients: WebSocket[] = [];
const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

async function tryFileSymlink(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") {
      return false;
    }
    throw err;
  }
}

beforeEach(async () => {
  for (const key of [
    "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
    "GOOGLE_API_KEY", "DASHSCOPE_API_KEY", "MOONSHOT_API_KEY", "SILICONFLOW_API_KEY", "OLLAMA_API_KEY",
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "GOOGLE_GEMINI_BASE_URL"
  ]) {
    vi.stubEnv(key, "");
  }
  root = await mkdtemp(join(import.meta.dirname, ".fixture-"));
  repo = join(root, "repo");
  configPath = join(root, "config/config.json");
  dshHome = join(root, "dsh");
  webDist = join(root, "web");
  await Promise.all([mkdir(repo), mkdir(dshHome), mkdir(webDist)]);
  await writeFile(join(repo, "index.ts"), 'import { load } from "./load.js";\nexport default load;\n');
  await writeFile(join(repo, "load.ts"), 'export function load() {\n  return "workspace fixture";\n}\n');
  await writeFile(join(root, "outside.ts"), "outside workspace");
  hasEscapeFileSymlink = await tryFileSymlink(join(root, "outside.ts"), join(repo, "escape.ts"));
  await writeFile(join(webDist, "index.html"), "<!doctype html><main>Fixture app</main>");
  await writeFile(join(webDist, "app.js"), 'console.log("fixture");');
  app = await startServer({ port: 0, configPath, dshHome, webDist });
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function get(path: string) { return fetch(app.url + path); }
function post(path: string, value: unknown = {}) {
  return fetch(app.url + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value)
  });
}
async function socket(role: "vscode" | "web") {
  const conn = new WebSocket(app.url.replace(/^http/, "ws") + "/ws");
  clients.push(conn);
  const events: ServerWsEvent[] = [];
  conn.on("message", (message) => events.push(JSON.parse(message.toString())));
  await once(conn, "open");
  conn.send(JSON.stringify({ type: "client.hello", role }));
  return { conn, events };
}

function testSteps(count: number): TourStep[] {
  return Array.from({ length: count }, (_, index) => ({
    id: "step:" + index, index, timestamp: new Date().toISOString(), phase: "read", actionKind: "read",
    toolSummary: "Read step " + index, rawReasoning: "", targetFiles: ["load.ts"], primaryFile: "load.ts",
    blastRadiusFiles: [], narrator: { source: "heuristic", status: "pending", title: "", why: "", whatFound: "" }
  }));
}

describe("ThoughtTour server", () => {
  it("serves health, scans source, confines file access and serves the built SPA", async () => {
    expect(await (await get("/api/health")).json()).toEqual({ ok: true });
    const scan = await post("/api/workspace/scan", { repoRoot: repo });
    expect(scan.status).toBe(200);
    expect((await scan.json() as { graph: CodeGraph }).graph.edges).toHaveLength(1);
    const file = await get("/api/file?relPath=load.ts");
    expect(await file.json()).toMatchObject({ relPath: "load.ts", language: "typescript", totalLines: 4 });
    const blockedTargets = [
      "../outside.ts",
      ...(hasEscapeFileSymlink ? ["escape.ts"] : []),
      join(root, "outside.ts"),
      "foo\\..\\outside.ts"
    ];
    for (const target of blockedTargets) {
      expect((await get("/api/file?relPath=" + encodeURIComponent(target))).status).toBe(403);
    }
    expect(await (await get("/tour/new")).text()).toContain("Fixture app");
    expect((await get("/app.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await get("/api/unknown")).status).toBe(404);
    expect((await fetch(app.url + "/api/state", { headers: { Origin: "https://remote.invalid" } })).status).toBe(403);
  });

  it("checks exact local origins for HTTP and WS, including explicit Vite origins", async () => {
    const devOrigin = "http://localhost:5173";
    const envOrigin = "https://configured.example";
    vi.stubEnv("THOUGHT_TOUR_ALLOWED_ORIGINS", " " + envOrigin + ",http://127.0.0.1:5199");
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, webDist, allowedOrigins: [devOrigin] });
    const wsUrl = app.url.replace(/^http/, "ws") + "/ws";

    for (const origin of ["http://localhost:3000", "vscode-webview://test", "vscode://workbench", "vscode-insiders://workbench"]) {
      const blocked = await fetch(app.url + "/api/health", { headers: { Origin: origin } });
      expect(blocked.status).toBe(403);
      expect(blocked.headers.has("access-control-allow-origin")).toBe(false);
      const conn = new WebSocket(wsUrl, { origin });
      clients.push(conn);
      conn.on("error", () => undefined);
      const [, rejected] = await once(conn, "unexpected-response");
      rejected.resume();
      expect(rejected.statusCode).toBe(403);
      expect(rejected.headers["access-control-allow-origin"]).toBeUndefined();
    }

    for (const origin of [app.url, "http://localhost:" + app.port, "https://[::1]:" + app.port, devOrigin, envOrigin]) {
      const allowed = await fetch(app.url + "/api/health", { headers: { Origin: origin } });
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("access-control-allow-origin")).toBe(origin);
      const conn = new WebSocket(wsUrl, { origin });
      clients.push(conn);
      await once(conn, "open");
    }

    for (const [host, origin, status] of [
      ["localhost:5173", devOrigin, 200],
      ["localhost:3000", "http://localhost:3000", 403],
      ["remote.invalid", devOrigin, 403]
    ] as const) {
      const req = request(app.url + "/api/health", { headers: { Origin: origin, Host: host } });
      const response = once(req, "response");
      req.end();
      const [result] = await response;
      result.resume();
      expect(result.statusCode).toBe(status);
    }
  });

  it("does not reuse manual keys or headers for another endpoint, API style, or role", async () => {
    const received: Array<{ path?: string; auth?: string; header?: string | string[]; key?: string | string[] }> = [];
    const remote = createServer((req, res) => {
      received.push({
        path: req.url, auth: req.headers.authorization, header: req.headers["x-provider-token"],
        key: req.headers["x-api-key"]
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    });
    remote.listen(0, "127.0.0.1");
    await once(remote, "listening");
    try {
      const address = remote.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture address");
      const origin = "http://127.0.0.1:" + address.port;
      const baseUrl = origin + "/original";
      expect((await post("/api/config", { actor: {
        source: "manual", baseUrl, apiKey: MANUAL_FIXTURE, model: "first",
        headers: { "x-provider-token": HEADER_FIXTURE }
      } })).status).toBe(200);
      const probe = async (patch: Record<string, unknown>) => {
        expect((await post("/api/providers/models", { source: "manual", role: "actor", baseUrl, ...patch })).status).toBe(200);
        return received.at(-1);
      };
      expect(await probe({ baseUrl: baseUrl + "/" })).toMatchObject({
        path: "/original/models", auth: "Bearer " + MANUAL_FIXTURE, header: HEADER_FIXTURE
      });
      for (const patch of [{ baseUrl: origin + "/new" }, { apiStyle: "openai-responses" }, { role: undefined }]) {
        expect(await probe(patch)).toMatchObject({ auth: undefined, header: undefined, key: undefined });
      }
      expect(await probe({ baseUrl: origin + "/new", headers: { "x-provider-token": "explicit" }, apiKey: "new-key" }))
        .toMatchObject({ auth: "Bearer new-key", header: "explicit" });

      expect((await post("/api/config", { actor: { model: "second", baseUrl: baseUrl + "/" } })).status).toBe(200);
      const savedActor = async () => JSON.parse(await readFile(configPath, "utf8")).actor;
      expect(await savedActor()).toMatchObject({ model: "second", apiKey: MANUAL_FIXTURE, headers: { "x-provider-token": HEADER_FIXTURE } });
      expect((await post("/api/config", { actor: { apiStyle: "openai-responses" } })).status).toBe(200);
      expect(await savedActor()).toMatchObject({ apiKey: "" });
      expect(await savedActor()).not.toHaveProperty("headers");
      expect((await post("/api/config", { actor: { apiKey: MANUAL_FIXTURE, headers: { "x-provider-token": HEADER_FIXTURE } } })).status).toBe(200);
      expect((await post("/api/config", { actor: { baseUrl: origin + "/new" } })).status).toBe(200);
      const saved = await savedActor();
      expect(saved).toMatchObject({ baseUrl: origin + "/new", apiKey: "" });
      expect(saved).not.toHaveProperty("headers");
    } finally {
      remote.close();
      remote.closeAllConnections();
    }
  });

  it("blocks sensitive repository names and canonical roots under sensitive directories", async () => {
    for (const path of [".claude", ".codex"]) await mkdir(join(repo, path));
    const sensitiveFiles = [".claude/settings.json", ".codex/auth.json", "secrets.json"];
    for (const path of sensitiveFiles) await writeFile(join(repo, path), "secret fixture");
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    for (const path of sensitiveFiles) {
      expect((await get("/api/file?relPath=" + encodeURIComponent(path))).status).toBe(403);
      await expect(readRepositoryText(repo, path)).rejects.toBeInstanceOf(RepositoryPathError);
    }
    const alias = join(repo, "config-alias");
    await symlink(join(repo, ".claude"), alias, DIR_SYMLINK_TYPE);
    await expect(readRepositoryText(alias, "settings.json")).rejects.toBeInstanceOf(RepositoryPathError);
  });

  it("redacts full attachment and pinned note values before applying character limits", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    await post("/api/config", { actor: { apiKey: MANUAL_FIXTURE }, narrator: { enabled: false } });
    await app.state.newSession({
      title: "Redaction", task: "Redaction", repoRoot: repo, sourceKind: "local-guided", status: "completed"
    }, testSteps(1));
    const crossing = (limit: number) => "a".repeat(limit - 10) + MANUAL_FIXTURE;
    const expected = (limit: number) => "a".repeat(limit - 10) + "[redacted]";
    const chat = vi.spyOn(app.state.narrator, "chat").mockResolvedValue({ content: "Reply", source: "heuristic" });
    expect((await post("/api/chat/narrator", {
      message: "Inspect attachment",
      attachments: [{ kind: "file", name: "sample.txt", textContent: crossing(60_000) }]
    })).status).toBe(200);
    expect(chat.mock.calls[0][0].attachments?.[0].textContent).toBe(expected(60_000));
    const note = await post("/api/steps/0/notes", { content: crossing(12_000), question: crossing(1_000) });
    expect(note.status).toBe(200);
    const payload = await note.json() as { note: StepPinnedNote };
    expect(payload.note).toMatchObject({ content: expected(12_000), question: expected(1_000) });
  });

  it("relays only valid editor focus events to both workbench clients", async () => {
    const web = await socket("web");
    const vscode = await socket("vscode");
    const first = { type: "editor.focus", relPath: "src/load.ts", startLine: 2, endLine: 4 };
    const last = { type: "editor.focus", relPath: "index.ts" };

    web.conn.send(JSON.stringify({ ...first, ignored: "not relayed" }));
    for (const overrides of [
      { relPath: 42 }, { relPath: "/outside.ts" }, { relPath: "../outside.ts" },
      { relPath: "src/../index.ts" }, { relPath: "src\\..\\index.ts" }, { relPath: "a\0.ts" },
      { relPath: ".dsh/profiles/config.yaml" }, { relPath: "fixtures/.env.local" },
      { relPath: "fixtures/.credentials.yaml" }, { relPath: "fixtures/key.pem" },
      { startLine: 0 }, { startLine: 1.5 }, { endLine: "5" }, { endLine: 1 }
    ]) {
      web.conn.send(JSON.stringify({ ...first, ...overrides }));
    }
    web.conn.send(JSON.stringify(last));

    await vi.waitFor(() => {
      for (const { events } of [web, vscode]) {
        expect(events.filter((event) => event.type === "editor.focus")).toEqual([first, last]);
      }
    });
  });

  it("lists readable workspace files with graph metadata and excludes sensitive paths and symlinks", async () => {
    expect((await get("/api/files")).status).toBe(409);
    for (const dir of ["assets", ".hidden", ".git", ".dsh", "node_modules", "dist", "build", ".next", "coverage"]) {
      await mkdir(join(repo, dir));
      if (dir !== "assets") await writeFile(join(repo, dir, "hidden.css"), "fixture");
    }
    await Promise.all(Object.entries({
      "assets/base.css": "body {}\n", "assets/view.htm": "<main>ok</main>", "app.yaml": "name: fixture\n",
      "README": "Notes", ".gitignore": "dist\n", ".env.local": "secret fixture", ".credentials.yaml": "secret fixture",
      "test.pem": "secret fixture", "assets/sound.mp3": "fake media", "assets/unknown": "text\0binary"
    }).map(([file, content]) => writeFile(join(repo, file), content)));
    await symlink(root, join(repo, "escape-dir"), DIR_SYMLINK_TYPE);
    const createdAliasSymlink = await tryFileSymlink(join(repo, ".env.local"), join(repo, "alias.css"));

    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    const response = await get("/api/files");
    expect(response.status).toBe(200);
    const { repoRoot, files, truncated } = await response.json() as WorkspaceFilesResponse;
    expect(repoRoot).toBe(repo);
    expect(truncated).toBe(false);
    expect(files.map((file) => file.relPath)).toEqual([".gitignore", "app.yaml", "assets/base.css", "assets/view.htm", "index.ts", "load.ts", "README"]);
    expect(files).toEqual(expect.arrayContaining([
      expect.objectContaining({ relPath: "index.ts", dir: "", language: "typescript", inGraph: true, lineCount: 3, isEntryPoint: true }),
      expect.objectContaining({ relPath: "assets/base.css", name: "base.css", dir: "assets", size: 8, language: "css", inGraph: false, isEntryPoint: false }),
      expect.objectContaining({ relPath: "assets/view.htm", language: "html" }),
      expect.objectContaining({ relPath: "app.yaml", language: "yaml" })
    ]));
    expect(files.find(({ relPath }) => relPath === "assets/base.css")).not.toHaveProperty("lineCount");
    expect((await get("/api/files?path=..%2Foutside.ts")).status).toBe(400);
    if (createdAliasSymlink) {
      expect((await get("/api/file?relPath=alias.css")).status).toBe(403);
    }

    await rename(repo, join(root, "previous-repo"));
    await symlink(root, repo, DIR_SYMLINK_TYPE);
    expect((await get("/api/files")).status).toBe(404);
  });

  it("caches the workspace file list until a scan and flags actual overflow at 2000 files", async () => {
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    const filename = (i: number) => join(repo, `text-${String(i).padStart(4, "0")}.txt`);
    for (let start = 0; start < 1998; start += 50) {
      await Promise.all(Array.from({ length: Math.min(50, 1998 - start) }, (_, i) => writeFile(filename(start + i), "")));
    }
    let listing = await (await get("/api/files")).json() as WorkspaceFilesResponse;
    expect(listing.files).toHaveLength(2000);
    expect(listing.truncated).toBe(false);
    await writeFile(filename(1998), "");
    listing = await (await get("/api/files")).json() as WorkspaceFilesResponse;
    expect(listing.truncated).toBe(false);
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    listing = await (await get("/api/files")).json() as WorkspaceFilesResponse;
    expect(listing.files).toHaveLength(2000);
    expect(listing.truncated).toBe(true);
    expect(listing.files.at(-1)?.relPath).toBe("text-1997.txt");
  }, 15_000);

  it("caches provider discovery for five seconds and forces a refresh for config writes", async () => {
    const credentials = join(dshHome, ".credentials.yaml");
    const credentialStatus = async () => {
      const { dshProviders } = await (await get("/api/config")).json() as WorkbenchStateResponse;
      return dshProviders.find(({ providerId }) => providerId === "deepseek")?.hasCredential;
    };
    expect(await credentialStatus()).toBe(false);
    await writeFile(credentials, "refs:\n  DEEPSEEK_API_KEY: " + DSH_FIXTURE + "\n");
    expect(await credentialStatus()).toBe(false);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_001);
    try {
      expect(await credentialStatus()).toBe(true);
      await rm(credentials);
      expect(await credentialStatus()).toBe(true);
      const forcedJson = await (await get("/api/config?refresh=1")).json() as WorkbenchStateResponse;
      expect(forcedJson.dshProviders.find(({ providerId }) => providerId === "deepseek")?.hasCredential).toBe(false);
      await writeFile(credentials, "refs:\n  DEEPSEEK_API_KEY: " + DSH_FIXTURE + "\n");
      expect(await credentialStatus()).toBe(false);
      expect((await post("/api/config", { narrator: { enabled: false } })).status).toBe(200);
      expect(await credentialStatus()).toBe(true);
      await rm(credentials);
      expect((await post("/api/config", { narrator: { enabled: true } })).status).toBe(200);
      expect(await credentialStatus()).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("streams actor and narrator WebSocket deltas before their final messages and redacts across deltas", async () => {
    const streams = new Map<string, ServerResponse>();
    const requestBodies: Array<{ model: string; stream: boolean }> = [];
    const part = MANUAL_FIXTURE.slice(0, 9);
    const rest = MANUAL_FIXTURE.slice(9);
    const event = (delta: object) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n";
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requestBodies.push(body);
      if (!body.stream) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
        return;
      }
      streams.set(body.model, res);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(event(body.model === "actor-stream"
        ? { content: "Actor " + part, reasoning_content: "Reasoning " }
        : { content: "<th" }));
      if (body.model === "narrator-stream") res.write(event({ content: "ink>internal</think> Narrator " + part }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    try {
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("Fixture upstream failed to bind");
      const base = { source: "manual", baseUrl: "http://127.0.0.1:" + address.port + "/v1", apiKey: MANUAL_FIXTURE };
      await post("/api/config", {
        actor: { ...base, model: "actor-stream" },
        narrator: { ...base, model: "narrator-stream", enabled: true }
      });
      await post("/api/workspace/scan", { repoRoot: repo });
      expect(app.server.requestTimeout).toBe(120_000);
      const { events } = await socket("web");
      const opening = await post("/api/tasks/run", { task: "Explore with streaming" });
      expect(opening.status).toBe(202);
      const { assistantMessage } = await opening.json() as { assistantMessage: ChatMessage };
      await vi.waitFor(() => expect(events).toContainEqual({
        type: "chat.delta", channel: "actor", messageId: assistantMessage.id, contentDelta: "Actor ", reasoningDelta: "Reasoning "
      }));
      expect(app.state.session?.status).toBe("running");
      expect((await post("/api/sessions/example-id/load")).status).toBe(409);

      const narrator = post("/api/chat/narrator", { message: "Explain the task" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
        type: "chat.delta", channel: "narrator", contentDelta: "Narrator "
      })));
      const narratorId = events.find((ev) => ev.type === "chat.delta" && ev.channel === "narrator");
      if (narratorId?.type !== "chat.delta") throw new Error("Missing narrator chat delta");
      expect(events.some((ev) => ev.type === "chat.message" && ev.message.id === narratorId.messageId && ev.message.status === "ready")).toBe(false);
      streams.get("narrator-stream")?.end(event({ content: rest + " done." }) + "data: [DONE]\n\n");
      streams.get("actor-stream")?.end(event({ content: rest + " done.", reasoning_content: "done." }) + "data: [DONE]\n\n");
      expect(await (await narrator).json()).toMatchObject({ assistantMessage: { content: "Narrator [redacted] done.", status: "ready" } });
      await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"));

      for (const [id, content] of [[assistantMessage.id, "Actor"], [narratorId.messageId, "Narrator"]]) {
        await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
          type: "chat.message", message: expect.objectContaining({ id, status: "ready" })
        })));
        const readyIndex = events.findIndex((ev) => ev.type === "chat.message" && ev.message.id === id && ev.message.status === "ready");
        expect(readyIndex).toBeGreaterThan(0);
        const matching = events.filter((ev) => ev.type === "chat.delta" && ev.messageId === id);
        expect(matching.map((ev) => ev.type === "chat.delta" && ev.contentDelta).join("")).toBe(content + " [redacted] done.");
        expect(events.slice(readyIndex + 1).some((ev) => ev.type === "chat.delta" && ev.messageId === id)).toBe(false);
      }
      expect(JSON.stringify(events)).not.toContain(part);
      expect(JSON.stringify(events)).not.toContain(rest);
      expect(JSON.stringify(events)).not.toContain("internal");
      expect(requestBodies.filter(({ stream }) => stream).map(({ model }) => model)).toEqual(["actor-stream", "narrator-stream"]);
    } finally {
      const done = new Promise<void>((resolve) => upstream.close(() => resolve()));
      upstream.closeAllConnections();
      await done;
    }
  });

  it("uses both narration workers and chooses the active step and its successor before queued indices", async () => {
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, webDist, narrationConcurrency: 2 });
    await post("/api/workspace/scan", { repoRoot: repo });
    await post("/api/config", { narrator: {
      source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true
    } });
    const starts: number[] = [];
    const finish = new Map<number, () => void>();
    vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation((input, _config, signal) => new Promise((resolve) => {
      starts.push(input.stepIndex);
      const complete = () => resolve({ ...app.state.narrator.narrateInstant(input), source: "llm" });
      finish.set(input.stepIndex, complete);
      signal?.addEventListener("abort", complete, { once: true });
    }));
    const session = await app.state.newSession({ title: "Priority", task: "Priority", repoRoot: repo, sourceKind: "local-guided", status: "completed" }, testSteps(8));
    await vi.waitFor(() => expect(starts).toEqual([0, 1]));
    app.state.select(6);
    expect(starts).toEqual([0, 1]);
    finish.get(0)?.();
    await vi.waitFor(() => expect(starts).toEqual([0, 1, 6]));
    finish.get(1)?.();
    await vi.waitFor(() => expect(starts).toEqual([0, 1, 6, 7]));
    finish.get(6)?.();
    await vi.waitFor(() => expect(starts).toEqual([0, 1, 6, 7, 2]));
    expect(session.steps[6].narrator.source).toBe("llm");
  });

  it("persists sessions in the config sibling, restores history after restart and deletes a saved session safely", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    await post("/api/config", { actor: { apiKey: MANUAL_FIXTURE } });
    const first = await app.state.newSession({ title: "First", task: "Original " + MANUAL_FIXTURE, repoRoot: repo, sourceKind: "dsh-live", status: "watching" }, testSteps(2));
    app.state.follow(true);
    first.activeStepIndex = 40;
    const directory = join(root, "config", "sessions");
    const firstFile = join(directory, first.id + ".json");
    await vi.waitFor(async () => expect(JSON.parse(await readFile(firstFile, "utf8"))).toMatchObject({
      id: first.id, task: "Original [redacted]", liveFollow: true, activeStepIndex: 40
    }));
    if (process.platform !== "win32") {
      expect((await stat(firstFile)).mode & 0o777).toBe(0o600);
    }
    const next = await post("/api/session/clear");
    expect(next.status).toBe(200);
    await post("/api/session/analyze");
    expect(await (await get("/api/sessions")).json()).toMatchObject({ sessions: [{ id: first.id }] });
    const chat = await post("/api/chat/narrator", { message: "Workspace question" });
    const { session: second } = await chat.json() as { session: TourSession };
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome });
    const list = async () => (await (await get("/api/sessions")).json() as { sessions: SavedSessionSummary[] }).sessions;
    expect(await list()).toMatchObject([{ id: second.id, stepCount: 0 }, { id: first.id, stepCount: 2 }]);
    const { events } = await socket("web");
    const loaded = await post("/api/sessions/" + first.id + "/load");
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({
      session: { id: first.id, status: "stopped", liveFollow: false, activeStepIndex: 1, steps: JSON.parse(JSON.stringify(first.steps)) },
      graph: { repoRoot: repo }
    });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "session.state", session: expect.objectContaining({ id: first.id })
    })));
    await rename(repo, join(root, "moved-repo"));
    expect(await (await post("/api/sessions/" + first.id + "/load")).json()).toMatchObject({ graph: null });
    expect(await (await post("/api/sessions/" + second.id + "/load")).json()).toMatchObject({
      session: { activeStepIndex: -1, narratorMessages: [{ role: "user" }, { role: "assistant" }] }
    });

    const outside = join(root, "outside-session.json");
    await writeFile(outside, '{"sentinel":true}');
    const createdSessionSymlink = await tryFileSymlink(outside, join(directory, "linked-session.json"));
    const remove = (id: string) => fetch(app.url + "/api/sessions/" + id, { method: "DELETE" });
    if (createdSessionSymlink) {
      expect((await remove("linked-session")).status).toBe(404);
      expect((await post("/api/sessions/linked-session/load")).status).toBe(404);
      expect(await readFile(outside, "utf8")).toBe('{"sentinel":true}');
    }
    expect((await remove("short")).status).toBe(400);
    expect((await post("/api/sessions/%2funsafe/load")).status).toBe(400);
    expect((await remove("missing-session")).status).toBe(404);
    expect((await fetch(app.url + "/api/sessions/" + second.id, { method: "OPTIONS" })).headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(await (await remove(second.id)).json()).toEqual({ ok: true });
    expect((await post("/api/sessions/" + second.id + "/load")).status).toBe(404);
    expect(await list()).toMatchObject([{ id: first.id }]);
    await app.close();
    await expect(stat(join(directory, second.id + ".json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the 30 newest saved sessions by updatedAt in an explicit sessions directory", async () => {
    const sessionsDir = join(root, "history");
    await mkdir(sessionsDir);
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, sessionsDir, repoRoot: repo });
    const current = await app.state.newSession({
      title: "Newest", task: "Newest", repoRoot: repo, sourceKind: "local-guided", status: "completed"
    }, testSteps(1));
    for (let index = 0; index < 32; index++) {
      const id = "fixture-" + String(index).padStart(2, "0");
      await writeFile(join(sessionsDir, id + ".json"), JSON.stringify({
        ...current, id, updatedAt: new Date(Date.UTC(2024, 0, 1, 0, index)).toISOString()
      }));
    }
    const { sessions } = await (await get("/api/sessions")).json() as { sessions: SavedSessionSummary[] };
    expect(sessions).toHaveLength(30);
    expect(sessions.slice(0, 2).map(({ id }) => id)).toEqual([current.id, "fixture-31"]);
    expect(sessions.at(-1)?.id).toBe("fixture-03");
    await expect(stat(join(sessionsDir, "fixture-02.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(root, "config", "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("hot reloads workspace skills after scan and applies edits to state, analysis and narrator chat", async () => {
    const skillsDir = join(root, "skills");
    const workspaceSkills = join(repo, ".thought-tour", "skills");
    await Promise.all([mkdir(skillsDir), mkdir(workspaceSkills, { recursive: true })]);
    const skillFile = (name: string) => ["---", "id: architecture-tour", "name: " + name, "description: A fixture", "---", name + " instructions"].join("\n");
    await writeFile(join(skillsDir, "architecture.md"), skillFile("Global"));
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, skillsDir });
    const architecture = async () => ((await (await get("/api/skills")).json()) as WorkbenchStateResponse).skills
      ?.find(({ id }) => id === "architecture-tour")?.name;
    expect(await architecture()).toBe("Global");
    await writeFile(join(workspaceSkills, "architecture.md"), skillFile("Workspace"));
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    expect(await architecture()).toBe("Workspace");
    await writeFile(join(workspaceSkills, "architecture.md"), skillFile("Updated"));
    expect((await (await get("/api/state")).json() as WorkbenchStateResponse).skills?.find(({ id }) => id === "architecture-tour")?.name).toBe("Updated");
    await writeFile(join(workspaceSkills, "architecture.md"), skillFile("Analyzed"));
    expect((await post("/api/session/analyze", { skillId: "architecture-tour" })).status).toBe(200);
    expect(app.state.skill("architecture-tour").name).toBe("Analyzed");
    await writeFile(join(workspaceSkills, "architecture.md"), skillFile("Used in chat"));
    const chat = vi.spyOn(app.state.narrator, "chat");
    expect((await post("/api/chat/narrator", { message: "Explain the architecture" })).status).toBe(200);
    expect(chat.mock.calls[0][0].skill.name).toBe("Used in chat");
    await rm(workspaceSkills, { recursive: true });
    await symlink(skillsDir, workspaceSkills, DIR_SYMLINK_TYPE);
    expect(await architecture()).toBe("Global");
  });

  it("masks manual and DSH credential data in config, keeps blank updates and restores from disk", async () => {
    const actor = { source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE };
    const updated = await post("/api/config", { actor });
    expect(updated.status).toBe(200);
    const safeText = await updated.text();
    expect(safeText).not.toContain(MANUAL_FIXTURE);
    expect(JSON.parse(safeText).config.actor).toMatchObject({ hasApiKey: true, maskedApiKey: "••••••••" });
    await post("/api/config", { actor: { model: "new-model", apiKey: "" } });
    expect(JSON.parse(await readFile(configPath, "utf8")).actor).toMatchObject({ model: "new-model", apiKey: MANUAL_FIXTURE });
    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome });
    const persisted = await (await get("/api/config")).json() as { config: DualModelConfigSummary };
    expect(persisted.config.actor).toMatchObject({ model: "new-model", hasApiKey: true });
    await writeFile(join(dshHome, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: " + DSH_FIXTURE + "\n");
    await mkdir(join(dshHome, "profiles/acp"), { recursive: true });
    await writeFile(join(dshHome, "profiles/acp/cordis.patch.yml"), [
      "- id: llm-pi-ai", "  config:", "    providers:", "      deepseek:", "        headers:",
      "          X-Fixture-Header: " + HEADER_FIXTURE
    ].join("\n"));
    const switched = await post("/api/config", { actor: { source: "dsh", dshProviderId: "deepseek" } });
    expect(switched.status).toBe(200);
    const dshSummary = await switched.text();
    expect(dshSummary).not.toContain(DSH_FIXTURE);
    expect(dshSummary).not.toContain(HEADER_FIXTURE);
    expect(JSON.parse(dshSummary).config.actor).toMatchObject({ source: "dsh", hasApiKey: true, model: "deepseek-reasoner" });
    expect((await readFile(configPath, "utf8"))).not.toContain(DSH_FIXTURE);
  });

  it("rejects a symlink at the config path without changing its target", async (ctx) => {
    const target = join(dshHome, ".credentials.yaml");
    const link = join(root, "linked-config.json");
    await writeFile(target, "refs:\n  DSH_KEY: " + DSH_FIXTURE + "\n", { mode: 0o644 });
    if (!(await tryFileSymlink(target, link))) {
      ctx.skip();
      return;
    }
    const before = await stat(target);
    await expect(startServer({ port: 0, configPath: link, dshHome })).rejects.toThrow();
    expect((await stat(target)).mode).toBe(before.mode);
  });

  it("runs locally, streams heuristic steps, and shares web and VS Code navigation", async () => {
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    const web = await socket("web");
    const vscode = await socket("vscode");
    expect(web.events[0]?.type).toBe("session.state");
    await vi.waitFor(() => expect(vscode.events).toContainEqual({ type: "clients.status", clients: { web: 1, vscode: 1 } }));
    const latestNavigation = (events: ServerWsEvent[]) => events.filter((event) => event.type === "step.active").at(-1);
    expect((await post("/api/tasks/run", { task: "Trace the load function", mode: "auto" })).status).toBe(202);
    await vi.waitFor(() => expect(web.events).toContainEqual({ type: "session.status", status: "completed" }), { timeout: 5000 });
    expect(web.events.filter((event) => event.type === "step.added")).toHaveLength(6);
    const state = await (await get("/api/state")).json() as WorkbenchStateResponse;
    expect(state.session).toMatchObject({
      sourceKind: "local-guided", activeStepIndex: 0, liveFollow: false, status: "completed"
    });
    expect(state.session?.actorMessages).toMatchObject([
      { role: "user", content: "Trace the load function" },
      { role: "assistant", status: "ready", stepRange: { from: 0, to: 5 } }
    ]);
    expect(state.session?.steps[0].narrator).toMatchObject({ source: "heuristic", status: "ready" });
    web.conn.send(JSON.stringify({ type: "nav.next" }));
    await vi.waitFor(() => {
      const next = { type: "step.active", activeStepIndex: 1, liveFollow: false };
      expect(latestNavigation(web.events)).toEqual(next);
      expect(latestNavigation(vscode.events)).toEqual(next);
    });
    vscode.conn.send(JSON.stringify({ type: "nav.prev" }));
    await vi.waitFor(() => {
      const previous = { type: "step.active", activeStepIndex: 0, liveFollow: false };
      expect(latestNavigation(web.events)).toEqual(previous);
      expect(latestNavigation(vscode.events)).toEqual(previous);
    });
    web.conn.send(JSON.stringify({ type: "nav.liveFollow", liveFollow: true }));
    await vi.waitFor(() => {
      const latest = { type: "step.active", activeStepIndex: 5, liveFollow: true };
      expect(latestNavigation(web.events)).toEqual(latest);
      expect(latestNavigation(vscode.events)).toEqual(latest);
    });
    expect((await post("/api/steps/1/narrate")).status).toBe(200);
  });

  it("lists skill summaries and saves a skill on an idle session before scanning a workspace", async () => {
    const response = await get("/api/skills");
    expect(response.status).toBe(200);
    const { skills } = await response.json() as Pick<WorkbenchStateResponse, "skills">;
    expect(skills?.map(({ id }) => id)).toEqual(["intent-dissector", "architecture-tour", "bug-forensics", "change-impact"]);
    expect(skills?.every((skill) => skill.source === "file" && skill.suggestedQuestions.length)).toBe(true);
    expect(skills?.[0]).not.toHaveProperty("instructions");
    expect((await post("/api/session/analyze", { skillId: "missing" })).status).toBe(400);
    expect((await post("/api/session/analyze", { forceLlm: "yes" })).status).toBe(400);
    expect((await post("/api/chat/narrator", { message: "Where is the entry?" })).status).toBe(409);
    expect((await post("/api/chat/actor", { message: "Trace load" })).status).toBe(409);
    const selected = await post("/api/session/analyze", { skillId: "architecture-tour" });
    expect(selected.status).toBe(200);
    expect(await selected.json()).toEqual({ dossier: null, activeSkillId: "architecture-tour" });
    await post("/api/workspace/scan", { repoRoot: repo });
    expect(await (await get("/api/state")).json()).toMatchObject({
      skills, session: { activeSkillId: "architecture-tour", steps: [], activeStepIndex: -1, status: "idle", repoRoot: repo }
    });
  });

  it("answers narrator chat with zero steps, redacts messages in HTTP and WS, and ignores unsafe file paths", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    await post("/api/config", { narrator: { source: "manual", apiKey: MANUAL_FIXTURE, enabled: false } });
    await writeFile(join(repo, "snippet.ts"), "const top = 1;\nconst visible = \"" + MANUAL_FIXTURE + "\";");
    const { events } = await socket("web");
    const first = await post("/api/chat/narrator", {
      message: "Explain " + MANUAL_FIXTURE, skillId: "change-impact", stepIndex: 0, relPath: "snippet.ts", focusLine: 2
    });
    expect(first.status).toBe(200);
    const body = await first.text();
    expect(body).not.toContain(MANUAL_FIXTURE);
    expect(JSON.parse(body)).toMatchObject({
      session: { steps: [], activeStepIndex: -1, status: "idle", activeSkillId: "change-impact", actorMessages: [] },
      userMessage: { channel: "narrator", role: "user", content: "Explain [redacted]" },
      assistantMessage: { channel: "narrator", role: "assistant", status: "ready", content: expect.stringContaining("snippet.ts:2") }
    });
    expect(JSON.parse(body).assistantMessage.content).toContain("const visible");
    const second = await post("/api/chat/narrator", { message: "Check the file", relPath: "escape.ts" });
    expect(second.status).toBe(200);
    expect(await second.text()).not.toContain("outside workspace");
    expect((await post("/api/chat/narrator", { message: "a".repeat(8001) })).status).toBe(400);
    await vi.waitFor(() => expect(events.filter((event) => event.type === "chat.message")).toHaveLength(6));
    expect(JSON.stringify(events)).not.toContain(MANUAL_FIXTURE);
    expect(events).toContainEqual(expect.objectContaining({
      type: "chat.message", channel: "narrator", message: expect.objectContaining({ role: "assistant", status: "ready" })
    }));
  });

  it("continues actor chat with existing steps, narrator history and skill, then resets explicitly", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    const { events } = await socket("web");
    const response = await post("/api/chat/actor", { message: "Trace the loader", mode: "local-guided", maxSteps: 2 });
    expect(response.status).toBe(202);
    const first = await response.json() as { session: TourSession; assistantMessage: ChatMessage };
    expect(first.assistantMessage).toMatchObject({ role: "assistant", status: "pending" });
    await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"));
    expect(app.state.session).toMatchObject({ activeStepIndex: 0, liveFollow: false });
    const analyzed = await post("/api/session/analyze", { skillId: "bug-forensics", forceLlm: true });
    expect(analyzed.status).toBe(200);
    expect(await analyzed.json()).toMatchObject({
      activeSkillId: "bug-forensics", dossier: { source: "heuristic", stepCount: 2, goal: "Trace the loader", skillId: "bug-forensics" }
    });
    expect((await post("/api/chat/narrator", { message: "What did it find?", stepIndex: 0 })).status).toBe(200);
    const before = await (await get("/api/state")).json() as WorkbenchStateResponse;
    const next = await post("/api/chat/actor", { message: "Follow up on its imports", mode: "local-guided", maxSteps: 2 });
    expect(next.status).toBe(202);
    expect((await next.json() as { session: TourSession }).session).toMatchObject({
      id: first.session.id, activeSkillId: "bug-forensics", steps: before.session?.steps, dossier: before.session?.dossier
    });
    await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"));
    const session = app.state.session!;
    expect(session.steps.map(({ id, index }) => [id, index])).toEqual([["step:0", 0], ["step:1", 1], ["step:2", 2], ["step:3", 3]]);
    expect(session).toMatchObject({ activeStepIndex: 2, liveFollow: false });
    expect(session.narratorMessages).toHaveLength(2);
    expect(session.actorMessages).toMatchObject([
      { role: "user", content: "Trace the loader" },
      { role: "assistant", status: "ready", stepRange: { from: 0, to: 1 } },
      { role: "user", content: "Follow up on its imports" },
      { role: "assistant", status: "ready", stepRange: { from: 2, to: 3 } }
    ]);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: "session.dossier", dossier: expect.objectContaining({ stepCount: 4, skillId: "bug-forensics" })
    })));
    expect(events).toContainEqual(expect.objectContaining({
      type: "chat.message", channel: "actor", message: expect.objectContaining({ id: first.assistantMessage.id, status: "ready" })
    }));
    expect((await post("/api/chat/actor", { message: "A new task", reset: true, mode: "local-guided", maxSteps: 1 })).status).toBe(202);
    expect(app.state.session).toMatchObject({ activeSkillId: "intent-dissector", narratorMessages: [] });
    expect(app.state.session?.id).not.toBe(first.session.id);
  });

  it("keeps actor and narrator requests independent and cancels narrator only when the session is cleared", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const chat = vi.spyOn(app.state.narrator, "chat").mockImplementation(async (_input, _config, signal) => {
      await Promise.race([hold, new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      return { content: "Narrator reply", source: "heuristic" };
    });
    const opening = await post("/api/chat/actor", { message: "Trace load", mode: "local-guided" });
    expect(opening.status).toBe(202);
    const actor = app.state.abort;
    expect(actor).toBeDefined();
    try {
      const pending = post("/api/chat/narrator", { message: "What is the actor looking at?" });
      await vi.waitFor(() => expect(chat).toHaveBeenCalledOnce());
      const narratorSignal = chat.mock.calls[0][2];
      expect((await post("/api/chat/actor", { message: "Too soon", mode: "local-guided" })).status).toBe(409);
      expect(actor?.signal.aborted).toBe(false);
      expect(narratorSignal?.aborted).toBe(false);
      await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"), { timeout: 4000 });
      release();
      expect((await pending).status).toBe(200);
      chat.mockImplementationOnce((_input, _config, signal) => new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve({ content: "Old reply", source: "heuristic" }), { once: true });
      }));
      const stale = post("/api/chat/narrator", { message: "Start an answer that will be cancelled" });
      await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
      await post("/api/session/clear");
      expect(chat.mock.calls[1][2]?.aborted).toBe(true);
      expect((await stale).status).toBe(409);
      expect(app.state.session).toBeNull();
    } finally {
      release();
    }
  });

  it("clears the running task and narration and broadcasts an empty session to web and VS Code", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    await post("/api/config", { narrator: {
      source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true
    } });
    const narrate = vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation((input, _config, signal) =>
      new Promise((resolve) => signal?.addEventListener("abort", () => resolve(app.state.narrator.narrateInstant(input)), { once: true })));
    const web = await socket("web");
    const vscode = await socket("vscode");
    expect((await post("/api/tasks/run", { task: "Trace the load function", mode: "local-guided" })).status).toBe(202);
    const task = app.state.abort;
    expect(task).toBeDefined();
    await vi.waitFor(() => expect(narrate).toHaveBeenCalledOnce());
    const narration = narrate.mock.calls[0][2];

    const cleared = await post("/api/session/clear");
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ok: true, session: null });
    expect(task?.signal.aborted).toBe(true);
    expect(narration?.aborted).toBe(true);
    await vi.waitFor(() => {
      for (const { events } of [web, vscode]) {
        expect(events.at(-1)).toMatchObject({ type: "session.state", session: null, graph: { repoRoot: repo } });
        expect(events.some((event) => event.type === "step.narrated")).toBe(false);
      }
    });
    expect(await (await get("/api/state")).json()).toMatchObject({ session: null, graph: { repoRoot: repo } });
    expect((await post("/api/steps/0/select")).status).toBe(404);
    expect(await (await post("/api/session/clear")).json()).toEqual({ ok: true, session: null });
  });

  it("responds with 409 while a workspace change or task start is pending", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    for (const [path, payload] of [
      ["/api/workspace/scan", { repoRoot: repo }],
      ["/api/tasks/run", { task: "Trace load", mode: "local-guided" }]
    ] as const) {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => { release = resolve; });
      const refresh = app.state.refreshProviders.bind(app.state);
      const paused = vi.spyOn(app.state, "refreshProviders").mockImplementationOnce(async (...args) => {
        await wait;
        return refresh(...args);
      });
      const pending = post(path, payload);
      try {
        await vi.waitFor(() => expect(paused).toHaveBeenCalled());
        expect((await post("/api/session/clear")).status).toBe(409);
      } finally {
        release();
        await pending;
        paused.mockRestore();
      }
    }
    expect((await post("/api/session/clear")).status).toBe(200);
  });

  it("replays a DSH log, redacts its credentials in HTTP and live WS, then stops watching", async () => {
    await writeFile(join(dshHome, ".credentials.yaml"), "refs:\n  FIXTURE: " + DSH_FIXTURE + "\n");
    const folder = join(dshHome, "sessions/work/id");
    await mkdir(folder, { recursive: true });
    const logPath = join(folder, "session.jsonl");
    const line = (value: object) => JSON.stringify(value) + "\n";
    await writeFile(logPath, line({ type: "session/header", title: "Fixture", cwd: repo })
      + line({ type: "user/message", content: "Trace load\nLook at the original goal." })
      + line({ type: "assistant/message", content: "Hidden " + DSH_FIXTURE }));
    const discovered = await (await get("/api/dsh/sessions?includeEmpty=true")).json() as { sessions: DshSessionSummary[] };
    expect(discovered.sessions).toHaveLength(1);
    const ws = await socket("web");
    const imported = await post("/api/dsh/import", { logPath, liveWatch: true });
    expect(imported.status).toBe(200);
    const importBody = await imported.text();
    expect(importBody).not.toContain(DSH_FIXTURE);
    expect(JSON.parse(importBody).session).toMatchObject({
      task: "Trace load\nLook at the original goal.",
      dossier: { source: "heuristic", stepCount: 1 },
      actorMessages: [
        { role: "user", content: "Trace load\nLook at the original goal." },
        { role: "assistant", content: "Hidden [redacted]", stepRange: { from: 0, to: 0 }, status: "ready" }
      ]
    });
    await appendFile(logPath, line({ type: "assistant/message", content: "Follow-up " + DSH_FIXTURE }));
    await vi.waitFor(() => expect(ws.events.some((event) => event.type === "step.added")).toBe(true), { timeout: 2500 });
    expect(JSON.stringify(ws.events)).not.toContain(DSH_FIXTURE);
    const stopped = await (await post("/api/tasks/stop")).json() as { session: TourSession };
    expect(stopped.session.status).toBe("stopped");
    expect((await post("/api/dsh/import", { logPath, liveWatch: true })).status).toBe(200);
    const watcher = app.state.watcher;
    expect(watcher).toBeDefined();
    const stop = vi.spyOn(watcher!, "stop");
    expect((await post("/api/session/clear")).status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    expect(app.state.watcher).toBeUndefined();
  });

  it("syncs a live Codex question and its event-only reply with no added steps", async () => {
    const codexHome = join(root, "codex");
    const logs = join(codexHome, "sessions");
    await mkdir(logs, { recursive: true });
    const logPath = join(logs, "rollout-conversation.jsonl");
    const line = (type: string, payload: object) => JSON.stringify({
      type, payload, timestamp: new Date().toISOString()
    }) + "\n";
    await writeFile(logPath, line("session_meta", { id: "conversation", cwd: repo })
      + line("event_msg", { type: "user_message", message: "现在能继续吗？" })
      + line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "初始回答。" }] }));
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, codexHome, webDist });
    const ws = await socket("web");
    const imported = await post("/api/agent/import", { logPath, liveWatch: true });
    expect(imported.status).toBe(200);
    const { session } = await imported.json() as { session: TourSession };
    expect(session.steps).toHaveLength(1);

    await appendFile(logPath, line("event_msg", { type: "user_message", message: "现在能继续吗？" }));
    await vi.waitFor(() => {
      expect(app.state.session?.turns?.at(-1)).toMatchObject({ turnIndex: 2, prompt: "现在能继续吗？" });
      expect(app.state.session?.actorMessages?.at(-1)).toMatchObject({ role: "user", content: "现在能继续吗？" });
      expect(ws.events.some((event) => event.type === "session.state" && event.session?.turns?.length === 2)).toBe(true);
    }, { timeout: 4000 });

    await appendFile(logPath, line("event_msg", { type: "agent_message", message: "可以，继续吧。" }));
    await vi.waitFor(() => {
      expect(app.state.session?.steps).toHaveLength(1);
      expect(app.state.session?.actorMessages).toHaveLength(4);
      expect(app.state.session?.actorMessages?.at(-1)).toMatchObject({
        role: "assistant", turnIndex: 2, content: "可以，继续吧。"
      });
      expect(ws.events.some((event) => event.type === "chat.message" && event.message.content === "可以，继续吧。")).toBe(true);
    }, { timeout: 4000 });
    await app.state.flushSession();
    const saved = JSON.parse(await readFile(join(root, "config", "sessions", session.id + ".json"), "utf8")) as TourSession;
    expect(saved.turns).toHaveLength(2);
    expect(saved.actorMessages?.at(-1)?.content).toBe("可以，继续吧。");
  });

  it("audits an LLM dossier before broadcasting and persisting its heuristic replacement", async () => {
    await post("/api/config", { narrator: { enabled: false } });
    const ws = await socket("web");
    const session = await app.state.newSession({
      title: "审计样例", task: "检查入口文件", repoRoot: repo, sourceKind: "local-guided", status: "completed"
    }, testSteps(2));
    const dossier = session.dossier!;
    app.state.setDossier(session, { ...dossier, source: "llm", summary: "探索定位 · tests" });
    expect(session.dossier?.source).toBe("heuristic");
    await vi.waitFor(() => expect(ws.events.some((event) =>
      event.type === "session.dossier" && event.dossier.source === "heuristic")).toBe(true));
    expect(ws.events.some((event) => event.type === "session.dossier" && event.dossier.source === "llm")).toBe(false);
    await app.state.flushSession();
    const saved = JSON.parse(await readFile(join(root, "config", "sessions", session.id + ".json"), "utf8")) as TourSession;
    expect(saved.dossier).toEqual(session.dossier);
    const audited = await (await get("/api/session/audit")).json() as { audit: { passed: boolean; highCount: number } };
    expect(audited.audit).toMatchObject({ passed: true, highCount: 0 });
  });

  it("publishes an imported heuristic dossier immediately and aborts stale synthesis when the session is cleared", async () => {
    await post("/api/config", { narrator: {
      source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true
    } });
    vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation(async (note) => app.state.narrator.narrateInstant(note));
    const synthesize = vi.spyOn(app.state.narrator, "analyzeSessionWithLlm").mockImplementation(async (input, _config, signal) => {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return { ...app.state.narrator.analyzeSessionInstant(input), source: "llm" };
    });
    const logPath = join(dshHome, "session.jsonl");
    await writeFile(logPath, [
      { type: "session/header", cwd: repo }, { type: "user/message", content: "Explain the loader" },
      { type: "assistant/message", content: "I found it." }
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const { events } = await socket("web");
    const imported = await post("/api/dsh/import", { logPath });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ session: { dossier: { source: "heuristic", goal: "Explain the loader" } } });
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledOnce());
    const [input, , signal] = synthesize.mock.calls[0];
    expect(input.importedPrompts).toEqual(["Explain the loader"]);
    expect((await post("/api/session/clear")).status).toBe(200);
    expect(signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: "session.state", session: null }));
    expect(events.filter((event) => event.type === "session.dossier").map((event) => event.dossier.source)).toEqual(["heuristic"]);
  });

  it("uses the selected DSH model for each role and publishes the asynchronous narration", async () => {
    const calls: Array<{
      authorization?: string; custom?: string | string[];
      body: { model: string; reasoning_effort?: string; messages: Array<{ role: string; content: string }> };
    }> = [];
    const upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push({ authorization: request.headers.authorization, custom: request.headers["x-fixture-header"], body });
      const content = body.model === "actor-fixture"
        ? "The loader is the entry point. " + DSH_FIXTURE
        : body.messages[0].content.includes("synthesize the actor's intent")
          ? JSON.stringify({ goal: "Trace load", summary: "The loader is the entry point.",
              phases: [{ title: "Report", startStep: 0, endStep: 0, summary: "Identified the loader." }], pivots: [], keyFiles: [] })
          : JSON.stringify({ title: "Fixture upgraded", why: "Fixture reason" });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    try {
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("Fixture upstream failed to bind");
      await writeFile(join(dshHome, ".credentials.yaml"), "refs:\n  APILING_TEST_KEY: " + DSH_FIXTURE + "\n");
      await mkdir(join(dshHome, "profiles/acp"), { recursive: true });
      await writeFile(join(dshHome, "profiles/acp/cordis.patch.yml"), [
        "- id: llm-pi-ai", "  config:", "    providers:", "      apiling:",
        "        api: openai-completions", "        apiKey: APILING_TEST_KEY",
        "        baseUrl: http://127.0.0.1:" + address.port + "/v1", "        headers:",
        "          X-Fixture-Header: " + HEADER_FIXTURE
      ].join("\n"));
      const config = await post("/api/config", {
        actor: { source: "dsh", dshProviderId: "apiling", model: "actor-fixture", reasoningEffort: "medium" },
        narrator: { source: "dsh", dshProviderId: "apiling", model: "narrator-fixture", enabled: true, reasoningEffort: "off" }
      });
      expect(config.status).toBe(200);
      await post("/api/workspace/scan", { repoRoot: repo });
      const { events } = await socket("web");
      expect((await post("/api/tasks/run", { task: "Trace load" })).status).toBe(202);
      await vi.waitFor(() => expect(events.some((event) => event.type === "step.narrated")).toBe(true), { timeout: 4000 });
      await vi.waitFor(() => expect(app.state.session?.dossier?.source).toBe("llm"));
      expect(events.find((event) => event.type === "step.added")).toMatchObject({ step: { narrator: { source: "heuristic" } } });
      expect(events.find((event) => event.type === "step.narrated")).toMatchObject({
        narrator: { source: "llm", model: "narrator-fixture", title: "Fixture upgraded" }
      });
      expect(JSON.stringify(events)).not.toContain(DSH_FIXTURE);
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatchObject({
        authorization: "Bearer " + DSH_FIXTURE, custom: HEADER_FIXTURE,
        body: { model: "actor-fixture", reasoning_effort: "medium" }
      });
      expect(calls[1].body.reasoning_effort).toBeUndefined();
      expect(JSON.stringify(calls.slice(1).map(({ body }) => body.messages))).not.toContain(DSH_FIXTURE);
      const analysis = await post("/api/session/analyze", { skillId: "architecture-tour", forceLlm: true });
      expect(analysis.status).toBe(200);
      expect(await analysis.json()).toMatchObject({
        activeSkillId: "architecture-tour", dossier: { source: "llm", skillId: "architecture-tour", goal: "Trace load" }
      });
      expect(calls).toHaveLength(4);
      expect(calls[3].body.messages[0].content).toContain(app.state.skill("architecture-tour").instructions);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("sends current definitions and next-step identifier references to the narrator", async () => {
    await writeFile(join(repo, "contracts.ts"), [
      "export interface Settings { enabled: boolean }",
      "",
      "export type SessionState = Settings",
      "export type State = SessionState",
      "export const x = 1"
    ].join("\n"));
    expect((await post("/api/workspace/scan", { repoRoot: repo })).status).toBe(200);
    await post("/api/config", {
      narrator: { source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true }
    });
    const narrateSpy = vi.spyOn(app.state.narrator, "narrateWithLlm")
      .mockImplementation(async (note) => app.state.narrator.narrateInstant(note));
    const session = await app.state.newSession({
      title: "Contract use", task: "Trace settings", repoRoot: repo, sourceKind: "open-cot-api", status: "completed"
    });
    const [first, next] = testSteps(2);
    const preview = "import type { Settings, SessionState } from './contracts'; const x = 1;";
    app.state.addStep(session, {
      ...first, primaryFile: "contracts.ts", targetFiles: ["contracts.ts"], focusRange: { startLine: 1, endLine: 2 }
    }, false);
    app.state.addStep(session, {
      ...next, primaryFile: "load.ts", toolOutputPreview: preview, rawReasoning: "Check $State and State_suffix"
    }, false);

    expect((await post("/api/steps/0/narrate")).status).toBe(200);
    const settings = { name: "Settings", kind: "interface", startLine: 1, endLine: 1, exported: true };
    expect(narrateSpy.mock.calls[0]?.[0]).toMatchObject({
      definedSymbols: [settings],
      nextStepContext: {
        stepIndex: 1, actionKind: "read", primaryFile: "load.ts", previewExcerpt: preview,
        usedSymbolsFromCurrentRange: [settings],
        referencedSymbolsOutsideRange: [{ name: "SessionState", kind: "type", startLine: 3, endLine: 3, exported: true }]
      }
    });
  });

  it("includes prior step results in priorStepSummaries when narrating subsequent steps", async () => {
    await post("/api/config", {
      narrator: { source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true }
    });
    const narrateSpy = vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation(async (note) => ({
      ...app.state.narrator.narrateInstant(note),
      source: "llm"
    }));
    const steps = testSteps(2);
    const session = await app.state.newSession({
      title: "Prior context",
      task: "Trace entry",
      repoRoot: repo,
      sourceKind: "open-cot-api",
      status: "completed"
    });
    app.state.addStep(session, steps[0], false);
    session.steps[0].narrator = {
      source: "llm",
      status: "ready",
      title: "定位入口",
      why: "先确定入口位置",
      whatFound: "发现 load.ts 是唯一配置加载入口"
    };
    app.state.addStep(session, steps[1], false);

    const res = await post("/api/steps/1/narrate");
    expect(res.status).toBe(200);
    expect(narrateSpy).toHaveBeenCalledOnce();
    expect(narrateSpy.mock.calls[0][0].priorStepSummaries).toEqual([
      "#1 Read step 0 (load.ts) => 得到：发现 load.ts 是唯一配置加载入口"
    ]);
  });

  it("discovers multi-agent logs, imports Claude Code sessions cleanly, and blocks unauthorized paths", async () => {
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    const geminiHome = join(root, "gemini");
    const claudeDir = join(claudeHome, "projects/fixture-repo");
    const codexDir = join(codexHome, "sessions/2026/12/05");
    const geminiDir = join(geminiHome, "tmp/h1/chats");
    await Promise.all([
      mkdir(claudeDir, { recursive: true }),
      mkdir(codexDir, { recursive: true }),
      mkdir(geminiDir, { recursive: true })
    ]);

    const claudeLog = join(claudeDir, "claude-1.jsonl");
    const codexLog = join(codexDir, "rollout-2026-12-05T18-00-00-c1.jsonl");
    const geminiLog = join(geminiDir, "session-g1.json");
    const outsideLog = join(root, "outside-claude.jsonl");

    await writeFile(claudeLog, [
      { type: "user", sessionId: "claude-1", cwd: repo, message: { role: "user", content: "Inspect load.ts" } },
      { type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "thinking", thinking: "Read loader" }, { type: "tool_use", id: "u1", name: "Read", input: { file_path: join(repo, "load.ts"), offset: 1, limit: 3 } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: '     1→export function load() {\n     2→  return "workspace fixture";\n     3→}' }] } }
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    await writeFile(codexLog, [
      { type: "session_meta", payload: { id: "c1", cwd: repo } },
      { type: "event_msg", payload: { type: "user_message", message: "Inspect index.ts" } },
      { type: "response_item", payload: { type: "function_call", call_id: "x1", name: "read_file", arguments: '{"path":"index.ts"}' } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "x1", output: "ok" } }
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    await writeFile(geminiLog, JSON.stringify({
      sessionId: "g1", cwd: repo,
      messages: [
        { role: "user", content: "Gemini inspect" },
        { role: "model", model: "gemini-2.5-pro", toolCalls: [{ id: "g1", name: "read_file", args: { path: "index.ts" }, result: "ok" }] }
      ]
    }));

    await writeFile(outsideLog, JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Not allowed" } }) + "\n");

    const multiApp = await startServer({
      port: 0,
      configPath: join(root, "multi-config/config.json"),
      dshHome,
      claudeHome,
      codexHome,
      geminiHome,
      webDist
    });
    try {
      const listRes = await fetch(multiApp.url + "/api/agent/sessions");
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { sessions: DshSessionSummary[] };
      expect(new Set(listed.sessions.map((s) => s.agent))).toEqual(new Set(["claude-code", "codex", "gemini-cli"]));

      const filteredRes = await fetch(multiApp.url + "/api/agent/sessions?agent=claude-code");
      expect(((await filteredRes.json()) as { sessions: DshSessionSummary[] }).sessions).toHaveLength(1);

      const importedRes = await fetch(multiApp.url + "/api/agent/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ logPath: claudeLog, liveWatch: false })
      });
      expect(importedRes.status).toBe(200);
      expect(await importedRes.json()).toMatchObject({
        session: {
          sourceKind: "agent-replay",
          agentSource: "claude-code",
          actorModel: "claude-sonnet-4-5",
          steps: [{ actionKind: "read", primaryFile: "load.ts", rawReasoning: "Read loader" }]
        }
      });

      const blockedRes = await fetch(multiApp.url + "/api/agent/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ logPath: outsideLog, liveWatch: false })
      });
      expect(blockedRes.status).toBe(404);
    } finally {
      await multiApp.close();
    }
  });

  it("discovers Claude Code, Codex, and Gemini CLI credentials via /api/config without leaking secrets and persists manual apiStyle", async () => {
    const claudeHome = join(root, "claude-creds");
    const codexHome = join(root, "codex-creds");
    const geminiHome = join(root, "gemini-creds");
    await Promise.all([
      mkdir(claudeHome, { recursive: true }),
      mkdir(codexHome, { recursive: true }),
      mkdir(geminiHome, { recursive: true })
    ]);

    const CLAUDE_SECRET = "sk-ant-fixture-server-claude";
    const CODEX_SECRET = "sk-fixture-server-codex";
    const GEMINI_SECRET = "AIza-fixture-server-gemini";
    await writeFile(join(claudeHome, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_API_KEY: CLAUDE_SECRET, ANTHROPIC_BASE_URL: "https://claude.invalid" }
    }));
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: CODEX_SECRET }));
    await writeFile(join(geminiHome, ".env"), `GEMINI_API_KEY=${GEMINI_SECRET}\n`);

    const multiApp = await startServer({
      port: 0,
      configPath: join(root, "multi-creds-config/config.json"),
      dshHome,
      claudeHome,
      codexHome,
      geminiHome,
      webDist
    });
    try {
      const cfgRes = await fetch(multiApp.url + "/api/config");
      expect(cfgRes.status).toBe(200);
      const rawText = await cfgRes.text();
      expect(rawText).not.toContain(CLAUDE_SECRET);
      expect(rawText).not.toContain(CODEX_SECRET);
      expect(rawText).not.toContain(GEMINI_SECRET);

      const parsed = JSON.parse(rawText) as WorkbenchStateResponse;
      expect(parsed.dshProviders.find((p) => p.providerId === "claude-code")).toMatchObject({
        sourceKind: "claude-code",
        apiStyle: "anthropic-messages",
        hasCredential: true
      });
      expect(parsed.dshProviders.find((p) => p.providerId === "codex-openai")).toMatchObject({
        sourceKind: "codex",
        apiStyle: "openai-responses",
        hasCredential: true
      });
      expect(parsed.dshProviders.find((p) => p.providerId === "gemini-cli")).toMatchObject({
        sourceKind: "gemini-cli",
        apiStyle: "openai-completions",
        hasCredential: true
      });

      const updateRes = await fetch(multiApp.url + "/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: {
            source: "manual",
            apiStyle: "anthropic-messages",
            baseUrl: "https://api.anthropic.com",
            model: "claude-sonnet-4-6",
            apiKey: MANUAL_FIXTURE
          }
        })
      });
      expect(updateRes.status).toBe(200);
      const after = (await (await fetch(multiApp.url + "/api/config")).json()) as { config: DualModelConfigSummary };
      expect(after.config.actor).toMatchObject({
        source: "manual",
        apiStyle: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        hasApiKey: true
      });
    } finally {
      await multiApp.close();
    }
  });

  it("hydrates legacy saved dossiers with subGoals and coverage gaps on load, and feeds AST symbolEdges & currentPhase to narrator", async () => {
    const sessionsDir = join(root, "legacy-sessions");
    await mkdir(sessionsDir);
    await mkdir(join(repo, "packages/shared/src"), { recursive: true });
    await mkdir(join(repo, "apps/web/src"), { recursive: true });
    await writeFile(join(repo, "packages/shared/src/types.ts"), "export interface PlanContract { id: string }\nexport function useContract(): string { return 'ok'; }\n");
    await writeFile(join(repo, "apps/web/src/App.tsx"), 'import { useContract } from "../../../packages/shared/src/types.js";\nexport function AppView() { return useContract(); }\n');

    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, sessionsDir, repoRoot: repo });
    await writeFile(
      join(sessionsDir, "legacy-session-1.json"),
      JSON.stringify({
        id: "legacy-session-1",
        title: "Legacy flow trace",
        task: "Trace flow between packages/shared and apps/web",
        sourceKind: "open-cot-api",
        repoRoot: repo,
        status: "completed",
        activeStepIndex: 0,
        liveFollow: false,
        activeSkillId: "intent-dissector",
        createdAt: "2026-12-04T00:00:00Z",
        updatedAt: "2026-12-04T00:00:00Z",
        steps: [
          {
            id: "step:0",
            index: 0,
            timestamp: "2026-12-04T00:00:00Z",
            phase: "read",
            actionKind: "read",
            toolSummary: "Read types.ts",
            rawReasoning: "Actually, discard the old type guess.",
            targetFiles: ["packages/shared/src/types.ts"],
            primaryFile: "packages/shared/src/types.ts",
            focusRange: { startLine: 2, endLine: 2 },
            blastRadiusFiles: [],
            narrator: { source: "heuristic", status: "ready", title: "Read types", why: "Check contract", whatFound: "Found useContract" }
          }
        ],
        dossier: {
          source: "llm",
          status: "ready",
          model: "legacy-model",
          skillId: "intent-dissector",
          generatedAt: "2026-12-04T00:00:00Z",
          stepCount: 1,
          ruleVersion: DOSSIER_RULE_VERSION,
          goal: "Legacy LLM preserved goal",
          summary: "Only read shared types so far.",
          phases: [{ title: "Verify shared contract", startStep: 0, endStep: 0, summary: "Read types.ts" }],
          pivots: [],
          keyFiles: [{ file: "packages/shared/src/types.ts", role: "contract" }]
        }
      })
    );

    const loaded = await post("/api/sessions/legacy-session-1/load");
    expect(loaded.status).toBe(200);
    const loadedJson = (await loaded.json()) as { session: TourSession; graph: CodeGraph };
    expect(loadedJson.session.dossier).toMatchObject({
      source: "llm",
      goal: "Legacy LLM preserved goal",
      coverageStats: expect.objectContaining({ visitedModules: ["packages/shared"] }),
      subGoals: expect.arrayContaining([
        expect.objectContaining({ id: "goal:packages/shared", status: "exploring" }),
        expect.objectContaining({ id: "goal:apps/web", status: "unvisited" })
      ]),
      coverageGaps: expect.arrayContaining([
        expect.objectContaining({ area: "apps/web", suggestedFiles: ["apps/web/src/App.tsx"] })
      ])
    });

    await post("/api/config", {
      narrator: { source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true }
    });
    const narrateSpy = vi.spyOn(app.state.narrator, "narrateWithLlm")
      .mockImplementation(async (note) => app.state.narrator.narrateInstant(note));
    const { events } = await socket("web");

    app.state.addStep(app.state.session!, {
      id: "step:1",
      index: 1,
      timestamp: new Date().toISOString(),
      phase: "read",
      actionKind: "read",
      toolSummary: "Read App.tsx",
      rawReasoning: "Check web call site",
      targetFiles: ["apps/web/src/App.tsx"],
      primaryFile: "apps/web/src/App.tsx",
      focusRange: { startLine: 1, endLine: 2 },
      blastRadiusFiles: [],
      narrator: { source: "heuristic", status: "ready", title: "", why: "", whatFound: "" }
    }, true);

    await vi.waitFor(() => expect(events.some((e) => e.type === "session.dossier" && e.dossier.stepCount === 2)).toBe(true));
    expect(app.state.session?.dossier?.coverageStats?.visitedModules).toEqual(["packages/shared", "apps/web"]);

    expect((await post("/api/steps/0/narrate")).status).toBe(200);
    expect(narrateSpy.mock.calls.at(-1)?.[0]).toMatchObject({
      nextStepContext: expect.objectContaining({
        primaryFile: "apps/web/src/App.tsx",
        symbolCallEdges: [expect.stringContaining("AppView -[call]-> useContract")]
      }),
      dossier: expect.objectContaining({
        goal: "Trace flow between packages/shared and apps/web",
        currentPhase: expect.objectContaining({ title: expect.any(String), startStep: 0 })
      })
    });
  });

  it("queues only a focused 5-step window on loadSavedSession and debounces dossier per batch with adaptive cadence", async () => {
    const sessionsDir = join(root, "long-sessions");
    await mkdir(sessionsDir, { recursive: true });
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, sessionsDir, repoRoot: repo });
    const makeStep = (idx: number) => ({
      id: `step:${idx}`,
      index: idx,
      timestamp: "2026-12-05T00:00:00Z",
      phase: "read" as const,
      actionKind: "read" as const,
      toolSummary: `Read file ${idx}`,
      rawReasoning: `Inspect step ${idx}`,
      targetFiles: ["loader.ts"],
      primaryFile: "loader.ts",
      focusRange: { startLine: 1, endLine: 2 },
      blastRadiusFiles: [],
      narrator: { source: "heuristic" as const, status: "ready" as const, title: `Step ${idx}`, why: "Inspect", whatFound: "Found" }
    });

    await writeFile(
      join(sessionsDir, "long-saved-18.json"),
      JSON.stringify({
        id: "long-saved-18",
        title: "Long saved session",
        task: "Inspect 18 steps",
        sourceKind: "agent-replay",
        repoRoot: repo,
        status: "completed",
        steps: Array.from({ length: 18 }, (_, i) => makeStep(i)),
        activeStepIndex: 10,
        liveFollow: false,
        createdAt: "2026-12-05T00:00:00Z",
        updatedAt: "2026-12-05T00:00:00Z"
      })
    );

    await post("/api/config", {
      narrator: { source: "manual", baseUrl: "http://127.0.0.1:8123/v1", model: "fixture", apiKey: MANUAL_FIXTURE, enabled: true }
    });

    const narrateIndices: number[] = [];
    vi.spyOn(app.state.narrator, "narrateWithLlm").mockImplementation(async (note) => {
      narrateIndices.push(note.stepIndex);
      return { ...app.state.narrator.narrateInstant(note), source: "llm" };
    });
    vi.spyOn(app.state.narrator, "narrateBatchWithLlm").mockImplementation(async (inputs) => {
      narrateIndices.push(...inputs.map((input) => input.stepIndex));
      return new Map(inputs.map((input) => [input.stepIndex, app.state.narrator.narrateInstant(input)]));
    });

    const loaded = await post("/api/sessions/long-saved-18/load");
    expect(loaded.status).toBe(200);
    await vi.waitFor(() => expect(narrateIndices.length).toBe(5));
    await new Promise((r) => setTimeout(r, 40));
    expect(narrateIndices).toHaveLength(5);
    expect(new Set(narrateIndices)).toEqual(new Set([9, 10, 11, 12, 13]));

    const stateAnalyzeInstantSpy = vi.spyOn(app.state, "analyzeInstant");
    const analyzeLlmSpy = vi.spyOn(app.state.narrator, "analyzeSessionWithLlm")
      .mockImplementation(async (input) => ({ ...app.state.narrator.analyzeSessionInstant(input), source: "llm" }));

    // Batch add 12 steps at once -> state.analyzeInstant called once per batch, LLM triggers once (stepCount=30, interval=4)
    app.state.addStepsBatch(
      app.state.session!,
      Array.from({ length: 12 }, (_, idx) => makeStep(18 + idx))
    );
    expect(stateAnalyzeInstantSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(analyzeLlmSpy).toHaveBeenCalledTimes(1));

    // Advance to 45 steps (< 8 interval since last triggered at 30? Wait: 45-30=15 >= 8; add 4 steps at 46 -> 45+2=47 -> let's test adaptive interval above 40!)
    // At count=30 lastDossierStepCount=30. Adding a 12-step batch brings count=42 (interval 8 since 42 > 40, diff 12 >= 8 -> triggers).
    app.state.addStepsBatch(
      app.state.session!,
      Array.from({ length: 12 }, (_, idx) => makeStep(30 + idx))
    );
    await vi.waitFor(() => expect(analyzeLlmSpy).toHaveBeenCalledTimes(2));

    // At count=42 (<= 80, interval=8), adding 4 steps -> count=46 (diff 4 < 8) should NOT trigger LLM dossier synthesis!
    app.state.addStepsBatch(
      app.state.session!,
      Array.from({ length: 4 }, (_, idx) => makeStep(42 + idx))
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(analyzeLlmSpy).toHaveBeenCalledTimes(2);
  });

  it("emits single-frame steps.batch for multi-step batches and preserves sidecar session index caching & invalidation", async () => {
    const sessionsDir = join(root, "indexed-sessions");
    await mkdir(sessionsDir, { recursive: true });
    await app.close();
    app = await startServer({ port: 0, configPath, dshHome, sessionsDir, repoRoot: repo });

    const { events } = await socket("web");
    const created = await app.state.newSession(
      { title: "Batch & Index Test", task: "Check batch WS", repoRoot: repo, sourceKind: "agent-live", status: "watching" },
      testSteps(2)
    );

    const makeStep = (idx: number): TourStep => ({
      id: "batch-" + idx,
      index: idx,
      timestamp: "2026-12-06T16:15:" + String(idx).padStart(2, "0") + ".000Z",
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolSummary: "Read file " + idx,
      rawReasoning: "inspect " + idx,
      targetFiles: ["src/a.ts"],
      primaryFile: "src/a.ts",
      blastRadiusFiles: [],
      transitionLabel: "精读",
      narrator: { source: "heuristic", status: "ready", title: "Step " + idx, why: "", whatFound: "" }
    });

    events.length = 0;
    app.state.addStepsBatch(created, [makeStep(2), makeStep(3), makeStep(4), makeStep(5)]);
    await vi.waitFor(() => expect(events.some((e) => e.type === "steps.batch")).toBe(true));
    expect(events.filter((e) => e.type === "steps.batch")).toHaveLength(1);
    expect(events.filter((e) => e.type === "step.added")).toHaveLength(0);
    expect((events.find((e) => e.type === "steps.batch") as Extract<ServerWsEvent, { type: "steps.batch" }>).steps).toHaveLength(4);

    events.length = 0;
    app.state.addStepsBatch(created, [makeStep(6)]);
    await vi.waitFor(() => expect(events.some((e) => e.type === "step.added")).toBe(true));
    expect(events.filter((e) => e.type === "step.added")).toHaveLength(1);
    expect(events.filter((e) => e.type === "steps.batch")).toHaveLength(0);

    // Trigger save + list -> .index.json created with mode 0600 and serves cached summaries
    const firstList = (await (await get("/api/sessions")).json()) as { sessions: SavedSessionSummary[] };
    expect(firstList.sessions.find((s) => s.id === created.id)?.stepCount).toBe(7);

    const indexPath = join(sessionsDir, ".index.json");
    if (process.platform !== "win32") {
      expect((await stat(indexPath)).mode & 0o777).toBe(0o600);
    }
    const indexBefore = JSON.parse(await readFile(indexPath, "utf8")) as {
      version: number;
      entries: Record<string, { mtimeMs: number; size: number; summary: SavedSessionSummary }>;
    };
    expect(indexBefore.version).toBe(1);
    expect(indexBefore.entries[created.id]?.summary.stepCount).toBe(7);

    // Replace summary inside .index.json without touching session file -> second GET /api/sessions uses cached summary
    indexBefore.entries[created.id].summary.title = "Cached Title Override";
    await writeFile(indexPath, JSON.stringify(indexBefore) + "\n", { mode: 0o600 });
    const cachedList = (await (await get("/api/sessions")).json()) as { sessions: SavedSessionSummary[] };
    expect(cachedList.sessions.find((s) => s.id === created.id)?.title).toBe("Cached Title Override");

    // Modify the underlying session file -> size/mtime invalidates cache and refreshes title
    const sessionPath = join(sessionsDir, created.id + ".json");
    const diskSession = JSON.parse(await readFile(sessionPath, "utf8")) as TourSession;
    diskSession.title = "Externally Updated Session Title";
    await writeFile(sessionPath, JSON.stringify(diskSession, null, 2) + "\n", { mode: 0o600 });
    const invalidatedList = (await (await get("/api/sessions")).json()) as { sessions: SavedSessionSummary[] };
    expect(invalidatedList.sessions.find((s) => s.id === created.id)?.title).toBe("Externally Updated Session Title");

    // Clear active session first so delete succeeds without active conflict, then verify delete removes ID from .index.json
    await post("/api/session/clear");
    expect((await fetch(app.url + "/api/sessions/" + created.id, { method: "DELETE" })).status).toBe(200);
    const indexAfterDelete = JSON.parse(await readFile(indexPath, "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(indexAfterDelete.entries[created.id]).toBeUndefined();
  });

  it("exposes GET /api/telemetry, broadcasts session.telemetry and chat.tool traces cleanly", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    expect(await (await get("/api/telemetry")).json()).toEqual({ telemetry: null });

    const { events } = await socket("web");
    const session = await app.state.newSession(
      { title: "Telemetry Test", task: "Inspect telemetry", repoRoot: repo, sourceKind: "open-cot-api", status: "completed" },
      testSteps(1)
    );
    app.state.recordTelemetry(session, {
      id: "tel-1",
      role: "actor",
      model: "fixture-model",
      timestamp: "2026-12-06T00:00:00Z",
      latencyMs: 150,
      ttftMs: 45,
      promptTokens: 800,
      cachedTokens: 400,
      completionTokens: 60,
      reasoningTokens: 0,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: false,
      toolCallCount: 2,
      cacheHits: 1,
      loopGuardsTriggered: 1,
      status: "ok"
    });
    const pendingMsg = app.state.appendChatMessage(session, {
      channel: "narrator",
      role: "assistant",
      content: "",
      status: "pending"
    });
    app.state.appendChatToolTrace(session, "narrator", pendingMsg.id, {
      id: "trace-1",
      toolName: "find_references",
      summary: "References to load",
      durationMs: 12,
      status: "ok"
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session.telemetry")).toBe(true);
      expect(events.some((e) => e.type === "chat.tool")).toBe(true);
    });

    const telemetryPayload = (await (await get("/api/telemetry")).json()) as {
      telemetry: { totalCalls: number; promptCacheHitRatio: number; toolCacheHits: number } | null;
    };
    expect(telemetryPayload.telemetry).toMatchObject({
      totalCalls: 1,
      promptCacheHitRatio: 0.5,
      toolCacheHits: 1
    });
  });

  it("forks sessions from step K with preserved LLM narration, model override, redaction, and computes trajectory diffs", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });

    // 1. Seed a parent session with 1 LLM-narrated step and 2 trailing steps, plus mock upstream for open-cot fork
    const upstreamRequests: Array<{ model?: string; reasoning_effort?: string; bodyText: string }> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as { model?: string; reasoning_effort?: string };
      upstreamRequests.push({ model: parsed.model, reasoning_effort: parsed.reasoning_effort, bodyText: raw });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Forked branch inspected index.ts safely." } }],
          usage: { prompt_tokens: 450, completion_tokens: 30 }
        })
      );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");

    try {
      const addr = upstream.address();
      if (!addr || typeof addr === "string") throw new Error("Mock upstream failed");

      await post("/api/config", {
        actor: {
          source: "manual",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          model: "default-actor",
          apiKey: MANUAL_FIXTURE,
          reasoningEffort: "low"
        },
        narrator: { enabled: false }
      });

      const parentSteps = testSteps(3);
      parentSteps[0] = {
        ...parentSteps[0],
        toolName: "read_symbol",
        toolArgs: { name: "load" },
        narrator: {
          source: "llm",
          status: "ready",
          model: "narrator-fixture",
          title: "Frozen LLM step 0",
          why: "Inspect load entry",
          whatFound: "Confirmed load() in load.ts"
        }
      };

      const parent = await app.state.newSession(
        {
          title: "Parent investigation",
          task: "Audit load and index",
          repoRoot: repo,
          sourceKind: "open-cot-api",
          status: "completed",
          actorModel: "default-actor"
        },
        parentSteps
      );

      // 2. Fork at step index 1 with model override, reasoningEffort override, and secret-containing guidance
      const forkResp = await post("/api/session/fork", {
        forkStepIndex: 1,
        guidance: `Inspect index.ts without leaking ${MANUAL_FIXTURE}`,
        mode: "open-cot-api",
        actorModel: "fork-override-model",
        reasoningEffort: "high",
        maxSteps: 6
      });
      expect(forkResp.status).toBe(202);
      const forkJson = (await forkResp.json()) as { session: TourSession; parentSessionId: string };
      expect(forkJson.parentSessionId).toBe(parent.id);
      expect(forkJson.session.forkOrigin).toMatchObject({
        parentSessionId: parent.id,
        forkedFromStepIndex: 1,
        parentTotalSteps: 3,
        overrideModel: "fork-override-model",
        overrideReasoningEffort: "high"
      });
      // Redacted guidance & preserved frozen LLM narrator on prefix step 0
      expect(forkJson.session.forkOrigin?.guidance).not.toContain(MANUAL_FIXTURE);
      expect(forkJson.session.steps[0].narrator).toMatchObject({
        source: "llm",
        title: "Frozen LLM step 0"
      });

      await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"), { timeout: 3000 });
      expect(upstreamRequests.length).toBeGreaterThanOrEqual(1);
      expect(upstreamRequests[0].model).toBe("fork-override-model");
      expect(upstreamRequests[0].reasoning_effort).toBe("high");
      expect(upstreamRequests[0].bodyText).not.toContain(MANUAL_FIXTURE);
      expect(upstreamRequests[0].bodyText).toContain("[Time-Travel Fork at Step #2]");

      // Parent session should remain saved on disk with forkOrigin recorded for the child
      const savedList = (await (await get("/api/sessions")).json()) as { sessions: SavedSessionSummary[] };
      expect(savedList.sessions.some((s) => s.id === parent.id)).toBe(true);
      expect(savedList.sessions.find((s) => s.id === forkJson.session.id)?.forkOrigin?.parentSessionId).toBe(parent.id);

      // 3. Verify GET /api/sessions/:id/diff (implicit parent and validation failures)
      const diffResp = await get(`/api/sessions/${forkJson.session.id}/diff`);
      expect(diffResp.status).toBe(200);
      const diffBody = (await diffResp.json()) as { diff: TrajectoryDiffReport };
      expect(diffBody.diff.baselineSessionId).toBe(parent.id);
      expect(diffBody.diff.candidateSessionId).toBe(forkJson.session.id);
      expect(diffBody.diff.divergenceStepIndex).toBe(1);

      const explicitDiff = await get(`/api/sessions/${forkJson.session.id}/diff?compareTo=${parent.id}`);
      expect(explicitDiff.status).toBe(200);

      // Parent has no forkOrigin -> 400 when no compareTo supplied; non-existent -> 404
      expect((await get(`/api/sessions/${parent.id}/diff`)).status).toBe(400);
      expect((await get("/api/sessions/nonexistent_session_999/diff")).status).toBe(404);

      // Local-guided fork smoke test from current session
      const guidedFork = await post("/api/session/fork", {
        forkStepIndex: 1,
        guidance: "Check index.ts locally",
        mode: "local-guided",
        maxSteps: 4
      });
      expect(guidedFork.status).toBe(202);
      await vi.waitFor(() => expect(app.state.session?.status).toBe("completed"), { timeout: 3000 });
      expect(app.state.session?.steps.length).toBeGreaterThanOrEqual(2);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("distills/recalls hash-invalidated repo memories and exports valid OTLP gen_ai.* traces", async () => {
    await post("/api/workspace/scan", { repoRoot: repo });
    expect((await get("/api/session/otel")).status).toBe(404);

    const session = await app.state.newSession(
      {
        title: "Memory & OTel Session",
        task: "Verify load() invariant",
        repoRoot: repo,
        sourceKind: "open-cot-api",
        status: "completed",
        actorModel: "gpt-4.1-mini"
      },
      [
        {
          id: "mstep:0",
          index: 0,
          timestamp: "2026-12-06T12:00:00.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_symbol",
          toolSummary: "Read load()",
          rawReasoning: "Checking load return string",
          targetFiles: ["load.ts"],
          primaryFile: "load.ts",
          focusRange: { startLine: 1, endLine: 3, symbolName: "load" },
          blastRadiusFiles: [],
          narrator: {
            source: "llm",
            status: "ready",
            title: "Verify load entry",
            why: "Check return value",
            whatFound: "Confirmed load() in load.ts",
            pitfalls: ["Keep load() export compatible with index.ts"],
            grounding: { status: "verified", score: 1, checkedClaims: 1, verifiedClaims: 1, repairAttempts: 0, issues: [] }
          }
        }
      ]
    );
    app.state.recordTelemetry(session, {
      id: "otel-c1",
      role: "actor",
      model: "gpt-4.1-mini",
      timestamp: "2026-12-06T12:00:01.000Z",
      latencyMs: 120,
      promptTokens: 500,
      cachedTokens: 200,
      completionTokens: 60,
      reasoningTokens: 0,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: false,
      status: "ok"
    });

    const distillRes = await post("/api/memory/distill", {});
    expect(distillRes.status).toBe(200);
    const distillBody = (await distillRes.json()) as { added: number; entries: Array<{ id: string }> };
    expect(distillBody.added).toBeGreaterThanOrEqual(1);

    const memRes = await get("/api/memory?query=load&file=load.ts");
    expect(memRes.status).toBe(200);
    const memBody = (await memRes.json()) as RepoMemoryValidationResult & { matched: Array<{ id: string }> };
    expect(memBody.active.length).toBeGreaterThanOrEqual(1);
    expect(memBody.stale).toHaveLength(0);
    expect(memBody.matched.length).toBeGreaterThanOrEqual(1);

    // Edit load.ts -> GET /api/memory immediately flags old anchor hash as stale
    await writeFile(join(repo, "load.ts"), 'export function load() {\n  return "updated fixture";\n}\n');
    const afterEditMem = (await (await get("/api/memory")).json()) as RepoMemoryValidationResult;
    expect(afterEditMem.active).toHaveLength(0);
    expect(afterEditMem.stale.length).toBeGreaterThanOrEqual(1);
    expect(afterEditMem.stale[0].reason).toBe("modified");

    // Delete stale entry cleanly via DELETE /api/memory/:id
    const delId = afterEditMem.stale[0].entry.id;
    const delRes = await fetch(`${app.url}/api/memory/${encodeURIComponent(delId)}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    // Export OTLP trace from both active session and saved snapshot
    const otelActive = (await (await get("/api/session/otel")).json()) as OtelExportTraceServiceRequest;
    expect(validateOtelTracePayload(otelActive)).toMatchObject({ valid: true, spanCount: 3 });

    const otelSavedRes = await get(`/api/sessions/${session.id}/otel`);
    expect(otelSavedRes.status).toBe(200);
    const otelSaved = (await otelSavedRes.json()) as OtelExportTraceServiceRequest;
    expect(validateOtelTracePayload(otelSaved)).toMatchObject({ valid: true, spanCount: 3 });
  });
});
