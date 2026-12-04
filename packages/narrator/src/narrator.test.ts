import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, TourStep } from "@thought-tour/shared";
import {
  answerNarratorQuestion, generateHeuristicNarratorAnswer, generateHeuristicNarratorNote, generateHeuristicSessionDossier,
  generateLlmNarratorNote, loadDissectionSkills, parseNarratorJson, resolveDissectionSkill, synthesizeSessionDossier,
  type NarratorInput, type NarratorLlmConfig
} from "./index.js";
import { requestNarratorText } from "./model.js";

const input: NarratorInput = {
  task: "Understand the store", stepIndex: 0, phase: "read", actionKind: "read",
  toolSummary: "Read store.ts", rawReasoning: "First inspect the store contract.",
  targetFiles: ["store.ts"], primaryFile: "store.ts", focusRange: { startLine: 2, endLine: 5 },
  toolOutputPreview: "export function store() {}"
};

const config: NarratorLlmConfig = {
  enabled: true, source: "manual", baseUrl: "http://localhost/v1", apiKey: "fixture", model: "test-narrator",
  language: "en", headers: { "X-Provider": "fixture" }, reasoningEffort: "high"
};

function traceStep(index: number, patch: Partial<TourStep> = {}): TourStep {
  return {
    ...input, index, id: "step:" + index, timestamp: "2026-12-04T00:00:00Z",
    narrator: { source: "heuristic", status: "ready", title: "Store contract", why: "Verify the store contract", whatFound: "Found the loader" },
    blastRadiusFiles: ["client.ts"], ...patch
  };
}

function message(content: string, role: ChatMessage["role"] = "user"): ChatMessage {
  return { id: content, channel: "narrator", role, content, timestamp: "2026-12-04T00:00:00Z" };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("narrator", () => {
  it.each(["openai-completions", "openai-responses"] as const)(
    "streams %s without leaking fragmented think blocks",
    async (apiStyle) => {
      const fragments = [" <th", "ink>hidden 你好</TH", "INK>  Visible", " <t", "hink>also hidden</think>", " 资料 ", "<think>unfinished"];
      const events = fragments.map((delta) => apiStyle === "openai-responses"
        ? { type: "response.output_text.delta", delta }
        : { choices: [{ delta: { content: delta } }] });
      const bytes = Buffer.from(events.map((event) => "data: " + JSON.stringify(event) + "\r\n\r\n").join("") + "data: [DONE]\r\n\r\n");
      const fetchMock = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.subarray(i, i + 5));
          controller.close();
        }
      }), { headers: { "Content-Type": "TEXT/EVENT-STREAM; charset=utf-8" } }));
      vi.stubGlobal("fetch", fetchMock);
      const streamed: string[] = [];
      const endpoint = { ...config, apiStyle };
      const onDelta = (fragment: string) => streamed.push(fragment);
      if (apiStyle === "openai-completions") {
        const reply = await requestNarratorText(endpoint, [{ role: "user", content: "Explain the loader" }], undefined, onDelta);
        expect(reply).toBe("Visible  资料");
      } else {
        const skill = resolveDissectionSkill(await loadDissectionSkills());
        const reply = await answerNarratorQuestion({ question: "Explain the loader", skill, onDelta }, endpoint);
        expect(reply).toMatchObject({ content: "Visible  资料", source: "llm" });
      }
      expect(streamed.join("")).toBe("Visible  资料");
      expect(streamed).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
        body: expect.stringContaining('"stream":true')
      }));
    }
  );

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
    expect(await generateLlmNarratorNote({
      ...input, skillInstructions: "Custom step rubric", dossier: { goal: "Trace cache startup", summary: "Read the entry point" }
    }, config)).toMatchObject({ source: "llm" });
    const first = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(first.messages[0].content).toContain("Custom step rubric");
    expect(JSON.parse(first.messages[1].content).dossier).toMatchObject({ goal: "Trace cache startup" });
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

