import { describe, expect, it, vi } from "vitest";
import {
  NARRATOR_RULE_VERSION,
  aggregateSessionChanges,
  analyzeCommandVerification,
  auditDossierQuality,
  auditNarratorNote,
  computeInlineWordDiff,
  computeLineDiffHunks,
  extractStepEditDiff,
  isInjectedUserPrompt,
  parseUnifiedDiff,
  resolveStepCommandVerification,
  type CodeGraph,
  type NarratorNote,
  type TourStep
} from "@thought-tour/shared";
import {
  answerNarratorQuestion,
  generateHeuristicNarratorAnswer,
  generateHeuristicNarratorNote,
  generateHeuristicSessionDossier,
  generateLlmNarratorNote,
  resolveDissectionSkill,
  verifyNarratorNote,
  type NarratorInput,
  type NarratorLlmConfig
} from "./index.js";

function makeInput(patch: Partial<NarratorInput> = {}): NarratorInput {
  return {
    task: "修复配置缺失时的崩溃并验证修改",
    stepIndex: 0,
    phase: "edit",
    actionKind: "edit",
    toolName: "Edit",
    toolSummary: "Edit src/config.py",
    toolArgs: {
      file_path: "src/config.py",
      old_string: 'return run(config["matrix"]);',
      new_string: [
        "if (!config.matrix) {",
        '  throw new ConfigError("matrix is required");',
        "}",
        "return run(config.matrix);"
      ].join("\n")
    },
    toolOutputPreview: "Updated src/config.py",
    rawReasoning: "需要避免配置缺少 matrix 字段时继续执行。",
    targetFiles: ["src/config.py"],
    primaryFile: "src/config.py",
    focusRange: { startLine: 122, endLine: 122 },
    language: "zh",
    ...patch
  };
}

function makeStep(input: NarratorInput, narrator = generateHeuristicNarratorNote(input)): TourStep {
  return {
    id: `step:${input.stepIndex}`,
    index: input.stepIndex,
    timestamp: "2026-12-09T00:00:00Z",
    phase: input.phase,
    actionKind: input.actionKind,
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    toolSummary: input.toolSummary,
    toolOutputPreview: input.toolOutputPreview,
    rawReasoning: input.rawReasoning,
    assistantText: input.assistantText,
    targetFiles: input.targetFiles,
    primaryFile: input.primaryFile,
    focusRange: input.focusRange,
    searchHits: input.searchHits,
    discoveredFiles: input.discoveredFiles,
    blastRadiusFiles: [],
    editDiff: input.editDiff ?? extractStepEditDiff(input) ?? undefined,
    commandVerification: input.commandVerification ?? resolveStepCommandVerification(input) ?? undefined,
    ...(input.delegation ? { delegation: input.delegation } : {}),
    narrator
  };
}

function makeLlmNote(ruleVersion = NARRATOR_RULE_VERSION): NarratorNote {
  return {
    source: "llm",
    status: "ready",
    ruleVersion,
    title: "修改配置解析并补充校验",
    transitionLabel: "补齐校验",
    why: "旧实现缺少字段校验，需要避免无效配置继续执行。",
    whatFound: "新增缺失配置检查与明确异常提示。",
    codeExplanation: ["L122–125：删除直接取值执行，新增缺失判断和异常提示。"],
    pitfalls: []
  };
}

const writeInput = makeInput({
  stepIndex: 1,
  actionKind: "write",
  toolName: "Write",
  toolSummary: "Write src/greet.ts",
  toolArgs: {
    file_path: "src/greet.ts",
    content: "export function greet(name: string) {\n  return `Hello ${name}`;\n}"
  },
  toolOutputPreview: "Created src/greet.ts",
  rawReasoning: "需要新增一个独立的问候实现文件。",
  targetFiles: ["src/greet.ts"],
  primaryFile: "src/greet.ts",
  focusRange: undefined
});

const passingBashInput = makeInput({
  stepIndex: 2,
  phase: "command",
  actionKind: "bash",
  toolName: "bash",
  toolSummary: "pnpm vitest run src/config.test.ts",
  toolArgs: { command: "pnpm vitest run src/config.test.ts" },
  toolOutputPreview: "Tests  3 passed (3)\nTest Files  1 passed (1)",
  rawReasoning: "修改完成后运行配置解析回归测试。",
  targetFiles: [],
  primaryFile: undefined,
  focusRange: undefined
});

