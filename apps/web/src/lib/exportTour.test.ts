import { describe, expect, it } from "vitest";
import { validateOtelTracePayload, type TourSession } from "@thought-tour/shared";
import { buildSessionOtelJson, buildStageMarkdown, buildTourMarkdown, safeFilenameSlug } from "./exportTour.js";

describe("exportTour", () => {
  it("sanitizes filenames safely", () => {
    expect(safeFilenameSlug("API Router & State Flow!")).toBe("api-router-state-flow");
    expect(safeFilenameSlug("   ")).toBe("thought-tour");
  });

  it("formats session dossier and steps into structured Markdown", () => {
    const session: TourSession = {
      id: "sess-1",
      title: "梳理入口路由",
      task: "分析 HTTP 请求进入服务端的流程",
      sourceKind: "open-cot-api",
      repoRoot: "/repo/demo",
      actorModel: "deepseek-v4.1-flash",
      narratorModel: "deepseek-v4.1-flash",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-04T10:00:00.000Z",
      updatedAt: "2026-12-04T10:01:00.000Z",
      dossier: {
        source: "llm",
        status: "ready",
        skillId: "intent-dissector",
        generatedAt: "2026-12-04T10:01:00.000Z",
        stepCount: 1,
        goal: "追踪请求路由入口与状态流转",
        summary: "模型先读取 server.ts 再检查 state.ts。",
        phases: [{ title: "定位入口", startStep: 0, endStep: 0, summary: "阅读路由分发" }],
        pivots: ["放弃静态搜索，直接读 server.ts"],
        keyFiles: [{ file: "apps/server/src/server.ts", role: "HTTP 与 WS 服务入口" }],
        subGoals: [{ id: "g1", title: "拆解 apps/server", status: "verified", summary: "阅读路由", stepIndices: [0], files: ["apps/server/src/server.ts"] }],
        hypotheses: [{ id: "h1", claim: "通过 handle 统一匹配路径", status: "confirmed", evidenceSteps: [0] }],
        coverageGaps: [{ area: "apps/web", reason: "尚未追踪前端消费端", suggestedFiles: ["apps/web/src/App.tsx"] }]
      },
      steps: [
        {
          id: "step:0",
          index: 0,
          timestamp: "2026-12-04T10:00:10.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_file",
          toolSummary: "Read server.ts",
          rawReasoning: "Let's read server.ts lines 180-220",
          targetFiles: ["apps/server/src/server.ts"],
          primaryFile: "apps/server/src/server.ts",
          focusRange: { startLine: 189, endLine: 220, symbolName: "startServer" },
          transitionLabel: "精读入口",
          blastRadiusFiles: ["apps/server/src/cli.ts"],
          narrator: {
            source: "llm",
            status: "ready",
            title: "阅读 startServer 请求分发逻辑",
            why: "需要确认请求如何路由到 state。",
            whatFound: "startServer 在 handle 内统一匹配方法与路径。",
            nextStepUsage: "下一步直接消费 ThoughtTourServer 与 startServer 定义。",
            pitfalls: [
              "requestAllowed 仅放行本机回环 Host，远程代理访问会被拒。",
              "修改端口绑定异常分支需同步核对 CLI 错误文案。"
            ],
            focusHint: "注意 197 行开始的 handle 函数。",
            socraticQuestion: "为什么先检查 requestAllowed？",
            socraticHint: "限制只接受本机回环请求。"
          }
        }
      ]
    };

    const md = buildTourMarkdown(session);
    expect(md).toContain("# 梳理入口路由");
    expect(md).toContain("分析 HTTP 请求进入服务端的流程");
    expect(md).toContain("## 会话意图总览（Skill 深度复盘）");
    expect(md).toContain("### 子目标进度");
    expect(md).toContain("[已证实] **拆解 apps/server**");
    expect(md).toContain("### 假设账本");
    expect(md).toContain("[已证实] 通过 handle 统一匹配路径");
    expect(md).toContain("### 覆盖缺口");
    expect(md).toContain("**apps/web**");
    expect(md).toContain("- `apps/server/src/server.ts` — HTTP 与 WS 服务入口");
    expect(md).toContain("### 第 1 步：阅读 startServer 请求分发逻辑");
    expect(md).toContain("`apps/server/src/server.ts:189-220`（符号 `startServer`）");
    expect(md).toContain("- **下一步实际用到**: 下一步直接消费 ThoughtTourServer 与 startServer 定义。");
    expect(md).toContain("- **易踩坑 / 注意点**:");
    expect(md).toContain("  - requestAllowed 仅放行本机回环 Host，远程代理访问会被拒。");
    expect(md).toContain("原始思维链摘录");
  });

  it("includes stage metadata, changed file summary, and builds focused single-stage Markdown reports", () => {
    const session: TourSession = {
      id: "sess-stage",
      title: "修复状态缓存",
      task: "定位并修复状态缓存缺陷",
      sourceKind: "agent-replay",
      repoRoot: "/repo/demo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-06T10:00:00.000Z",
      updatedAt: "2026-12-06T10:05:00.000Z",
      dossier: {
        source: "heuristic",
        status: "ready",
        skillId: "intent-dissector",
        generatedAt: "2026-12-06T10:05:00.000Z",
        stepCount: 2,
        goal: "修复缓存逻辑",
        summary: "先定位问题再改代码。",
        phases: [
          {
            title: "定位缺陷",
            startStep: 0,
            endStep: 0,
            summary: "读取 state.ts",
            stageKind: "discover",
            dominantModule: "apps/server",
            keyFiles: ["apps/server/src/state.ts"]
          },
          {
            title: "实施修复",
            startStep: 1,
            endStep: 1,
            summary: "改写缓存失效判断",
            stageKind: "implement",
            dominantModule: "apps/server",
            editCount: 1,
            keyFiles: ["apps/server/src/session-history.ts"]
          }
        ],
        pivots: [],
        keyFiles: []
      },
      steps: [
        {
          id: "s0",
          index: 0,
          timestamp: "2026-12-06T10:00:10.000Z",
          phase: "read",
          actionKind: "read",
          toolName: "read_file",
          toolSummary: "Read state.ts",
          rawReasoning: "",
          targetFiles: ["apps/server/src/state.ts"],
          primaryFile: "apps/server/src/state.ts",
          transitionLabel: "精读",
          blastRadiusFiles: [],
          pinnedNotes: [{
            id: "note-1",
            question: "为什么要比较 inode？",
            content: "**结论**\n\n- 用 `ino` 识别替换后的文件。",
            createdAt: "2026-12-06T10:00:20.000Z"
          }],
          narrator: { source: "heuristic", status: "ready", title: "精读 state.ts", why: "确认状态管理", whatFound: "在 sessionHistory 中" }
        },
        {
          id: "s1",
          index: 1,
          timestamp: "2026-12-06T10:01:10.000Z",
          phase: "edit",
          actionKind: "edit",
          toolName: "edit_file",
          toolSummary: "Edit session-history.ts",
          toolOutputPreview: "@@ -1 +1,2 @@\n-return cached;\n+if (cached.ino !== ino) return null;\n+return cached;",
          rawReasoning: "",
          targetFiles: ["apps/server/src/session-history.ts"],
          primaryFile: "apps/server/src/session-history.ts",
          transitionLabel: "改动",
          blastRadiusFiles: [],
          narrator: {
            source: "heuristic", status: "ready", title: "更新缓存判断", why: "避免脏读", whatFound: "加入 ino 校验",
            codeExplanation: ["文件标识变化时清空缓存。"]
          }
        }
      ]
    };

    const checks = (["failed", "passed"] as const).map((status, index) => ({
      ...session.steps[0],
      id: `check-${status}`,
      index: index + 2,
      actionKind: "bash" as const,
      pinnedNotes: undefined,
      commandVerification: {
        status,
        kind: "test" as const,
        command: "pnpm test",
        summary: status === "failed" ? "缓存用例失败" : "缓存用例通过",
        failureLocations: status === "failed" ? [{ file: "src/cache.test.ts", line: 28, message: "断言失败" }] : []
      }
    }));
    const fullMd = buildTourMarkdown({ ...session, steps: [...session.steps, ...checks] });
    expect(fullMd).toContain("类型：实现 · 主模块：`apps/server` · 改动 1 次 · 关键文件：`apps/server/src/session-history.ts`");
    expect(fullMd).toContain("## 改动总览");
    expect(fullMd).toContain("| 文件 | 变更类型 | 增删行数 | 涉及步骤 |");
    expect(fullMd).toContain("| `apps/server/src/session-history.ts` | 修改 | +2 / -1 | #2 |");
    expect(fullMd.indexOf("## 改动总览")).toBeGreaterThan(fullMd.indexOf("## 会话意图总览"));
    expect(fullMd.indexOf("## 改动总览")).toBeLessThan(fullMd.indexOf("## 逐步导览详情"));
    expect(fullMd).toContain("**改动释义**\n  - 文件标识变化时清空缓存。");
    expect(fullMd).toContain("<summary>代码差异 (+2 / -1)</summary>\n\n```diff\n");
    expect(fullMd).toContain("\n-return cached;\n+if (cached.ino !== ino) return null;\n");
    expect(fullMd).toContain("**验证结果** ✕ 失败 · 缓存用例失败\n  - `src/cache.test.ts:28` · 断言失败");
    expect(fullMd).toContain("**验证结果** ✓ 通过 · 缓存用例通过");
    expect(fullMd).toContain("#### 钉选笔记\n\n**问题** 为什么要比较 inode？\n\n**结论**\n\n- 用 `ino` 识别替换后的文件。");

    const stageMd = buildStageMarkdown(session, 1);
    expect(stageMd).toContain("# 修复状态缓存：阶段 2（实施修复）");
    expect(stageMd).toContain("## 本阶段变更文件");
    expect(stageMd).toContain("### 第 2 步：更新缓存判断");
    expect(stageMd).toContain("```diff");
    expect(stageMd).not.toContain("### 第 1 步");

    const otelJson = JSON.parse(buildSessionOtelJson(session));
    expect(validateOtelTracePayload(otelJson)).toMatchObject({ valid: true, spanCount: 3 });
  });
});
