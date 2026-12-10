import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { TourSession, TourStep } from "@thought-tour/shared";
import {
  MAX_EXTENSION_TEXT_BYTES,
  MAX_EXTENSION_TEXT_CHARS,
  readBoundedTextFile,
  resolveSafeAttachmentPath
} from "../src/attachment-utils.js";
import { extractStepTermLinks, findTermMatchesInLines, safeRelativePath } from "../src/highlight.js";
import { reduceSessionEvent, type SessionClientState } from "../src/ws-client.js";

const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const bundledCli = join(extensionRoot, "dist/server/cli.cjs");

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

function makeStep(overrides: Partial<TourStep> = {}): TourStep {
  return {
    id: "step-1",
    index: 0,
    timestamp: new Date().toISOString(),
    phase: "read",
    actionKind: "read",
    toolSummary: "read_file",
    targetFiles: ["packages/shared/src/types.ts"],
    primaryFile: "packages/shared/src/types.ts",
    blastRadiusFiles: [],
    focusRange: {
      startLine: 29,
      endLine: 42,
      symbolName: "CodeNode"
    },
    rawReasoning: "",
    narrator: {
      source: "heuristic",
      status: "ready",
      title: "精读共享类型",
      why: "确认数据结构",
      whatFound: "定义 CodeNode",
      nextStepUsage: "下一步 #4 消费 `CodeGraph` (L62) 与 TourStep(L138-158) 契约"
    },
    ...overrides
  };
}

