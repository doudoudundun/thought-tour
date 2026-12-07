import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { hashContentSha256, upsertRepoMemories } from "@thought-tour/code-graph";
import { startMcpStdioServer } from "./index.js";

const tempDirs: string[] = [];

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
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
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
      "recall_repo_memory"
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
  });
});
