import { describe, expect, it } from "vitest";
import {
  buildInteractiveTourHtml,
  parseInteractiveTourHtml,
  INTERACTIVE_HTML_VERSION
} from "./interactive-html.js";
import type { TourSession } from "./types.js";

function sampleSession(): TourSession {
  return {
    id: "sess-roundtrip-1",
    title: "认证中间件改造导览",
    task: "检查 auth 中间件改动与测试验证",
    sourceKind: "git-diff",
    repoRoot: "/workspace/demo-app",
    actorModel: "claude-sonnet",
    narratorModel: "gemini-pro",
    status: "completed",
    activeStepIndex: 0,
    liveFollow: false,
    createdAt: "2026-04-01T10:00:00Z",
    updatedAt: "2026-04-01T10:05:00Z",
    steps: [
      {
        id: "step-1",
        index: 0,
        timestamp: "2026-04-01T10:01:00Z",
        phase: "edit",
        actionKind: "edit",
        toolName: "edit_file",
        toolSummary: "修改 src/auth.ts (+2/-1)",
        rawReasoning: "",
        targetFiles: ["src/auth.ts", ".env"],
        primaryFile: "src/auth.ts",
        focusRange: { startLine: 10, endLine: 16, symbolName: "verifyToken" },
        transitionLabel: "核心实现 · 修改",
        blastRadiusFiles: ["src/server.ts", ".env"],
        turnIndex: 1,
        turnPrompt: "检查 auth 改动",
        editDiff: {
          totalAdditions: 2,
          totalDeletions: 1,
          files: [
            {
              filePath: "src/auth.ts",
              changeKind: "modify",
              additions: 2,
              deletions: 1,
              hunks: [
                {
                  oldStart: 10,
                  oldLines: 2,
                  newStart: 10,
                  newLines: 3,
                  header: "@@ -10,2 +10,3 @@ export function verifyToken",
                  lines: [
                    { kind: "context", oldLine: 10, newLine: 10, text: "export function verifyToken(t: string) {" },
                    { kind: "del", oldLine: 11, text: "  return Boolean(t);" },
                    { kind: "add", newLine: 11, text: "  if (!t.trim()) return false;" },
                    { kind: "add", newLine: 12, text: "  return t.length > 8;" }
                  ]
                }
              ]
            }
          ]
        },
        pinnedNotes: [
          {
            id: "note-1",
            question: "空字符串会怎么处理？",
            content: "通过 trim() 拒绝纯空白 token。",
            createdAt: "2026-04-01T10:02:00Z"
          }
        ],
        narrator: {
          source: "llm",
          status: "ready",
          title: "加强 verifyToken 空值校验",
          why: "修复空白 token 绕过校验的问题。",
          whatFound: "新增 trim 检查与最小长度判断。",
          codeExplanation: ["L11–L12：拦截空字符串与过短 token。"],
          nextStepUsage: "下一步运行单测验证边界条件。",
          pitfalls: ["注意测试已有短 token 用例是否需更新。"],
          architectureNote: "位于认证入口层。"
        }
      },
      {
        id: "step-2",
        index: 1,
        timestamp: "2026-04-01T10:03:00Z",
        phase: "command",
        actionKind: "bash",
        toolName: "run_command",
        toolSummary: "vitest run",
        rawReasoning: "",
        targetFiles: [],
        blastRadiusFiles: [],
        commandVerification: {
          command: "pnpm test",
          kind: "test",
          status: "passed",
          summary: "12 passed",
          exitCode: 0,
          passedCount: 12,
          failedCount: 0
        },
        narrator: {
          source: "heuristic",
          status: "ready",
          title: "运行单元测试验证通过",
          why: "确认改动未破坏现有认证逻辑。",
          whatFound: "12 个测试用例全部通过。",
          nextStepUsage: ""
        }
      }
    ],
    dossier: {
      source: "heuristic",
      status: "ready",
      skillId: "intent-dissector",
      generatedAt: "2026-04-01T10:05:00Z",
      stepCount: 2,
      goal: "检查 auth 中间件改动",
      summary: "修复了空白 token 校验并通过全部单元测试。",
      phases: [
        { title: "修改与验证", startStep: 0, endStep: 1, summary: "修改 auth.ts 并运行测试", stageKind: "implement" }
      ],
      pivots: ["放弃放宽长度阈值"],
      keyFiles: [{ file: "src/auth.ts", role: "Token 校验核心" }],
      subGoals: [
        {
          id: "sg-1",
          title: "校验空白 token",
          status: "verified",
          stepIndices: [0, 1],
          files: ["src/auth.ts"]
        }
      ]
    },
    reviewAnnotations: [
      {
        id: "rev-1",
        file: "src/auth.ts",
        startLine: 11,
        endLine: 12,
        kind: "suggestion",
        comment: "建议补充最大长度限制防止超长 header。",
        codeSnippet: "if (!t.trim()) return false;",
        author: "@alice",
        stepIndex: 0,
        createdAt: "2026-04-01T10:04:00Z"
      },
      {
        id: "rev-secret",
        file: ".env",
        startLine: 1,
        endLine: 1,
        kind: "risk",
        comment: "should be filtered out",
        createdAt: "2026-04-01T10:04:00Z"
      }
    ]
  };
}

