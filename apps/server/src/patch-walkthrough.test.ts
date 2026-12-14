import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildExternalPatchWalkthrough,
  buildSyntheticPatchGraph,
  parseExternalPatchDiff
} from "./patch-walkthrough.js";
import { startServer } from "./server.js";

const SAMPLE_PATCH = [
  "diff --git a/src/service/auth.ts b/src/service/auth.ts",
  "--- a/src/service/auth.ts",
  "+++ b/src/service/auth.ts",
  "@@ -10,4 +10,7 @@ export function verifyToken(token: string) {",
  "   if (!token) return false;",
  "-  return token.length > 8;",
  "+  if (token.startsWith('expired:')) {",
  "+    return false;",
  "+  }",
  "+  return token.trim().length > 8;",
  " }",
  "diff --git a/.env b/.env",
  "--- a/.env",
  "+++ b/.env",
  "@@ -1 +1 @@",
  "-API_KEY=old",
  "+API_KEY=sk-secret-value-123456789"
].join("\n");

describe("patch-walkthrough", () => {
  it("strips secret paths, builds synthetic graph without local clone, and injects sanitized context", () => {
    const diffResp = parseExternalPatchDiff(SAMPLE_PATCH, (t) => t.replace(/sk-[a-z0-9-]+/gi, "[REDACTED]"), {
      branch: "release/17.0",
      refLabel: "PS3"
    });
    expect(diffResp.available).toBe(true);
    expect(diffResp.diff?.files.map((f) => f.filePath)).toEqual(["src/service/auth.ts"]);

    const graph = buildSyntheticPatchGraph(diffResp.diff!.files, { repoName: "platform/auth" });
    expect(graph.repoName).toBe("platform/auth");
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0].language).toBe("typescript");

    const plan = buildExternalPatchWalkthrough(
      graph,
      diffResp,
      {
        title: "修复过期令牌校验",
        context: "需求单号: DEMO-42\n背景说明：拒绝 expired: 前缀的令牌"
      },
      (t) => t
    );
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].primaryFile).toBe("src/service/auth.ts");
    expect(plan.task).toContain("DEMO-42");
  });

  it("exposes POST /api/tour/patch for both synthetic patches and local repositories with annotations", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "thought-tour-patch-home-"));
    const tempRepo = await mkdtemp(join(tmpdir(), "thought-tour-patch-repo-"));
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      await writeFile(join(tempRepo, "index.ts"), "export function hello() { return 'ok'; }\n");
      server = await startServer({
        port: 0,
        configPath: join(tempHome, "config.json"),
        sessionsDir: join(tempHome, "sessions"),
        dshHome: join(tempHome, "dsh")
      });

      // 1. Patch without local checkout (synthetic graph + external annotations + secret filtering)
      const res1 = await fetch(`${server.url}/api/tour/patch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "外部 Patch 导览测试",
          repoName: "demo/service",
          branch: "main",
          refLabel: "PS2",
          context: "提交说明：补强空值与过期令牌检查",
          unifiedDiff: SAMPLE_PATCH,
          annotations: [
            {
              file: "src/service/auth.ts",
              startLine: 12,
              endLine: 14,
              kind: "risk",
              comment: "这里需要确认大小写敏感问题",
              author: "alice"
            },
            {
              file: ".env",
              startLine: 1,
              endLine: 1,
              kind: "bug",
              comment: "should be ignored"
            }
          ]
        })
      });
      expect(res1.status).toBe(200);
      const data1 = (await res1.json()) as {
        usedLocalRepo: boolean;
        importedAnnotationCount: number;
        session: { steps: Array<{ primaryFile?: string }>; reviewAnnotations?: Array<{ file: string; comment: string }> };
      };
      expect(data1.usedLocalRepo).toBe(false);
      expect(data1.session.steps).toHaveLength(1);
      expect(data1.session.steps[0].primaryFile).toBe("src/service/auth.ts");
      expect(data1.importedAnnotationCount).toBe(1);
      expect(data1.session.reviewAnnotations?.[0]).toMatchObject({
        file: "src/service/auth.ts",
        comment: "这里需要确认大小写敏感问题"
      });

      // 2. Patch pointing at an existing local repository scans real workspace graph
      const res2 = await fetch(`${server.url}/api/tour/patch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "本地仓库 Patch 导览",
          repoRoot: tempRepo,
          unifiedDiff: [
            "diff --git a/index.ts b/index.ts",
            "--- a/index.ts",
            "+++ b/index.ts",
            "@@ -1 +1,2 @@",
            "-export function hello() { return 'ok'; }",
            "+export function hello(name = 'world') {",
            "+  return `ok:${name}`;",
            "+}"
          ].join("\n")
        })
      });
      expect(res2.status).toBe(200);
      const data2 = (await res2.json()) as { usedLocalRepo: boolean; repoRoot: string };
      expect(data2.usedLocalRepo).toBe(true);
      expect(data2.repoRoot).toBe(tempRepo);

      // 3. Fast graph resolution races slow scans against the UI budget, returns a
      // provisional graph immediately, and caches the hydrated full graph for instant reuse.
      const slowRepo = await mkdtemp(join(tmpdir(), "thought-tour-slow-repo-"));
      try {
        let scanCalls = 0;
        let finishSlowScan!: (g: ReturnType<typeof buildSyntheticPatchGraph>) => void;
        const slowScanner = () => {
          scanCalls += 1;
          return new Promise<ReturnType<typeof buildSyntheticPatchGraph>>((resolveScan) => {
            finishSlowScan = resolveScan;
          });
        };

        const t0 = Date.now();
        const first = await server.state.resolveGraphFast(slowRepo, {
          scanner: slowScanner,
          fallbackGraph: () => buildSyntheticPatchGraph([], { repoRoot: slowRepo, repoName: "slow-provisional" }),
          budgetMs: 40
        });
        expect(Date.now() - t0).toBeLessThan(250);
        expect(first.provisional).toBe(true);
        expect(first.graph?.repoName).toBe("slow-provisional");
        expect(scanCalls).toBe(1);

        // Complete the background scan and verify subsequent calls hit the process cache instantly.
        finishSlowScan(buildSyntheticPatchGraph([], { repoRoot: slowRepo, repoName: "slow-full" }));
        await new Promise((r) => setTimeout(r, 20));

        const second = await server.state.resolveGraphFast(slowRepo, {
          scanner: slowScanner,
          budgetMs: 40
        });
        expect(second.provisional).toBe(false);
        expect(second.graph?.repoName).toBe("slow-full");
        expect(scanCalls).toBe(1);
      } finally {
        await rm(slowRepo, { recursive: true, force: true });
      }
    } finally {
      await server?.close();
      await rm(tempHome, { recursive: true, force: true });
      await rm(tempRepo, { recursive: true, force: true });
    }
  });
});