const failingBashInput = makeInput({
  ...passingBashInput,
  stepIndex: 3,
  toolOutputPreview: [
    "FAIL src/config.test.ts > parses missing matrix",
    "Tests  1 failed | 2 passed (3)",
    "❯ src/config.test.ts:42:9 AssertionError: expected ConfigError"
  ].join("\n"),
  rawReasoning: "先复现缺失配置没有抛出明确异常的问题。"
});

const llmConfig: NarratorLlmConfig = {
  enabled: true,
  source: "manual",
  baseUrl: "http://mock",
  apiKey: "",
  model: "mock-narrator",
  language: "zh"
};

const usage = { promptTokens: 20, cachedTokens: 0, completionTokens: 20, reasoningTokens: 0 };

describe("structured edit diffs", () => {
  it("computes line hunks and inline word changes", () => {
    const result = computeLineDiffHunks("const value = 1;\nreturn value;", "const value = 2;\nreturn value;", {
      oldStartLine: 10,
      newStartLine: 20,
      contextLines: 0
    });
    expect(result).toMatchObject({ additions: 1, deletions: 1, truncated: false });
    expect(result.hunks[0]).toMatchObject({ oldStart: 10, newStart: 20 });
    expect(result.hunks[0].lines.map((line) => line.kind)).toEqual(["del", "add"]);

    const inline = computeInlineWordDiff("const value = 1;", "const value = 2;");
    expect(inline.oldSegments).toContainEqual({ text: "1", changed: true });
    expect(inline.newSegments).toContainEqual({ text: "2", changed: true });
    expect(inline.oldSegments).toContainEqual({ text: "const value = ", changed: false });
  });

  it("parses git diff, Claude structuredPatch, and Codex bare apply_patch", () => {
    const git = parseUnifiedDiff([
      "diff --git a/src/value.ts b/src/value.ts",
      "index 1111111..2222222 100644",
      "--- a/src/value.ts",
      "+++ b/src/value.ts",
      "@@ -1,1 +1,1 @@",
      "-const oldValue = 1;",
      "+const newValue = 2;"
    ].join("\n"));
    expect(git).toMatchObject({ totalAdditions: 1, totalDeletions: 1 });
    expect(git?.files[0]).toMatchObject({ filePath: "src/value.ts", changeKind: "modify" });
    expect(git?.files[0].hunks[0].lines.map((line) => line.kind)).toEqual(["del", "add"]);

    const claude = parseUnifiedDiff([
      "--- a/src/value.ts",
      "+++ b/src/value.ts",
      "@@ -4,1 +4,2 @@",
      " const value = 2;",
      "+export const nextValue = 3;"
    ].join("\n"));
    expect(claude?.files[0]).toMatchObject({ filePath: "src/value.ts", additions: 1, deletions: 0 });
    expect(claude?.files[0].hunks[0].lines[1]).toMatchObject({ kind: "add", newLine: 5 });

    const codex = parseUnifiedDiff([
      "*** Begin Patch",
      "*** Update File: src/config.py",
      "@@",
      "-old_setting = True",
      "+new_setting = True",
      "*** End Patch"
    ].join("\n"));
    expect(codex?.files[0]).toMatchObject({ filePath: "src/config.py", additions: 1, deletions: 1 });
    expect(codex?.files[0].hunks[0]).toMatchObject({ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1 });
  });

  it("extracts edit/write diffs and aggregates session-wide file changes", () => {
    const editDiff = extractStepEditDiff(makeInput());
    const writeDiff = extractStepEditDiff(writeInput);
    expect(editDiff).toMatchObject({ totalAdditions: 4, totalDeletions: 1 });
    expect(editDiff?.files[0].hunks[0]).toMatchObject({ oldStart: 122, newStart: 122 });
    expect(writeDiff).toMatchObject({ totalAdditions: 3, totalDeletions: 0 });
    expect(writeDiff?.files[0].changeKind).toBe("create");

    const summary = aggregateSessionChanges([
      makeStep(makeInput()),
      makeStep(writeInput),
      makeStep(passingBashInput)
    ]);
    expect(summary).toMatchObject({
      totalFiles: 2,
      totalEditSteps: 2,
      totalAdditions: 7,
      totalDeletions: 1
    });
    expect(summary.files.map((file) => file.filePath).sort()).toEqual(["src/config.py", "src/greet.ts"]);
  });
});

