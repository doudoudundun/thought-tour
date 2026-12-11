import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { hashContentSha256, upsertRepoMemories } from "@thought-tour/code-graph";
import { startMcpStdioServer } from "./index.js";

const runGit = promisify(execFile);
const tempDirs: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<void> {
  await runGit("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "MCP Test",
      GIT_AUTHOR_EMAIL: "mcp@thought-tour.local",
      GIT_COMMITTER_NAME: "MCP Test",
      GIT_COMMITTER_EMAIL: "mcp@thought-tour.local"
    }
  });
}

async function makeWorkspace() {
  const root = await mkdtemp(join(import.meta.dirname, ".mcp-fixture-"));
  tempDirs.push(root);

  const repo = join(root, "repo");
  const dshHome = join(root, "dsh-home");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(dshHome, "sessions/work/sess-1"), { recursive: true });

  await writeFile(
    join(repo, "src/auth.ts"),
    [
      "export interface SessionToken { userId: string }",
      "export function verifyToken(raw: string): SessionToken {",
      "  return { userId: raw.trim() };",
      "}"
    ].join("\n")
  );
  await writeFile(
    join(repo, "src/index.ts"),
    [
      'import { verifyToken } from "./auth.js";',
      "export function handleAuth(header: string): string {",
      "  return verifyToken(header).userId;",
      "}"
    ].join("\n")
  );

  const authSrc = [
    "export interface SessionToken { userId: string }",
    "export function verifyToken(raw: string): SessionToken {",
    "  return { userId: raw.trim() };",
    "}"
  ].join("\n");
  await upsertRepoMemories(repo, [
    {
      kind: "invariant",
      claim: "verifyToken trims raw token before returning SessionToken",
      anchors: [{ file: "src/auth.ts", sha256: hashContentSha256(authSrc), symbols: ["verifyToken"] }],
      confidence: 0.92
    },
    {
      kind: "pitfall",
      claim: "Stale outdated hash entry should be invalidated",
      anchors: [{ file: "src/auth.ts", sha256: "0".repeat(64) }],
      confidence: 0.7
    }
  ]);

  const logPath = join(dshHome, "sessions/work/sess-1/session.jsonl");
  const rows = [
    { type: "session/header", title: "Audit token verification", cwd: repo },
    { type: "user/message", content: "Check handleAuth and verifyToken" },
    { type: "tool/call", id: "t1", toolName: "read_file", args: { path: "src/auth.ts" } },
    { type: "tool/result", id: "t1", output: "export function verifyToken" },
    { type: "tool/call", id: "t2", toolName: "read_file", args: { path: "src/auth.ts" } },
    { type: "tool/result", id: "t2", output: "export function verifyToken" }
  ];
  await writeFile(logPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  return { repo, dshHome, logPath };
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((d) => rm(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined))
  );
});