describe("interactive-html export and dynamic round-trip parse", () => {
  it("exports lossless HTML and parses it back into structured TourSteps, dossier, diffs, and reviews", () => {
    const session = sampleSession();
    const snippets = new Map<string, string>([
      [
        "src/auth.ts",
        Array.from({ length: 16 }, (_, i) => `// line ${i + 1}`).join("\n")
      ]
    ]);

    const html = buildInteractiveTourHtml(session, { fileSnippets: snippets, theme: "light" });
    expect(html).toContain('id="tt-data"');
    expect(html).toContain('data-theme="light"');
    expect(html).toContain("回导动态版");
    expect(html).toContain("保存带批注 HTML");
    expect(html).toContain("tt-rev-modal");
    expect(html).toContain("tt-qk-modal");
    expect(html).toContain("tt-qk-btn");
    expect(html).toContain("openQuickJump");
    expect(html).toContain("tt-view-tabs");
    expect(html).toContain("highlightLine");
    expect(html).toContain("buildOfflinePrMarkdown");
    expect(html).not.toContain('".env"');

    // Ensure the embedded client script is syntactically valid JavaScript and safely escapes closing tags on save
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scriptMatches).toHaveLength(1);
    expect(() => new Function(scriptMatches[0][1])).not.toThrow();
    expect(scriptMatches[0][1]).toContain('\\\\u003c');

    const parsed = parseInteractiveTourHtml(html);
    expect(parsed.version).toBe(INTERACTIVE_HTML_VERSION);
    expect(parsed.sourceSessionId).toBe("sess-roundtrip-1");
    expect(parsed.title).toBe("认证中间件改造导览");
    expect(parsed.repoName).toBe("demo-app");
    expect(parsed.originalSourceKind).toBe("git-diff");
    expect(parsed.steps).toHaveLength(2);

    const step0 = parsed.steps[0];
    expect(step0.primaryFile).toBe("src/auth.ts");
    expect(step0.targetFiles).toEqual(["src/auth.ts"]);
    expect(step0.blastRadiusFiles).toEqual(["src/server.ts"]);
    expect(step0.focusRange).toEqual({ startLine: 10, endLine: 16, symbolName: "verifyToken" });
    expect(step0.narrator.source).toBe("llm");
    expect(step0.narrator.title).toBe("加强 verifyToken 空值校验");
    expect(step0.narrator.codeExplanation).toEqual(["L11–L12：拦截空字符串与过短 token。"]);
    expect(step0.editDiff?.totalAdditions).toBe(2);
    expect(step0.editDiff?.totalDeletions).toBe(1);
    expect(step0.editDiff?.unifiedDiff).toContain("+  if (!t.trim()) return false;");
    expect(step0.pinnedNotes).toHaveLength(1);
    expect(step0.pinnedNotes?.[0].content).toContain("trim()");
    expect(step0.toolOutputPreview).toContain("10| // line 10");

    const step1 = parsed.steps[1];
    expect(step1.commandVerification?.status).toBe("passed");
    expect(step1.commandVerification?.passedCount).toBe(12);
    expect(step1.commandVerification?.exitCode).toBe(0);

    expect(parsed.dossier?.summary).toBe("修复了空白 token 校验并通过全部单元测试。");
    expect(parsed.dossier?.phases).toHaveLength(1);
    expect(parsed.dossier?.subGoals?.[0]?.title).toBe("校验空白 token");
    expect(parsed.reviewAnnotations).toHaveLength(1);
    expect(parsed.reviewAnnotations[0]).toMatchObject({
      file: "src/auth.ts",
      startLine: 11,
      endLine: 12,
      kind: "suggestion",
      author: "@alice"
    });
  });

  it("stays backward-compatible with v0.1.0 HTML exports and filters traversal/secret paths", () => {
    const legacyPayload = {
      version: "0.1.0",
      exportedAt: "2026-03-01T00:00:00Z",
      defaultTheme: "dark",
      title: "旧版导览",
      task: "检查入口",
      repoName: "legacy-repo",
      steps: [
        {
          index: 0,
          title: "读取入口与敏感文件",
          phase: "explore",
          actionKind: "read",
          toolSummary: "read src/index.ts",
          primaryFile: "src/index.ts",
          why: "了解入口启动顺序",
          whatFound: "调用 startServer()",
          codeWindow: { startLine: 5, focusStart: 6, focusEnd: 7, lines: ["const a = 1;", "startServer();"] }
        },
        {
          index: 1,
          title: "路径穿越与密钥测试",
          phase: "explore",
          actionKind: "read",
          toolSummary: "read .env",
          primaryFile: ".env",
          targetFiles: ["../outside.ts", "/etc/passwd", "src/ok.ts"]
        }
      ],
      reviewAnnotations: [
        { file: "../evil.ts", startLine: 1, endLine: 1, kind: "bug", comment: "bad path" },
        { file: ".ssh/id_rsa", startLine: 1, endLine: 1, kind: "bug", comment: "secret path" },
        { file: "src/index.ts", startLine: 6, endLine: 6, kind: "question", comment: "需要超时配置吗？" }
      ]
    };

    const html = `<!DOCTYPE html><html><body><script id="tt-data" type="application/json">${JSON.stringify(legacyPayload)}</script></body></html>`;
    const parsed = parseInteractiveTourHtml(html);

    expect(parsed.version).toBe("0.1.0");
    expect(parsed.steps[0].primaryFile).toBe("src/index.ts");
    expect(parsed.steps[0].focusRange).toEqual({ startLine: 6, endLine: 7 });
    expect(parsed.steps[1].primaryFile).toBeUndefined();
    expect(parsed.steps[1].targetFiles).toEqual(["src/ok.ts"]);
    expect(parsed.skippedSecretFiles).toContain(".env");
    expect(parsed.skippedSecretFiles).toContain(".ssh/id_rsa");
    expect(parsed.reviewAnnotations).toHaveLength(1);
    expect(parsed.reviewAnnotations[0].file).toBe("src/index.ts");
  });

  it("rejects non-ThoughtTour HTML documents", () => {
    expect(() => parseInteractiveTourHtml("<html><body>Hello</body></html>")).toThrow(/tt-data/);
    expect(() => parseInteractiveTourHtml("")).toThrow();
  });
});