describe("command verification analysis", () => {
  it("recognizes Vitest pass/fail, TypeScript errors, Pytest tracebacks, and build success", () => {
    expect(analyzeCommandVerification({
      command: "pnpm vitest run",
      output: "Tests 8 passed (8)\nTest Files 2 passed (2)"
    })).toMatchObject({ kind: "test", status: "passed", passedCount: 8 });

    const vitestFailure = analyzeCommandVerification({
      command: "pnpm vitest run src/config.test.ts",
      output: failingBashInput.toolOutputPreview
    });
    expect(vitestFailure).toMatchObject({ kind: "test", status: "failed", failedCount: 1, passedCount: 2 });
    expect(vitestFailure?.failureLocations?.[0]).toMatchObject({ file: "src/config.test.ts", line: 42 });

    const typecheck = analyzeCommandVerification({
      command: "pnpm typecheck",
      output: "src/config.ts(17,5): error TS2322: Type 'string' is not assignable to type 'number'.\nFound 1 error."
    });
    expect(typecheck).toMatchObject({ kind: "typecheck", status: "failed", failedCount: 1 });
    expect(typecheck?.failureLocations?.[0]).toMatchObject({ file: "src/config.ts", line: 17, column: 5 });

    const pytest = analyzeCommandVerification({
      command: "pytest tests/test_config.py",
      output: [
        "Traceback (most recent call last):",
        '  File "tests/test_config.py", line 18, in test_parse',
        "    assert config.matrix",
        "AssertionError",
        "1 failed, 2 passed"
      ].join("\n")
    });
    expect(pytest).toMatchObject({ kind: "test", status: "failed", failedCount: 1, passedCount: 2 });
    expect(pytest?.failureLocations?.[0]).toMatchObject({ file: "tests/test_config.py", line: 18 });

    expect(analyzeCommandVerification({ command: "pnpm build", output: "web built in 1250ms" }))
      .toMatchObject({ kind: "build", status: "passed" });
  });
});

describe("v3 narration quality", () => {
  it("requires edit/write explanations and v3 edit/write/bash notes while accepting v2 read notes", () => {
    for (const actionKind of ["edit", "write"] as const) {
      const input = actionKind === "edit" ? makeInput() : writeInput;
      const step = makeStep(input);
      const missing = auditNarratorNote({ ...makeLlmNote(), codeExplanation: undefined }, step);
      expect(missing.some((issue) => issue.code === "missing_code_explanation" && issue.severity === "high")).toBe(true);
    }

    for (const input of [makeInput(), writeInput, passingBashInput]) {
      const outdated = auditNarratorNote(makeLlmNote(2), makeStep(input));
      expect(outdated.some((issue) => issue.code === "outdated_rule_version" && issue.severity === "high")).toBe(true);
    }

    const readInput = makeInput({
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolArgs: { path: "src/config.py" },
      toolOutputPreview: "122: if (!config.matrix) {\n123:   throw new ConfigError('missing');\n124: }\n125: return run(config.matrix);",
      focusRange: { startLine: 122, endLine: 125 }
    });
    const readIssues = auditNarratorNote(makeLlmNote(2), makeStep(readInput));
    expect(readIssues.some((issue) => issue.code === "outdated_rule_version")).toBe(false);
    expect(readIssues.some((issue) => issue.code === "missing_code_explanation")).toBe(false);
  });

  it("generates grounded Chinese edit/write notes with hunk-level explanations", () => {
    for (const input of [makeInput(), writeInput]) {
      const note = generateHeuristicNarratorNote(input);
      const step = makeStep(input, note);
      expect(note.codeExplanation?.length).toBeGreaterThanOrEqual(1);
      expect(note.codeExplanation?.length).toBeLessThanOrEqual(4);
      expect(note.codeExplanation?.join("\n")).toMatch(/L\d+/);
      expect(note.codeExplanation?.join("\n")).toMatch(/新增|删除|移除/);
      expect(note.whatFound).toMatch(/\+\d+ \/ -\d+ 行/);
      expect(auditNarratorNote(note, step).filter((issue) => issue.severity === "high")).toEqual([]);
    }

    const edit = generateHeuristicNarratorNote(makeInput());
    expect(edit.title).toContain("config.py");
    expect(edit.whatFound).toContain("+4 / -1 行");
    expect(edit.codeExplanation?.[0]).toContain("L122–125");
    expect(edit.codeExplanation?.[0]).toContain("ConfigError");

    const write = generateHeuristicNarratorNote(writeInput);
    expect(write.title).toContain("新建");
    expect(write.whatFound).toContain("greet.ts");
  });

  it("generates crisp bash pass/fail narration with failure file:line hints", () => {
    const passed = generateHeuristicNarratorNote(passingBashInput);
    expect(passed.title).toContain("测试通过");
    expect(passed.whatFound).toContain("3 项通过");
    expect(auditNarratorNote(passed, makeStep(passingBashInput, passed)).filter((issue) => issue.severity === "high")).toEqual([]);

    const failed = generateHeuristicNarratorNote(failingBashInput);
    expect(failed.title).toContain("测试失败");
    expect(failed.whatFound).toContain("1 项失败，2 项通过");
    expect(failed.whatFound).toContain("src/config.test.ts:42");
    expect(failed.focusHint).toContain("src/config.test.ts:42");
    expect(auditNarratorNote(failed, makeStep(failingBashInput, failed)).filter((issue) => issue.severity === "high")).toEqual([]);
  });
});