describe("@thought-tour/mcp-server stdio JSON-RPC", () => {
  it("serves initialize, tools/list, tools/call (including pack_context and diagnostics), resources, and errors", async () => {
    const { repo, dshHome } = await makeWorkspace();
    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];

    let buf = "";
    output.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) responses.push(JSON.parse(part) as Record<string, unknown>);
      }
    });

    const server = startMcpStdioServer({
      repoRoot: repo,
      agentHomes: { dshHome, claudeHome: join(repo, ".none"), codexHome: join(repo, ".none"), geminiHome: join(repo, ".none") },
      input,
      output
    });

    const send = (payload: unknown) => {
      input.write(JSON.stringify(payload) + "\n");
    };

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pack_context", arguments: { query: "verifyToken", budgetTokens: 800 } } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_symbol", arguments: { name: "verifyToken" } } });
    send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_trajectory_diagnostics", arguments: {} } });
    send({ jsonrpc: "2.0", id: 6, method: "resources/list" });
    send({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "thought-tour://blueprint" } });
    send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "recall_repo_memory", arguments: { query: "verifyToken" } } });
    send({ jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "thought-tour://memory" } });
    send({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "nonexistent_tool", arguments: {} } });
    send({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "get_call_hierarchy", arguments: { file: "src/auth.ts", symbol: "verifyToken", depth: 2 } } });
    send({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "get_call_hierarchy", arguments: { file: ".env", symbol: "SECRET" } } });

    input.end();
    await server.done;

    const byId = new Map(responses.map((r) => [r.id, r]));
    expect((byId.get(1)?.result as Record<string, unknown>)?.protocolVersion).toBe("2024-11-05");

    const listed = ((byId.get(2)?.result as Record<string, unknown>)?.tools as Array<{ name: string }>).map((t) => t.name);
    expect(listed).toEqual([
      "get_repo_overview",
      "pack_context",
      "find_symbol",
      "read_symbol",
      "find_references",
      "inspect_dependencies",
      "get_trajectory_diagnostics",
      "recall_repo_memory",
      "get_call_hierarchy",
      "plan_git_walkthrough"
    ]);

    const packText = (((byId.get(3)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    expect(packText).toContain("src/auth.ts");

    const symText = (((byId.get(4)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    expect(symText).toContain("Symbol: verifyToken");

    const diagText = (((byId.get(5)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    const diagJson = JSON.parse(diagText) as { diagnostics: { antiPatterns: Array<{ kind: string }> } };
    expect(diagJson.diagnostics.antiPatterns.some((a) => a.kind === "doom_loop")).toBe(true);

    const resList = ((byId.get(6)?.result as Record<string, unknown>)?.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(resList).toEqual(["thought-tour://blueprint", "thought-tour://sessions/recent", "thought-tour://memory"]);

    const bpText = (((byId.get(7)?.result as Record<string, unknown>)?.contents as Array<{ text: string }>)[0]?.text) ?? "";
    expect(bpText).toContain("blueprint");

    const memToolText = (((byId.get(8)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    const memToolJson = JSON.parse(memToolText) as {
      totalActive: number;
      staleInvalidatedCount: number;
      matched: Array<{ claim: string }>;
    };
    expect(memToolJson.totalActive).toBe(1);
    expect(memToolJson.staleInvalidatedCount).toBe(1);
    expect(memToolJson.matched[0].claim).toContain("verifyToken");

    const memResText = (((byId.get(9)?.result as Record<string, unknown>)?.contents as Array<{ text: string }>)[0]?.text) ?? "";
    expect(JSON.parse(memResText).active).toHaveLength(1);

    expect((byId.get(10)?.error as { code: number })?.code).toBe(-32602);

    const hierText = (((byId.get(11)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    const hierJson = JSON.parse(hierText) as {
      target: { symbol: string };
      incoming: Array<{ file: string; symbol: string }>;
    };
    expect(hierJson.target.symbol).toBe("verifyToken");
    expect(hierJson.incoming.some((n) => n.file === "src/index.ts" && n.symbol === "handleAuth")).toBe(true);

    expect((byId.get(12)?.result as Record<string, unknown>)?.isError).toBe(true);
  });

  it("plans upstream-first Git diff walkthroughs with changed symbols via plan_git_walkthrough", async () => {
    const { repo, dshHome } = await makeWorkspace();
    await git(repo, "init");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "init");
    await writeFile(
      join(repo, "src/auth.ts"),
      [
        "export interface SessionToken { userId: string; role?: string }",
        "export function verifyToken(raw: string): SessionToken {",
        '  return { userId: raw.trim(), role: "user" };',
        "}"
      ].join("\n")
    );
    await writeFile(
      join(repo, "src/index.ts"),
      [
        'import { verifyToken } from "./auth.js";',
        "export function handleAuth(header: string): string {",
        "  const tok = verifyToken(header);",
        '  return `${tok.userId}:${tok.role ?? ""}`;',
        "}"
      ].join("\n")
    );

    const input = new PassThrough();
    const output = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim()) responses.push(JSON.parse(part) as Record<string, unknown>);
      }
    });

    const server = startMcpStdioServer({
      repoRoot: repo,
      agentHomes: { dshHome, claudeHome: join(repo, ".none"), codexHome: join(repo, ".none"), geminiHome: join(repo, ".none") },
      input,
      output
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "plan_git_walkthrough", arguments: { scope: "worktree" } } }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "plan_git_walkthrough", arguments: { scope: "ref", ref: "--exec=bad" } } }) + "\n");
    input.end();
    await server.done;

    const byId = new Map(responses.map((r) => [r.id, r]));
    const planText = (((byId.get(1)?.result as Record<string, unknown>)?.content as Array<{ text: string }>)[0]?.text) ?? "";
    const planJson = JSON.parse(planText) as {
      available: boolean;
      totalFiles: number;
      orderedFiles: Array<{ file: string; changedSymbols: string[] }>;
    };
    expect(planJson.available).toBe(true);
    expect(planJson.totalFiles).toBe(2);
    expect(planJson.orderedFiles.map((f) => f.file)).toEqual(["src/auth.ts", "src/index.ts"]);
    expect(planJson.orderedFiles[0]?.changedSymbols).toContain("verifyToken");

    expect((byId.get(2)?.result as Record<string, unknown>)?.isError).toBe(true);
  });
});
