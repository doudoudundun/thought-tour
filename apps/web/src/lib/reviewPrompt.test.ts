import { describe, expect, it } from "vitest";
import type { ReviewAnnotation } from "@thought-tour/shared";
import { buildReviewFixPrompt, buildReviewPrMarkdown } from "./reviewPrompt.js";

describe("buildReviewFixPrompt", () => {
  it("groups unresolved annotations by file with exact line ranges and skips resolved ones", () => {
    const annotations: ReviewAnnotation[] = [
      {
        id: "r1",
        file: "apps/server/src/state.ts",
        startLine: 120,
        endLine: 125,
        kind: "bug",
        comment: "未校验空数组边界",
        codeSnippet: "const first = items[0].id;",
        stepIndex: 3,
        resolved: false,
        createdAt: "2026-12-11T00:00:00Z"
      },
      {
        id: "r2",
        file: "apps/server/src/state.ts",
        startLine: 40,
        endLine: 40,
        kind: "risk",
        comment: "并发写可能丢状态",
        resolved: false,
        createdAt: "2026-12-11T00:01:00Z"
      },
      {
        id: "r3",
        file: "apps/web/src/App.tsx",
        startLine: 10,
        endLine: 12,
        kind: "suggestion",
        comment: "已处理",
        resolved: true,
        createdAt: "2026-12-11T00:02:00Z"
      }
    ];

    const prompt = buildReviewFixPrompt(annotations, { sessionTitle: "Auth Audit" });
    expect(prompt).toContain("2 条代码审查批注");
    expect(prompt).toContain("Auth Audit");
    expect(prompt).toContain("`apps/server/src/state.ts:L40`");
    expect(prompt).toContain("`apps/server/src/state.ts:L120-125`");
    expect(prompt).toContain("步骤 #4");
    expect(prompt).toContain("未校验空数组边界");
    expect(prompt).not.toContain("已处理");
    // L40 sorted before L120
    expect(prompt.indexOf("L40")).toBeLessThan(prompt.indexOf("L120-125"));
  });

  it("formats GitHub PR review markdown grouped by severity with @author attribution", () => {
    const annotations: ReviewAnnotation[] = [
      {
        id: "r-sug",
        file: "src/b.ts",
        startLine: 12,
        endLine: 12,
        kind: "suggestion",
        comment: "可以抽成一个辅助函数",
        author: "alice",
        resolved: false,
        createdAt: "2026-12-11T00:00:00Z"
      },
      {
        id: "r-bug",
        file: "src/a.ts",
        startLine: 3,
        endLine: 5,
        kind: "bug",
        comment: "空输入会抛出 TypeError",
        codeSnippet: "return input.trim();",
        author: "@bob",
        resolved: false,
        createdAt: "2026-12-11T00:01:00Z"
      },
      {
        id: "r-done",
        file: "src/c.ts",
        startLine: 1,
        endLine: 1,
        kind: "risk",
        comment: "已解决",
        resolved: true,
        createdAt: "2026-12-11T00:02:00Z"
      }
    ];

    const md = buildReviewPrMarkdown(annotations, { sessionTitle: "PR #42" });
    expect(md).toContain("## ThoughtTour Code Review 摘要 · PR #42");
    expect(md).toContain("共汇总 **2** 条待处理审查意见");
    expect(md).toContain("### 🔴 阻塞缺陷 (Bug) (1)");
    expect(md).toContain("### 💡 改进建议 (Suggestion) (1)");
    expect(md).toContain("**`src/a.ts:L3-L5`** · _@bob_: 空输入会抛出 TypeError");
    expect(md).toContain("**`src/b.ts:L12`** · _@alice_: 可以抽成一个辅助函数");
    expect(md).not.toContain("已解决");
    expect(md.indexOf("阻塞缺陷")).toBeLessThan(md.indexOf("改进建议"));
  });
});