describe("VS Code companion helpers", () => {
  it("blocks traversal, sensitive dotfiles, and private keys in relative paths", () => {
    expect(safeRelativePath("apps/server/src/server.ts")).toBe(true);
    expect(safeRelativePath("packages/shared/src/types.ts")).toBe(true);
    expect(safeRelativePath("../secret.txt")).toBe(false);
    expect(safeRelativePath("./apps/server/src/server.ts")).toBe(false);
    expect(safeRelativePath("apps\\server\\src\\server.ts")).toBe(false);
    expect(safeRelativePath(".git/config")).toBe(false);
    expect(safeRelativePath(".dsh/sessions/test.jsonl")).toBe(false);
    expect(safeRelativePath(".claude/projects/chat.jsonl")).toBe(false);
    expect(safeRelativePath(".codex/auth.json")).toBe(false);
    expect(safeRelativePath(".gemini/tmp/session.json")).toBe(false);
    expect(safeRelativePath(".env.local")).toBe(false);
    expect(safeRelativePath("config/secrets.yaml")).toBe(false);
    expect(safeRelativePath("keys/id_ed25519")).toBe(false);
    expect(safeRelativePath("certs/dev.pem")).toBe(false);
  });

  it("matches exact identifier terms with word boundaries and neighbor fallback", () => {
    const lines = [
      "import type { CodeGraph } from './types';",
      "export interface CodeNode {",
      "  code: string;",
      "  nodeCode: Code;",
      "}",
      "// Code summary at line 6",
      "export function renderCode() { return 1; }"
    ];

    const boundary = findTermMatchesInLines(lines, 1, 5, "Code");
    expect(boundary).toEqual([{ line0: 3, startCol: 12, endCol: 16 }]);

    const fallbackNeighbor = findTermMatchesInLines(lines, 1, 3, "renderCode");
    expect(fallbackNeighbor).toEqual([]);

    const fallbackWithin3 = findTermMatchesInLines(lines, 1, 4, "renderCode");
    expect(fallbackWithin3).toEqual([{ line0: 6, startCol: 16, endCol: 26 }]);

    const caseInsensitive = findTermMatchesInLines(lines, 2, 3, "codenode");
    expect(caseInsensitive).toEqual([{ line0: 1, startCol: 17, endCol: 25 }]);
  });

  it("extracts clickable contract term links from focusRange and nextStepUsage", () => {
    const links = extractStepTermLinks(makeStep());
    expect(links).toEqual([
      { label: "CodeNode", line: 29 },
      { label: "CodeGraph", line: 62 },
      { label: "TourStep", line: 138 }
    ]);
  });

  it("launches bundled CLI out-of-repo with bundled web UI, skills, scan, and agent APIs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "thought-tour-vscode-bundle-"));
    const homeDir = join(tempRoot, "home");
    const fixtureRepo = join(tempRoot, "fixture-repo");
    let child: ReturnType<typeof spawn> | undefined;

    try {
      await Promise.all([
        mkdir(join(homeDir, ".config"), { recursive: true }),
        mkdir(join(fixtureRepo, "src"), { recursive: true })
      ]);
      await Promise.all([
        writeFile(
          join(fixtureRepo, "src/helper.ts"),
          "export function greet(name: string): string { return `hi ${name}`; }\n"
        ),
        writeFile(
          join(fixtureRepo, "src/index.ts"),
          "import { greet } from './helper.js';\nexport const message = greet('world');\n"
        )
      ]);

      const url = await new Promise<string>((resolveUrl, rejectUrl) => {
        let output = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            rejectUrl(new Error(`Timed out waiting for server URL. Output:\n${output}`));
          }
        }, 10_000);

        child = spawn(process.execPath, [bundledCli, "--no-scan", "--port", "0", "--no-browser"], {
          cwd: tempRoot,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: homeDir,
            USERPROFILE: homeDir,
            APPDATA: homeDir,
            XDG_CONFIG_HOME: join(homeDir, ".config")
          },
          stdio: ["ignore", "pipe", "pipe"]
        });

        const inspect = (chunk: Buffer) => {
          output += chunk.toString("utf8");
          const match = /ThoughtTour is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
          if (match && !settled) {
            settled = true;
            clearTimeout(timer);
            resolveUrl(match[1]);
          }
        };

        child.stdout?.on("data", inspect);
        child.stderr?.on("data", inspect);
        child.once("error", (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectUrl(err);
          }
        });
        child.once("exit", (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectUrl(new Error(`Bundled server exited early (${code}). Output:\n${output}`));
          }
        });
      });

      const healthRes = await fetch(`${url}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      const webRes = await fetch(`${url}/`);
      expect(webRes.status).toBe(200);
      expect(webRes.headers.get("content-type")).toContain("text/html");
      const html = await webRes.text();
      expect(html).toContain('<div id="root">');

      const skillsRes = await fetch(`${url}/api/skills`);
      expect(skillsRes.status).toBe(200);
      const skillsData = (await skillsRes.json()) as { skills: Array<{ id: string }> };
      expect(skillsData.skills.length).toBeGreaterThanOrEqual(4);

      const scanRes = await fetch(`${url}/api/workspace/scan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoRoot: fixtureRepo })
      });
      expect(scanRes.status).toBe(200);
      const scanData = (await scanRes.json()) as {
        graph: { nodes: Array<{ id: string }>; edges: unknown[] };
      };
      expect(scanData.graph.nodes.some((node) => node.id === "src/index.ts")).toBe(true);
      expect(scanData.graph.edges.length).toBeGreaterThanOrEqual(1);

      const sessionsRes = await fetch(`${url}/api/agent/sessions`);
      expect(sessionsRes.status).toBe(200);
      const sessionsData = (await sessionsRes.json()) as { sessions: unknown[] };
      expect(Array.isArray(sessionsData.sessions)).toBe(true);
    } finally {
      if (child && child.exitCode === null) {
        await new Promise<void>((resolveExit) => {
          const killTimer = setTimeout(() => {
            child?.kill("SIGKILL");
            resolveExit();
          }, 2000);
          child?.once("exit", () => {
            clearTimeout(killTimer);
            resolveExit();
          });
          child?.kill("SIGTERM");
        });
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it("reduces WebSocket session events incrementally without mutating prior state", () => {
    const baseSession: TourSession = {
      id: "sess-1",
      title: "Demo",
      task: "Inspect repo",
      repoRoot: "/repo",
      sourceKind: "agent-replay",
      status: "stopped",
      steps: [makeStep({ id: "s0", index: 0 })],
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T00:00:00.000Z",
      updatedAt: "2026-12-06T00:00:00.000Z"
    };

    const init = reduceSessionEvent(
      { session: null },
      { type: "session.state", graph: null, session: baseSession, clients: { web: 1, vscode: 1 } }
    );
    expect(init.shouldRevealEditor).toBe(true);
    expect(init.state.session?.steps).toHaveLength(1);

    // steps.batch appends new steps & idempotently replaces matching IDs
    const batch = reduceSessionEvent(init.state, {
      type: "steps.batch",
      activeStepIndex: 1,
      steps: [
        makeStep({ id: "s0", index: 0, toolSummary: "updated summary" }),
        makeStep({ id: "s1", index: 1, toolSummary: "second step" })
      ]
    });
    expect(batch.shouldRevealEditor).toBe(true);
    expect(batch.state.session?.steps).toHaveLength(2);
    expect(batch.state.session?.steps[0].toolSummary).toBe("updated summary");
    expect(batch.state.session?.activeStepIndex).toBe(1);

    const narrated = reduceSessionEvent(batch.state, {
      type: "step.narrated",
      stepIndex: 1,
      narrator: { source: "llm", status: "ready", title: "精讲第二步", why: "原因", whatFound: "结论" }
    });
    expect(narrated.shouldRevealEditor).toBe(true);
    expect(narrated.state.session?.steps[1].narrator.source).toBe("llm");

    const focus = reduceSessionEvent(narrated.state, {
      type: "editor.focus",
      relPath: "src/index.ts",
      startLine: 10,
      endLine: 20
    });
    expect(focus.shouldRevealEditor).toBe(false);
    expect(focus.focusTarget).toEqual({ relPath: "src/index.ts", startLine: 10, endLine: 20 });

    const pending = reduceSessionEvent(focus.state, {
      type: "step.narration_status",
      stepIndex: 1,
      status: "pending"
    });
    expect(pending.shouldRevealEditor).toBe(false);
    expect(pending.state.session?.steps[1].narrator.status).toBe("pending");

    const notes = reduceSessionEvent(pending.state, {
      type: "step.notes",
      stepIndex: 0,
      pinnedNotes: [{ id: "n1", content: "Key insight", createdAt: "2026-12-08T00:00:00.000Z" }]
    });
    expect(notes.shouldRevealEditor).toBe(false);
    expect(notes.state.session?.steps[0].pinnedNotes).toHaveLength(1);

    const noise = reduceSessionEvent(notes.state, {
      type: "session.noise",
      filteredNoiseCount: 2,
      filteredNoiseBreakdown: { "loop-repeat": 2 },
      filteredNoiseSteps: []
    });
    expect(noise.shouldRevealEditor).toBe(false);
    expect(noise.state.session?.filteredNoiseCount).toBe(2);
    expect(noise.state.session?.filteredNoiseBreakdown).toEqual({ "loop-repeat": 2 });
  });

  it("blocks symlinks pointing to sensitive dotfiles and bounds large text file reads accurately", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "thought-tour-vscode-att-"));
    try {
      await writeFile(join(tempRoot, ".env"), "SECRET=123\n", "utf8");
      const createdSymlink = await tryFileSymlink(join(tempRoot, ".env"), join(tempRoot, "harmless-alias.txt"));
      const largeContent = "a".repeat(MAX_EXTENSION_TEXT_BYTES + 10_000);
      const largePath = join(tempRoot, "large.log");
      await writeFile(largePath, largeContent, "utf8");

      if (createdSymlink) {
        await expect(resolveSafeAttachmentPath(join(tempRoot, "harmless-alias.txt"))).rejects.toThrow("敏感文件");
      }

      const safeLarge = await resolveSafeAttachmentPath(largePath);
      const bounded = await readBoundedTextFile(safeLarge, "large.log");
      expect(bounded.truncated).toBe(true);
      expect(bounded.size).toBe(largeContent.length);
      expect(bounded.textContent.length).toBe(MAX_EXTENSION_TEXT_CHARS);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
