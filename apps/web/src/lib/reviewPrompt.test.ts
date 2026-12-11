import { describe, expect, it } from "vitest";
import type { ReviewAnnotation } from "@thought-tour/shared";
import { buildReviewFixPrompt } from "./reviewPrompt.js";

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
});
