import { appendFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeGraph, DshSessionSummary, DualModelConfigSummary, ServerWsEvent, TourSession, WorkbenchStateResponse } from "@thought-tour/shared";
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
const clients: WebSocket[] = [];

beforeEach(async () => {
  vi.stubEnv("DEEPSEEK_API_KEY", "");
  vi.stubEnv("OPENROUTER_API_KEY", "");
  root = await mkdtemp(join(import.meta.dirname, ".fixture-"));
  repo = join(root, "repo");
  configPath = join(root, "config/config.json");
  dshHome = join(root, "dsh");
  webDist = join(root, "web");
  await Promise.all([mkdir(repo), mkdir(dshHome), mkdir(webDist)]);
  await writeFile(join(repo, "index.ts"), 'import { load } from "./load.js";\nexport default load;\n');
  await writeFile(join(repo, "load.ts"), 'export function load() {\n  return "workspace fixture";\n}\n');
  await writeFile(join(root, "outside.ts"), "outside workspace");
  await symlink(join(root, "outside.ts"), join(repo, "escape.ts"));
  await writeFile(join(webDist, "index.html"), "<!doctype html><main>Fixture app</main>");
  await writeFile(join(webDist, "app.js"), 'console.log("fixture");');
  app = await startServer({ port: 0, configPath, dshHome, webDist });
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate();
  await app?.close();
  if (root) await rm(root, { recursive: true, force: true });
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

describe("ThoughtTour server", () => {
  it("serves health, scans source, confines file access and serves the built SPA", async () => {
    expect(await (await get("/api/health")).json()).toEqual({ ok: true });
    const scan = await post("/api/workspace/scan", { repoRoot: repo });
    expect(scan.status).toBe(200);
    expect((await scan.json() as { graph: CodeGraph }).graph.edges).toHaveLength(1);
    const file = await get("/api/file?relPath=load.ts");
    expect(await file.json()).toMatchObject({ relPath: "load.ts", language: "typescript", totalLines: 4 });
    for (const target of ["../outside.ts", "escape.ts", join(root, "outside.ts"), "foo\\..\\outside.ts"]) {
      expect((await get("/api/file?relPath=" + encodeURIComponent(target))).status).toBe(403);
    }
    expect(await (await get("/tour/new")).text()).toContain("Fixture app");
    expect((await get("/app.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await get("/api/unknown")).status).toBe(404);
    expect((await fetch(app.url + "/api/state", { headers: { Origin: "https://remote.invalid" } })).status).toBe(403);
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
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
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

  it("rejects a symlink at the config path without changing its target", async () => {
    const target = join(dshHome, ".credentials.yaml");
    const link = join(root, "linked-config.json");
    await writeFile(target, "refs:\n  DSH_KEY: " + DSH_FIXTURE + "\n", { mode: 0o644 });
    await symlink(target, link);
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
    expect((await post("/api/tasks/run", { task: "Trace the load function", mode: "auto" })).status).toBe(202);
    await vi.waitFor(() => expect(web.events).toContainEqual({ type: "session.status", status: "completed" }), { timeout: 5000 });
    expect(web.events.filter((event) => event.type === "step.added")).toHaveLength(6);
    const state = await (await get("/api/state")).json() as WorkbenchStateResponse;
    expect(state.session).toMatchObject({ sourceKind: "local-guided", activeStepIndex: 5, status: "completed" });
    expect(state.session?.steps[0].narrator).toMatchObject({ source: "heuristic", status: "ready" });
    expect((await post("/api/steps/0/select")).status).toBe(200);
    web.conn.send(JSON.stringify({ type: "nav.next" }));
    await vi.waitFor(() => {
      const next = { type: "step.active", activeStepIndex: 1, liveFollow: false };
      expect(web.events.at(-1)).toEqual(next);
      expect(vscode.events.at(-1)).toEqual(next);
    });
    vscode.conn.send(JSON.stringify({ type: "nav.prev" }));
    await vi.waitFor(() => {
      const previous = { type: "step.active", activeStepIndex: 0, liveFollow: false };
      expect(web.events.at(-1)).toEqual(previous);
      expect(vscode.events.at(-1)).toEqual(previous);
    });
    expect((await post("/api/steps/1/narrate")).status).toBe(200);
  });

  it("replays a DSH log, redacts its credentials in HTTP and live WS, then stops watching", async () => {
    await writeFile(join(dshHome, ".credentials.yaml"), "refs:\n  FIXTURE: " + DSH_FIXTURE + "\n");
    const folder = join(dshHome, "sessions/work/id");
    await mkdir(folder, { recursive: true });
    const logPath = join(folder, "session.jsonl");
    const line = (value: object) => JSON.stringify(value) + "\n";
    await writeFile(logPath, line({ type: "session/header", title: "Fixture", cwd: repo })
      + line({ type: "assistant/message", content: "Hidden " + DSH_FIXTURE }));
    const discovered = await (await get("/api/dsh/sessions?includeEmpty=true")).json() as { sessions: DshSessionSummary[] };
    expect(discovered.sessions).toHaveLength(1);
    const ws = await socket("web");
    const imported = await post("/api/dsh/import", { logPath, liveWatch: true });
    expect(imported.status).toBe(200);
    expect(await imported.text()).not.toContain(DSH_FIXTURE);
    await appendFile(logPath, line({ type: "assistant/message", content: "Follow-up " + DSH_FIXTURE }));
    await vi.waitFor(() => expect(ws.events.some((event) => event.type === "step.added")).toBe(true), { timeout: 2500 });
    expect(JSON.stringify(ws.events)).not.toContain(DSH_FIXTURE);
    const stopped = await (await post("/api/tasks/stop")).json() as { session: TourSession };
    expect(stopped.session.status).toBe("stopped");
  });

  it("uses the selected DSH model for each role and publishes the asynchronous narration", async () => {
    const calls: Array<{
      authorization?: string; custom?: string | string[];
      body: { model: string; reasoning_effort?: string; messages: unknown[] };
    }> = [];
    const upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push({ authorization: request.headers.authorization, custom: request.headers["x-fixture-header"], body });
      const content = body.model === "actor-fixture"
        ? "The loader is the entry point. " + DSH_FIXTURE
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
      expect(events.find((event) => event.type === "step.added")).toMatchObject({ step: { narrator: { source: "heuristic" } } });
      expect(events.find((event) => event.type === "step.narrated")).toMatchObject({
        narrator: { source: "llm", model: "narrator-fixture", title: "Fixture upgraded" }
      });
      expect(JSON.stringify(events)).not.toContain(DSH_FIXTURE);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        authorization: "Bearer " + DSH_FIXTURE, custom: HEADER_FIXTURE,
        body: { model: "actor-fixture", reasoning_effort: "medium" }
      });
      expect(calls[1].body.reasoning_effort).toBeUndefined();
      expect(JSON.stringify(calls[1].body.messages)).not.toContain(DSH_FIXTURE);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
