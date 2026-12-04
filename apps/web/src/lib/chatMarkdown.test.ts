import { describe, expect, it } from "vitest";
import { parseChatInlines, parseChatMarkdown } from "./chatMarkdown.js";

describe("chatMarkdown", () => {
  const ctx = {
    knownFiles: new Set([
      "apps/server/src/state.ts",
      "apps/web/src/App.tsx",
      "package.json"
    ]),
    stepCount: 5
  };

  it("parses closed and unclosed streaming fenced code blocks with mapped language", () => {
    const md = [
      "### 核心逻辑",
      "```ts",
      "export function add(a: number) { return a + 1; }",
      "```",
      "还在输出中：",
      "```python",
      "def streaming():"
    ].join("\n");

    const blocks = parseChatMarkdown(md, ctx);
    expect(blocks[0]?.type).toBe("heading");
    expect(blocks[1]).toEqual({
      type: "code",
      language: "typescript",
      rawLang: "ts",
      code: "export function add(a: number) { return a + 1; }",
      closed: true
    });
    expect(blocks[3]).toEqual({
      type: "code",
      language: "python",
      rawLang: "python",
      code: "def streaming():",
      closed: false
    });
  });

  it("converts known file paths with line ranges and valid step numbers into clickable refs", () => {
    const inlines = parseChatInlines(
      "在 `apps/server/src/state.ts:522-536` 的第 2 步可以看到，#5 补充了 apps/web/src/App.tsx#L140，而 unknown/foo.ts:10 与 #99 和 #34d399 不应误触发。",
      ctx
    );

    const fileRefs = inlines.filter((i) => i.type === "fileRef");
    expect(fileRefs).toEqual([
      {
        type: "fileRef",
        relPath: "apps/server/src/state.ts",
        line: 522,
        endLine: 536,
        label: "apps/server/src/state.ts:522-536",
        inCode: true
      },
      {
        type: "fileRef",
        relPath: "apps/web/src/App.tsx",
        line: 140,
        endLine: undefined,
        label: "apps/web/src/App.tsx#L140"
      }
    ]);

    const stepRefs = inlines.filter((i) => i.type === "stepRef");
    expect(stepRefs).toEqual([
      { type: "stepRef", stepIndex: 1, label: "第 2 步" },
      { type: "stepRef", stepIndex: 4, label: "#5" }
    ]);
  });
});