describe("dissection skills and session intent", () => {
  it("loads workspace overrides after global skills and reloads changes in ordered extra directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-skills-"));
    try {
      const global = join(root, "global");
      const local = join(root, "local");
      const extra = join(root, "extra");
      await Promise.all([mkdir(global), mkdir(local), mkdir(extra)]);
      const skill = (name: string, id = "intent-dissector") =>
        ["---", "id: " + id, "name: " + name, "description: A fixture skill", "---", name + " instructions"].join("\n");
      await writeFile(join(global, "intent.md"), skill("Global"));
      await writeFile(join(local, "intent.md"), skill("Local"));
      await writeFile(join(extra, "intent.md"), skill("Extra"));
      await writeFile(join(extra, "oversized.md"), skill("Oversized", "oversized") + "x".repeat(64 * 1024));
      await symlink(join(global, "intent.md"), join(extra, "00-linked.md"));
      expect(resolveDissectionSkill(await loadDissectionSkills(global))).toMatchObject({ name: "Global" });
      const skills = await loadDissectionSkills(global, [local, extra]);
      expect(resolveDissectionSkill(skills)).toMatchObject({ name: "Extra", filePath: join(extra, "intent.md") });
      expect(skills.some(({ id }) => id === "oversized")).toBe(false);
      await writeFile(join(extra, "intent.md"), skill("Updated"));
      expect(resolveDissectionSkill(await loadDissectionSkills(global, [local, extra]))).toMatchObject({
        name: "Updated", instructions: "Updated instructions"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("loads Markdown frontmatter, overlays built-ins and rejects symlinks and non-files", async () => {
    const root = await mkdtemp(join(tmpdir(), "thought-tour-skills-"));
    try {
      const writeSkill = (file: string, id: string, questions: string) => writeFile(join(root, file), [
        "---", "id: " + id, 'name: "Fixture # skill" # metadata', "description: 'What''s changing?'", questions,
        "---", "", "# Evidence rubric", "", "Cite observed steps."
      ].join("\r\n"));
      await writeSkill("intent.md", "intent-dissector", "suggestedQuestions:\n  - Why this step?\n  - 'What changed: where?'");
      await writeSkill("custom.md", "custom", 'suggestedQuestions: ["Who, exactly?", "When?"]');
      await writeSkill("ignored.txt", "symlink-only", "suggestedQuestions: []");
      await symlink(join(root, "ignored.txt"), join(root, "symlink.md"));
      await mkdir(join(root, "directory.md"));
      await writeFile(join(root, "malformed.md"), "---\nid: invalid\nname: &anchor\n---\nbody");
      const fallback = await loadDissectionSkills(join(root, "missing"));
      expect(fallback.map(({ id, source }) => [id, source])).toEqual([
        ["intent-dissector", "builtin"], ["architecture-tour", "builtin"], ["bug-forensics", "builtin"], ["change-impact", "builtin"]
      ]);
      const skills = await loadDissectionSkills(root);
      expect(skills).toHaveLength(5);
      expect(resolveDissectionSkill(skills, "unknown")).toMatchObject({
        id: "intent-dissector", source: "file", name: "Fixture # skill", description: "What's changing?",
        suggestedQuestions: ["Why this step?", "What changed: where?"], instructions: expect.stringContaining("Cite observed steps.")
      });
      expect(resolveDissectionSkill(skills, "custom").suggestedQuestions).toEqual(["Who, exactly?", "When?"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("groups contiguous intent changes, captures pivots, and ranks edited and repeatedly visited files", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "bug-forensics");
    const steps = [
      traceStep(0, { phase: "search", actionKind: "grep", toolArgs: { query: "legacy" }, targetFiles: ["legacy.ts"], primaryFile: "legacy.ts" }),
      traceStep(1, { phase: "search", actionKind: "grep", toolArgs: { query: "config" } }),
      traceStep(2), traceStep(3),
      traceStep(4, { phase: "edit", actionKind: "edit", rawReasoning: "Actually, update the store and discard the legacy route." })
    ];
    const dossier = generateHeuristicSessionDossier({ session: { task: "Trace the cache", steps }, skill, language: "en" });
    expect(dossier).toMatchObject({
      source: "heuristic", stepCount: 5, goal: "Trace the cache", skillId: "bug-forensics",
      phases: [
        { title: "Search for evidence", startStep: 0, endStep: 1 },
        { title: "Verify implementation", startStep: 2, endStep: 3 },
        { title: "Change implementation", startStep: 4, endStep: 4 }
      ],
      keyFiles: [{ file: "store.ts", role: "edited" }, { file: "legacy.ts", role: "candidate" }]
    });
    expect(dossier.pivots).toEqual([expect.stringContaining("legacy” to “config"), expect.stringContaining("discard the legacy route")]);
    const proposedStep = traceStep(0, { phase: "plan", actionKind: "summary", toolName: "propose_edit",
      discoveredFiles: [{ file: "store.ts", role: "edited" }] });
    expect(generateHeuristicSessionDossier({ session: { task: "Plan a change", steps: [proposedStep] } }).keyFiles)
      .toEqual([{ file: "store.ts", role: "candidate" }]);
  });

  it("synthesizes a grounded dossier with Responses, validates ranges, and falls back on request failure or cancellation", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "architecture-tour");
    const session = {
      task: "Trace the cache", steps: [traceStep(0)],
      actorMessages: [{ ...message("Where is startup?"), channel: "actor" as const }]
    };
    const payload = {
      goal: "Follow startup", summary: "Startup reads the store.", pivots: ["Considered the legacy route"],
      phases: [{ title: "Trace store startup", startStep: 0, endStep: 0, summary: "Read the store contract" }],
      keyFiles: [{ file: "store.ts", role: "startup contract" }, { file: "made-up.ts", role: "unobserved" }]
    };
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify({
      output: [{ content: [{ type: "output_text", text: "<think>ignore</think>" + JSON.stringify(payload) }] }]
    })));
    vi.stubGlobal("fetch", fetchMock);
    const responsesConfig = { ...config, apiStyle: "openai-responses" as const };
    const request = { session, skill };
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({
      source: "llm", model: config.model, ...payload, keyFiles: payload.keyFiles.slice(0, 1)
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.pathname).toBe("/v1/responses");
    expect(new Headers(init.headers).get("x-provider")).toBe("fixture");
    const body = JSON.parse(String(init.body));
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.input[0].content).toContain(skill.instructions);
    expect(JSON.parse(body.input[1].content)).toMatchObject({
      task: session.task, userPrompts: ["Where is startup?"],
      transcript: [{ files: ["store.ts"], reasoning: input.rawReasoning }]
    });
    payload.phases[0].startStep = 1;
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({ source: "heuristic", goal: session.task });
    fetchMock.mockRejectedValueOnce(new Error("upstream failed"));
    expect(await synthesizeSessionDossier(request, responsesConfig)).toMatchObject({ source: "heuristic" });
    expect(await synthesizeSessionDossier(request, responsesConfig, AbortSignal.abort())).toMatchObject({ source: "heuristic" });
    expect(await synthesizeSessionDossier(request, { ...config, enabled: false })).toMatchObject({ source: "heuristic" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("grounds chat in the skill, dossier, active step, viewed file and bounded turn history", async () => {
    const skill = resolveDissectionSkill(await loadDissectionSkills(), "bug-forensics");
    const activeStep = traceStep(0, { searchHits: [{ file: "store.ts", line: 2 }], rawReasoning: "Actually, the store owns startup." });
    const dossier = generateHeuristicSessionDossier({ session: { task: "Trace startup", steps: [activeStep] }, skill, language: "en" });
    const chat = {
      question: "What pivot did we observe?", skill, dossier, activeStep, recentSteps: [activeStep],
      currentFile: { relPath: "store.ts", startLine: 2, content: "const startup = createStore();" },
      history: Array.from({ length: 12 }, (_, index) => message("turn-" + index, index % 2 ? "assistant" : "user")),
      language: "en" as const
    };
    expect(generateHeuristicNarratorAnswer(chat)).toMatchObject({
      source: "heuristic", content: expect.stringMatching(/Trace startup[\s\S]*Verify the store contract[\s\S]*store owns startup[\s\S]*const startup/)
    });
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: "<think>hidden explanation</think>See `store.ts:2`." } }]
    })));
    vi.stubGlobal("fetch", fetchMock);
    expect(await answerNarratorQuestion(chat, config)).toEqual({ source: "llm", model: config.model, content: "See `store.ts:2`." });
    const messages = JSON.parse(String(fetchMock.mock.calls[0][1].body)).messages;
    expect(messages).toHaveLength(12);
    expect(messages[0].content).toContain(skill.instructions);
    expect(messages[1]).toMatchObject({ content: "turn-2", role: "user" });
    expect(JSON.parse(messages.at(-1).content)).toMatchObject({
      question: chat.question, context: {
        dossier: { goal: dossier.goal, phases: dossier.phases, pivots: dossier.pivots, keyFiles: dossier.keyFiles },
        activeStep: { rawReasoning: activeStep.rawReasoning, searchHits: activeStep.searchHits, blastRadiusFiles: ["client.ts"] },
        recentSteps: [{ index: 0 }], currentFile: chat.currentFile
      }
    });
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    expect(await answerNarratorQuestion(chat, config)).toEqual(generateHeuristicNarratorAnswer(chat));
  });
});