describe("grounding and dossier integration", () => {
  it("accepts deleted lines, removed symbols, rename sources, and command failure locations", () => {
    const input = makeInput({ editDiff: extractStepEditDiff(makeInput()) ?? undefined });
    const diff = input.editDiff!;
    diff.files[0].oldFilePath = "src/old-config.py";
    diff.files[0].changeKind = "rename";
    diff.files[0].hunks[0].lines.push({ kind: "del", text: "const removedSymbol = config.matrix;", oldLine: 121 });
    const note: NarratorNote = {
      ...makeLlmNote(),
      whatFound: "旧 L120-L121 的 `removedSymbol` 已删除，新逻辑在 src/config.py:126。",
      codeExplanation: ["重命名来源 src/old-config.py:122 与报错 src/config.test.ts:42 都有本次步骤证据。"]
    };
    const graph: CodeGraph = {
      repoRoot: "/repo",
      repoName: "repo",
      scannedAt: "",
      totalFiles: 1,
      truncated: false,
      modules: [],
      entryPoints: [],
      nodes: [{
        id: "src/config.py",
        label: "config.py",
        moduleId: "src",
        language: "python",
        lineCount: 5,
        inDegree: 0,
        outDegree: 0,
        pageRank: 1,
        isEntryPoint: false,
        symbols: [{ name: "existingSymbol", kind: "function", startLine: 1, endLine: 2, exported: true }],
        x: 0,
        y: 0
      }],
      edges: []
    };
    const report = verifyNarratorNote(note, {
      graph,
      currentStep: makeStep(input, note),
      steps: [makeStep(input, note), makeStep(failingBashInput)]
    });
    expect(report.issues).toEqual([]);
    expect(report.status).toBe("verified");
  });

  it("adds edit totals and test pass/fail outcomes to dossier phase summaries", () => {
    const steps = [makeStep(makeInput()), makeStep({
      ...failingBashInput,
      stepIndex: 1
    }), makeStep({
      ...passingBashInput,
      stepIndex: 2
    })];
    const dossier = generateHeuristicSessionDossier({
      session: { task: "修复配置缺失并验证", steps },
      language: "zh"
    });
    const implement = dossier.phases.find((phase) => phase.stageKind === "implement");
    const verify = dossier.phases.find((phase) => phase.stageKind === "verify");
    expect(implement?.summary).toContain("改动覆盖 1 个文件，共 +4 / -1 行");
    expect(verify?.summary).toContain("测试失败（1 项失败，2 项通过）");
    expect(verify?.summary).toContain("测试通过（3 项通过）");
    expect(verify?.summary).toContain("src/config.test.ts:42");
    expect(auditDossierQuality(dossier, steps).filter((issue) => issue.severity === "high")).toEqual([]);
  });
});

