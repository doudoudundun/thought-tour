import { afterEach, describe, expect, it, vi } from "vitest";
import { generateHeuristicNarratorNote, generateLlmNarratorNote, parseNarratorJson, type NarratorInput } from "./index.js";

const input: NarratorInput = {
  task: "Understand the store", stepIndex: 0, phase: "read", actionKind: "read",
  toolSummary: "Read store.ts", rawReasoning: "First inspect the store contract.",
  targetFiles: ["store.ts"], primaryFile: "store.ts", focusRange: { startLine: 2, endLine: 5 },
  toolOutputPreview: "export function store() {}"
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("narrator", () => {
  it("grounds search, read, and edit hints in the step", () => {
    const grep = generateHeuristicNarratorNote({
      ...input, phase: "search", actionKind: "grep",
      toolArgs: { pattern: "store" }, searchHits: [{ file: "store.ts", line: 3 }]
    });
    expect(grep.title).toContain("store");
    expect(grep.whatFound).toContain("store.ts:3");
    expect(grep).toMatchObject({ transitionLabel: "搜索线索", focusHint: expect.stringContaining("右侧探索图") });
    expect(generateHeuristicNarratorNote(input).focusHint).toContain("2–5");
    expect(generateHeuristicNarratorNote({ ...input, phase: "edit", actionKind: "edit" }).title).toContain("store.ts");
  });

  it("uses the v3 panels and concise transition labels in heuristic notes", () => {
    const notes = (["glob", "grep", "read", "deps", "edit", "write", "bash", "summary", "thought"] as const)
      .map((actionKind) => generateHeuristicNarratorNote({ ...input, actionKind, primaryFile: undefined }));
    for (const note of notes) expect(note.transitionLabel).toMatch(/^.{2,6}$/u);
    const copy = JSON.stringify(notes);
    expect(copy).toContain("左侧代码视图");
    expect(copy).toContain("右侧探索图");
    expect(copy).not.toMatch(/左侧(?:代码)?结构图|右侧原始开放思维链/u);
  });

  it("strips thinking and fences, and falls back for unusable JSON", () => {
    const fallback = generateHeuristicNarratorNote(input);
    const fence = String.fromCharCode(96).repeat(3);
    expect(parseNarratorJson("<think>{ignore this}</think>\n" + fence + "json\n{\"title\":\"Store contract\"}\n" + fence, fallback))
      .toMatchObject({ source: "llm", title: "Store contract", why: fallback.why });
    expect(parseNarratorJson("{}", fallback)).toBe(fallback);
    expect(parseNarratorJson("<think>interrupted", fallback)).toBe(fallback);
    expect(parseNarratorJson('{"transitionLabel":"  核对依赖  "}', fallback)).toMatchObject({
      source: "llm", transitionLabel: "核对依赖"
    });
    expect(parseNarratorJson('{"title":"Store","transitionLabel":"这是一个过长的转折说明"}', fallback).transitionLabel)
      .toBe(fallback.transitionLabel);
  });

  it("forwards provider headers and effort and falls back on cancellation", async () => {
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(new Headers(init.headers).get("x-provider")).toBe("fixture");
      const request = JSON.parse(String(init.body));
      expect(request.reasoning_effort).toBe("medium");
      expect(request.messages[0].content).toMatch(/左侧代码视图.*右侧探索图/u);
      expect(request.messages[0].content).toContain("transitionLabel");
      init.signal?.throwIfAborted();
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"title":"Verified"}' } }] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const config = {
      enabled: true, language: "zh", source: "manual", baseUrl: "http://localhost/v1", model: "test",
      apiKey: "fixture", headers: { "X-Provider": "fixture" }, reasoningEffort: "medium"
    } as const;
    expect(await generateLlmNarratorNote(input, config)).toMatchObject({ source: "llm" });
    expect(await generateLlmNarratorNote(input, config, AbortSignal.abort())).toMatchObject({ source: "heuristic" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("falls back when the 25-second deadline aborts the upstream request", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.stubGlobal("fetch", (_url: URL, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const pending = generateLlmNarratorNote(input, {
      enabled: true, language: "zh", source: "manual", baseUrl: "http://localhost/v1", apiKey: "fixture", model: "test",
      reasoningEffort: "off"
    }, new AbortController().signal);
    expect(timeout).toHaveBeenCalledWith(25_000);
    deadline.abort();
    expect(await pending).toMatchObject({ source: "heuristic", status: "ready" });
  });
});
