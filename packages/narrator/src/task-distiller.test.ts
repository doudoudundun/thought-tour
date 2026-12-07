import { describe, expect, it } from "vitest";
import { distillConversationTasks, distillConversationTasksHeuristic } from "./task-distiller.js";

describe("Conversation task distiller", () => {
  it("extracts completed items, pending tasks, constraints, and builds handoff prompt heuristically", () => {
    const plan = distillConversationTasksHeuristic({
      parsed: {
        fileName: "feature.md",
        format: "markdown",
        title: "重构登录认证流程",
        referencedFiles: ["src/auth/login.ts", "apps/server/src/server.ts"],
        compactTranscript: "...",
        messages: [
          {
            role: "user",
            content: "请帮我检查 src/auth/login.ts 的过期逻辑，并计划下一步改动。"
          },
          {
            role: "assistant",
            content: [
              "- [x] 已梳理 src/auth/login.ts 签发逻辑",
              "### 待办清单",
              "- [ ] 在 apps/server/src/server.ts 增加限流保护",
              "### 注意事项",
              "- 不要破坏已有 cookie 字段结构"
            ].join("\n")
          }
        ]
      },
      extraInstruction: "优先交给 Kimi 落地"
    });

    expect(plan.source).toBe("heuristic");
    expect(plan.completedItems).toContain("已梳理 src/auth/login.ts 签发逻辑");
    expect(plan.constraints.some((c) => c.includes("不要破坏已有 cookie"))).toBe(true);
    expect(plan.tasks.some((t) => t.title.includes("限流保护"))).toBe(true);
    expect(plan.handoffPrompt).toContain("优先交给 Kimi 落地");
    expect(plan.handoffPrompt).toContain("apps/server/src/server.ts");
  });

  it("uses LLM transport when enabled and falls back cleanly on failure", async () => {
    const llmPlan = await distillConversationTasks(
      {
        parsed: {
          fileName: "chat.json",
          format: "json-chat",
          title: "Fallback title",
          referencedFiles: ["src/index.ts"],
          compactTranscript: "[#1 USER]\n请把 src/index.ts 的错误码统一成枚举",
          messages: [{ role: "user", content: "请把 src/index.ts 的错误码统一成枚举" }]
        }
      },
      {
        enabled: true,
        language: "zh",
        source: "acp",
        baseUrl: "",
        apiKey: "",
        model: "mock",
        customTransport: async () => ({
          text: JSON.stringify({
            title: "统一错误码枚举",
            summary: "需要将零散字符串错误码提取为枚举。",
            completedItems: ["已完成历史报错统计"],
            constraints: ["保持对外 HTTP 状态码不变"],
            tasks: [
              {
                title: "抽取 ErrorCode 枚举",
                description: "在 src/index.ts 定义 ErrorCode 并替换硬编码。",
                priority: "high",
                targetFiles: ["src/index.ts"],
                acceptanceCriteria: "typecheck 与单测通过"
              }
            ]
          }),
          usage: { promptTokens: 20, cachedTokens: 0, completionTokens: 30, reasoningTokens: 0 },
          latencyMs: 12
        })
      }
    );

    expect(llmPlan.source).toBe("llm");
    expect(llmPlan.title).toBe("统一错误码枚举");
    expect(llmPlan.tasks).toHaveLength(1);
    expect(llmPlan.tasks[0]?.acceptanceCriteria).toBe("typecheck 与单测通过");
    expect(llmPlan.handoffPrompt).toContain("抽取 ErrorCode 枚举");

    const fallbackPlan = await distillConversationTasks(
      {
        parsed: {
          fileName: "chat.txt",
          format: "plain-text",
          title: "Fallback ask",
          referencedFiles: [],
          compactTranscript: "Fix bugs",
          messages: [{ role: "user", content: "Fix bugs" }]
        }
      },
      {
        enabled: true,
        language: "zh",
        source: "acp",
        baseUrl: "",
        apiKey: "",
        model: "mock",
        customTransport: async () => {
          throw new Error("boom");
        }
      }
    );

    expect(fallbackPlan.source).toBe("heuristic");
    expect(fallbackPlan.tasks.length).toBeGreaterThanOrEqual(1);
  });
});
