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

  it("parses h4-h6 headings, file:/// links without leaking brackets/URLs, tables, quotes, and lists", () => {
    const md = [
      "#### 3. 图上的个性化 PageRank（PPR）排序",
      "> 关键引用：[**核心入口** `traceperf/perfetto.py:231`](file:///D:/projects/traceperf/traceperf/perfetto.py#L231) 与 [capture_entry.py:17](file:///D:/projects/traceperf/runs/x6878-foot-window-warmup-20261126/capture_entry.py#L17)",
      "",
      "| 指标 | 值 | 说明 |",
      "| :--- | ---: | :---: |",
      "| `ppr_score` | **0.8002** | [官网](https://example.com/docs) |",
      "",
      "- [x] 已验证 *斜体强调* 与 ~~删除线~~",
      "  - 子项保持 `snake_case_name` 不被拆碎"
    ].join("\n");

    const blocks = parseChatMarkdown(md, {
      repoRoot: "D:\\projects\\traceperf",
      knownFiles: new Set(["traceperf/perfetto.py"])
    });

    expect(blocks[0]).toMatchObject({ type: "heading", level: 4 });
    expect(blocks[1]?.type).toBe("blockquote");
    if (blocks[1]?.type === "blockquote") {
      const p = blocks[1].blocks[0];
      expect(p?.type).toBe("paragraph");
      if (p?.type === "paragraph") {
        const refs = p.inlines.filter((node) => node.type === "fileRef");
        expect(refs).toHaveLength(2);
        expect(refs[0]).toMatchObject({
          relPath: "traceperf/perfetto.py",
          line: 231
        });
        expect(refs[1]).toMatchObject({
          relPath: "runs/x6878-foot-window-warmup-20261126/capture_entry.py",
          line: 17,
          label: "capture_entry.py:17"
        });
        const leakedText = p.inlines
          .filter((node) => node.type === "text")
          .map((node) => node.text)
          .join("");
        expect(leakedText).not.toContain("file:///");
        expect(leakedText).not.toContain("](");
      }
    }

    expect(blocks[2]).toMatchObject({
      type: "table",
      alignments: ["left", "right", "center"]
    });
    if (blocks[2]?.type === "table") {
      expect(blocks[2].rows[0]?.[0]?.[0]).toEqual({ type: "code", text: "ppr_score" });
      expect(blocks[2].rows[0]?.[1]?.[0]).toMatchObject({ type: "bold" });
      expect(blocks[2].rows[0]?.[2]?.[0]).toEqual({
        type: "link",
        label: "官网",
        url: "https://example.com/docs"
      });
    }

    expect(blocks[3]).toMatchObject({ type: "bullet", indent: 0, checked: true });
    if (blocks[3]?.type === "bullet") {
      expect(blocks[3].inlines.some((n) => n.type === "italic")).toBe(true);
      expect(blocks[3].inlines.some((n) => n.type === "strike")).toBe(true);
    }

    expect(blocks[4]).toMatchObject({ type: "bullet", indent: 1 });
    if (blocks[4]?.type === "bullet") {
      expect(blocks[4].inlines.some((n) => n.type === "italic")).toBe(false);
    }
  });
});
