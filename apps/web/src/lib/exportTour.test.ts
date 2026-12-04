import { describe, expect, it } from "vitest";
import type { TourSession } from "@thought-tour/shared";
import { buildTourMarkdown, safeFilenameSlug } from "./exportTour.js";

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
        keyFiles: [{ file: "apps/server/src/server.ts", role: "HTTP 与 WS 服务入口" }]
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
    expect(md).toContain("- `apps/server/src/server.ts` — HTTP 与 WS 服务入口");
    expect(md).toContain("### 第 1 步：阅读 startServer 请求分发逻辑");
    expect(md).toContain("`apps/server/src/server.ts:189-220`（符号 `startServer`）");
    expect(md).toContain("原始思维链摘录");
  });
});