describe("LLM evidence payloads", () => {
  it("sends compact editDiffSummary and commandVerification and preserves returned codeExplanation", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn(async (messages: ReadonlyArray<{ role: string; content: unknown }>) => {
      const user = messages.find((message) => message.role === "user");
      const payload = JSON.parse(String(user?.content)) as Record<string, unknown>;
      payloads.push(payload);
      const isEdit = payload.actionKind === "edit";
      return {
        usage,
        latencyMs: 1,
        text: JSON.stringify(isEdit ? {
          title: "config.py 新增缺失配置校验",
          transitionLabel: "补齐校验",
          why: "旧实现直接使用 matrix 配置，字段缺失时会继续执行并产生不明确错误。",
          whatFound: "在 src/config.py 新增 matrix 缺失校验与 ConfigError（配置错误）提示，共 +4 / -1 行；无效配置会立即报错。",
          codeExplanation: ["L122–125（补齐 matrix 校验）：删除直接取值后执行的旧写法，新增缺失判断并抛出 ConfigError，避免无效配置继续运行。"],
          nextStepUsage: "下一步运行配置解析测试，核对缺失字段与正常配置两条路径。",
          discardedHypothesis: "",
          pitfalls: [],
          focusHint: "查看 src/config.py:122 的新增校验。",
          architectureNote: "该文件负责读取配置，新增校验位于运行入口之前。",
          socraticQuestion: "正常配置是否仍按原路径执行？",
          socraticHint: "运行已有正常配置测试即可确认。"
        } : {
          title: "配置解析测试复现一处失败",
          transitionLabel: "复现失败",
          why: "先用配置解析测试确认缺失 matrix 时的实际行为，再按失败位置修复。",
          whatFound: "测试失败（1 项失败，2 项通过）；关键报错位于 src/config.test.ts:42，缺失配置没有抛出预期异常。",
          codeExplanation: [],
          nextStepUsage: "回到配置解析实现补齐缺失字段校验后重新运行同一测试。",
          discardedHypothesis: "",
          pitfalls: [],
          focusHint: "查看 src/config.test.ts:42 的断言。",
          architectureNote: "测试覆盖配置解析的异常路径。",
          socraticQuestion: "失败是否来自缺失校验？",
          socraticHint: "对照断言与配置解析入口即可确认。"
        })
      };
    });

    const editNote = await generateLlmNarratorNote(makeInput(), { ...llmConfig, customTransport: transport });
    expect(editNote.source).toBe("llm");
    expect(editNote.codeExplanation?.[0]).toContain("L122–125");
    const editPayload = payloads[0];
    expect(editPayload.diffStats).toEqual({ files: 1, totalAdditions: 4, totalDeletions: 1 });
    expect(String(editPayload.editDiffSummary)).toContain("+4 / -1");
    expect(editPayload.toolArgs).toMatchObject({ file_path: "src/config.py" });
    expect(editPayload.toolArgs).not.toHaveProperty("old_string");
    expect(editPayload.toolArgs).not.toHaveProperty("new_string");

    const bashNote = await generateLlmNarratorNote(failingBashInput, { ...llmConfig, customTransport: transport });
    expect(bashNote.source).toBe("llm");
    expect(payloads[1].commandVerification).toMatchObject({
      kind: "test",
      status: "failed",
      failedCount: 1,
      passedCount: 2,
      failureLocations: [expect.objectContaining({ file: "src/config.test.ts", line: 42 })]
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

const ENCRYPTED_SAMPLE = "gAAAAAB" + "A".repeat(120) + "==";

const delegateInput = makeInput({
  stepIndex: 4,
  phase: "delegate",
  actionKind: "delegate",
  toolName: "delegate_task",
  toolSummary: "delegate_task 审计 narrator 包的委派链路",
  toolArgs: {
    agentType: "general-purpose",
    agentModel: "deepseek-flash",
    message: `${ENCRYPTED_SAMPLE}\n请审计 narrator 包的委派链路并补齐文档。`,
    prompt: "x".repeat(1200)
  },
  toolOutputPreview: [
    '{"encrypted":"' + ENCRYPTED_SAMPLE + '"}',
    "子任务已完成核心审计并修改了 packages/narrator/src/chat.ts"
  ].join("\n"),
  rawReasoning: "把独立审计子任务交给子 Agent 并行处理。",
  targetFiles: [],
  primaryFile: undefined,
  focusRange: undefined,
  delegation: {
    runId: "run-1",
    label: "审计 narrator 委派链路",
    agentType: "general-purpose",
    agentModel: "deepseek-flash",
    status: "completed",
    childStepCount: 6,
    editedFiles: ["packages/narrator/src/chat.ts", "packages/narrator/src/heuristic.ts"]
  }
});

describe("injected user prompt hygiene", () => {
  it("detects DSH/Claude/Codex system-spliced pseudo user messages but keeps real questions", () => {
    expect(isInjectedUserPrompt("subagent 4f1c9a2e-1111-4c3a-9f11-abcdef123456 reported: 完成审计")).toBe(true);
    expect(isInjectedUserPrompt("Background subagent 4f1c9a2e-1111-4c3a-9f11-abcdef123456 reported: 完成审计")).toBe(true);
    expect(isInjectedUserPrompt("<system-reminder>\nremember to run tests\n</system-reminder>")).toBe(true);
    expect(isInjectedUserPrompt("<task-notification>\ntask finished\n</task-notification>")).toBe(true);
    expect(isInjectedUserPrompt("   ")).toBe(true);

    expect(isInjectedUserPrompt("这个方法为什么要先判断空值再继续？")).toBe(false);
    expect(isInjectedUserPrompt("Which module owns the createStore factory?")).toBe(false);
    expect(isInjectedUserPrompt("帮我看看 delegate 步骤的解说是怎么生成的")).toBe(false);
  });
});

describe("delegate step narration", () => {
  it("generates clean Chinese delegate narration with zero high-severity audit issues and no encrypted leakage", () => {
    const note = generateHeuristicNarratorNote(delegateInput);
    const step = makeStep(delegateInput, note);

    expect(note.transitionLabel).toBe("委派子任务");
    expect(note.title).toContain("委派子任务");
    expect(note.title).toContain("审计 narrator 委派链路");
    expect(note.title).not.toContain("gAAAAAB");
    expect(note.why).toMatch(/[\u4e00-\u9fff]/);
    expect(note.why).toContain("general-purpose");
    expect(note.why).toContain("deepseek-flash");
    expect(note.why).not.toContain("gAAAAAB");

    expect(note.whatFound).toContain("已完成");
    expect(note.whatFound).toContain("6 个步骤");
    expect(note.whatFound).toContain("packages/narrator/src/chat.ts");
    expect(note.whatFound).not.toContain("gAAAAAB");
    expect(note.whatFound).not.toContain('{"encrypted"');

    expect(note.codeExplanation).toBeUndefined();
    const full = [note.title, note.why, note.whatFound, note.focusHint, note.socraticQuestion].join("\n");
    expect(full).not.toContain("gAAAAAB");
    expect(auditNarratorNote(note, step).filter((issue) => issue.severity === "high")).toEqual([]);
  });

  it("summarizes other delegate statuses without leaking raw prompts", () => {
    for (const [status, label] of [
      ["running", "运行中"],
      ["failed", "执行失败"],
      ["killed", "已终止"]
    ] as const) {
      const input = makeInput({
        ...delegateInput,
        delegation: { ...delegateInput.delegation!, status, editedFiles: [] },
        toolOutputPreview: ENCRYPTED_SAMPLE
      });
      const note = generateHeuristicNarratorNote(input);
      expect(note.whatFound).toContain(label);
      expect(note.whatFound).not.toContain("gAAAAAB");
      expect(auditNarratorNote(note, makeStep(input, note)).filter((i) => i.severity === "high")).toEqual([]);
    }
  });

  it("forwards delegation and strips oversized prompt/message from llm toolArgs", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const transport = vi.fn(async (messages: ReadonlyArray<{ role: string; content: unknown }>) => {
      const user = messages.find((message) => message.role === "user");
      payloads.push(JSON.parse(String(user?.content)) as Record<string, unknown>);
      return {
        usage,
        latencyMs: 1,
        text: JSON.stringify({
          title: "把 narrator 委派链路审计交给子 Agent",
          transitionLabel: "委派子任务",
          why: "主线程已完成扫描，把独立的审计工作交给子 Agent 并行推进。",
          whatFound: "子任务已完成 6 个步骤，改动落在 packages/narrator/src/chat.ts 与 heuristic.ts。",
          codeExplanation: [],
          nextStepUsage: "回到主线程核对子任务改动是否与主任务一致。",
          discardedHypothesis: "",
          pitfalls: [],
          focusHint: "查看子任务改动的 packages/narrator/src/chat.ts。",
          architectureNote: "委派让主线程与子 Agent 并行推进。",
          socraticQuestion: "子任务的结论如何与主线程对齐？",
          socraticHint: "对照两边改动的文件即可确认。"
        })
      };
    });

    const note = await generateLlmNarratorNote(delegateInput, { ...llmConfig, customTransport: transport });
    expect(note.source).toBe("llm");
    expect(note.codeExplanation).toBeUndefined();

    const payload = payloads[0];
    expect(payload.delegation).toMatchObject({
      runId: "run-1",
      label: "审计 narrator 委派链路",
      agentType: "general-purpose",
      agentModel: "deepseek-flash",
      status: "completed",
      childStepCount: 6
    });
    const sentArgs = payload.toolArgs as Record<string, unknown>;
    expect(sentArgs.agentType).toBe("general-purpose");
    expect(String(sentArgs.message)).not.toContain("gAAAAAB");
    expect(String(sentArgs.prompt)).toBe("<已省略 1200 字符原始 prompt内容>");
    expect(String(sentArgs.message).length).toBeLessThan(120);
  });
});

describe("narrator chat delegation context", () => {
  it("includes delegation in activeStep context and inspects delegate steps in heuristic fallback", async () => {
    const skill = resolveDissectionSkill([], "intent-dissector");
    const step = makeStep(delegateInput, generateHeuristicNarratorNote(delegateInput));

    const seen: string[] = [];
    const transport = vi.fn(async (messages: ReadonlyArray<{ role: string; content: unknown }>) => {
      seen.push(String(messages.find((message) => message.role === "user")?.content ?? ""));
      return { usage, latencyMs: 1, text: "这个委派步骤把审计子任务交给了 general-purpose 子 Agent。" };
    });
    await answerNarratorQuestion(
      { question: "这一步委派了什么？", skill, allSteps: [step], recentSteps: [step], activeStep: step },
      { ...llmConfig, customTransport: transport }
    );

    const context = JSON.parse(seen[0]) as { context: Record<string, unknown> };
    expect(context.context.activeStep).toMatchObject({
      delegation: expect.objectContaining({
        runId: "run-1",
        label: "审计 narrator 委派链路",
        status: "completed",
        childStepCount: 6
      })
    });
    expect(seen[0]).not.toContain("gAAAAAB");
    expect(seen[0]).not.toContain("x".repeat(600));

    const heuristic = generateHeuristicNarratorAnswer({
      question: "这一步委派了什么？",
      skill,
      activeStep: step,
      recentSteps: [step]
    });
    expect(heuristic.source).toBe("heuristic");
    expect(heuristic.content).toContain("委派子任务");
    expect(heuristic.content).toContain("已完成");
    expect(heuristic.content).toContain("子任务步骤数");
    expect(heuristic.content).not.toContain("gAAAAAB");
  });

  it("generates automatic Git Diff walkthroughs on bash git diff steps", () => {
    const gitDiffInput: NarratorInput = {
      task: "基于当前 git diff 排查边界条件",
      stepIndex: 2,
      phase: "command",
      actionKind: "bash",
      toolName: "Bash",
      toolArgs: { command: "git diff src/loader.ts" },
      toolSummary: "Bash git diff src/loader.ts",
      toolOutputPreview: [
        "diff --git a/src/loader.ts b/src/loader.ts",
        "--- a/src/loader.ts",
        "+++ b/src/loader.ts",
        "@@ -12,2 +12,3 @@ export function load()",
        " const raw = read();",
        "-return JSON.parse(raw);",
        "+if (!raw) return null;",
        "+return JSON.parse(raw);"
      ].join("\n"),
      rawReasoning: "",
      targetFiles: ["src/loader.ts"],
      primaryFile: "src/loader.ts",
      language: "zh"
    };
    const note = generateHeuristicNarratorNote(gitDiffInput);
    expect(note.title).toContain("查看 Git Diff");
    expect(note.title).toContain("+2 / -1 行");
    expect(note.codeExplanation?.length).toBeGreaterThan(0);
    const step = makeStep(gitDiffInput, note);
    expect(auditNarratorNote(note, step, undefined, "zh").filter((i) => i.severity === "high")).toEqual([]);
  });
});
