import { describe, expect, it } from "vitest";
import type { TourSession } from "@thought-tour/shared";
import { buildInteractiveTourHtml } from "./exportInteractiveHtml.js";

describe("exportInteractiveHtml", () => {
  it("produces a self-contained XSS-safe interactive HTML tour with code, diff, graph, and review annotations", () => {
    const session: TourSession = {
      id: "sess-html-1",
      title: "Fix </script><img onerror=alert(1)> Auth",
      task: "Audit login token handling",
      sourceKind: "git-diff",
      repoRoot: "/repo/demo",
      status: "completed",
      activeStepIndex: 0,
      liveFollow: false,
      createdAt: "2026-12-11T00:00:00Z",
      updatedAt: "2026-12-11T00:05:00Z",
      steps: [
        {
          id: "s1",
          index: 0,
          timestamp: "2026-12-11T00:01:00Z",
          phase: "edit",
          actionKind: "edit",
          toolName: "edit_file",
          toolSummary: "Tighten origin check",
          rawReasoning: "",
          targetFiles: ["src/auth.ts"],
          primaryFile: "src/auth.ts",
          focusRange: { startLine: 2, endLine: 4, symbolName: "verifyOrigin" },
          blastRadiusFiles: ["src/server.ts"],
          narrator: {
            source: "heuristic",
            status: "ready",
            title: "收紧 Origin 校验",
            why: "避免回环跨端口绕过",
            whatFound: "要求精确匹配端口",
            codeExplanation: ["L2-L4: 校验 origin 端口"],
            pitfalls: ["确保开发代理端口在白名单中"]
          },
          editDiff: {
            totalAdditions: 1,
            totalDeletions: 1,
            files: [
              {
                filePath: "src/auth.ts",
                changeKind: "modify",
                additions: 1,
                deletions: 1,
                hunks: [
                  {
                    oldStart: 1,
                    oldLines: 2,
                    newStart: 1,
                    newLines: 2,
                    lines: [
                      { kind: "del", oldLine: 1, text: "return true;" },
                      { kind: "add", newLine: 1, text: "return port === expected;" }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ],
      reviewAnnotations: [
        {
          id: "rev-1",
          file: "src/auth.ts",
          startLine: 2,
          endLine: 4,
          kind: "risk",
          comment: "需要补充 IPv6 回环测试",
          createdAt: "2026-12-11T00:04:00Z"
        }
      ]
    };

    const html = buildInteractiveTourHtml(session, {
      fileSnippets: new Map([["src/auth.ts", "export function verifyOrigin() {\n  return port === expected;\n}\n"]])
    });

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain('<script type="application/json" id="tt-data">');
    // Verify script breakout payload is escaped
    expect(html).not.toContain("</script><img onerror=alert(1)>");
    expect(html).toContain("\\u003c/script\\u003e");
    // Verify embedded step, diff, and review annotation
    expect(html).toContain("收紧 Origin 校验");
    expect(html).toContain("return port === expected;");
    expect(html).toContain("需要补充 IPv6 回环测试");
    expect(html).toContain("Built with");
  });
});
