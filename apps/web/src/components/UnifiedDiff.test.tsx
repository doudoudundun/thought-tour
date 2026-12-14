import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { StepFileEditDiff } from "@thought-tour/shared";
import { UnifiedDiff } from "./UnifiedDiff.js";

const sampleFile: StepFileEditDiff = {
  filePath: "src/OSPopupMenu.kt",
  changeKind: "modify",
  additions: 1,
  deletions: 1,
  hunks: [
    {
      oldStart: 10,
      oldLines: 4,
      newStart: 10,
      newLines: 4,
      lines: [
        { kind: "context", oldLine: 10, newLine: 10, text: "val context = LocalContext.current" },
        { kind: "del", oldLine: 11, text: "val isPad = false" },
        { kind: "add", newLine: 11, text: "val isPad = true" },
        { kind: "context", oldLine: 12, newLine: 12, text: "val ready = true" },
        { kind: "context", oldLine: 13, newLine: 13, text: "return ready" }
      ]
    },
    {
      oldStart: 40,
      oldLines: 2,
      newStart: 40,
      newLines: 2,
      lines: [
        { kind: "context", oldLine: 40, newLine: 40, text: "fun cleanup() {" },
        { kind: "context", oldLine: 41, newLine: 41, text: "}" }
      ]
    }
  ]
};

describe("UnifiedDiff", () => {
  it("renders unified and split layouts without duplicate React key warnings", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const unifiedHtml = renderToStaticMarkup(
        <UnifiedDiff file={sampleFile} layout="unified" />
      );
      const splitHtml = renderToStaticMarkup(
        <UnifiedDiff file={sampleFile} layout="split" />
      );
      expect(unifiedHtml).toContain("code-diff-grid");
      expect(unifiedHtml).not.toContain("code-diff-grid is-split");
      expect(splitHtml).toContain("code-diff-grid is-split");
      expect(splitHtml).toContain("code-diff-pane");
      const keyWarnings = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("same key"))
      );
      expect(keyWarnings).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("renders expand controls for collapsed leading, middle, and trailing context gaps", () => {
    const sourceLines = Array.from({ length: 50 }, (_, i) => `// line ${i + 1}`);
    sourceLines[9] = "val context = LocalContext.current";
    sourceLines[10] = "val isPad = true";
    sourceLines[11] = "val ready = true";
    sourceLines[12] = "return ready";
    sourceLines[39] = "fun cleanup() {";
    sourceLines[40] = "}";

    const html = renderToStaticMarkup(
      <UnifiedDiff file={sampleFile} layout="unified" sourceLines={sourceLines} />
    );
    expect(html).toContain("展开上方 9 行");
    expect(html).toContain("展开全部 26 行");
    expect(html).toContain("向下 20 行");
    expect(html).toContain("向上 20 行");
    expect(html).toContain("展开下方 9 行");
  });
});
