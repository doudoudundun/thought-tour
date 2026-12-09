import { describe, expect, it } from "vitest";
import {
  DOSSIER_RULE_VERSION,
  NARRATOR_RULE_VERSION,
  auditDossierQuality,
  auditNarratorNote,
  auditSessionQuality,
  extractPartialNarratorFields,
  isHistoryConversationPath,
  isHistoryConversationStep,
  isNoiseModule,
  isNoisePath,
  pruneNoiseSteps,
  sanitizeNarratorNoteDeterministic,
  type CodeGraph,
  type NarratorNote,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";
import { generateHeuristicSessionDossier } from "./dossier.js";
import { generateHeuristicNarratorNote } from "./heuristic.js";
import { generateLlmNarratorNote, generateLlmNarratorNoteBatch, type NarratorLlmConfig } from "./llm-narrator.js";

function makeGraph(): CodeGraph {
  return {
    repoRoot: "/repo",
    repoName: "traceperf",
    scannedAt: new Date().toISOString(),
    totalFiles: 5,
    truncated: false,
    entryPoints: ["traceperf.py"],
    modules: [
      { id: "root", name: "root", color: "#fff", fileCount: 1, x: 0, y: 0, width: 100, height: 100 },
      { id: "traceperf", name: "traceperf", color: "#0f0", fileCount: 3, x: 0, y: 0, width: 100, height: 100 },
      { id: "runs", name: "runs", color: "#888", fileCount: 1, x: 0, y: 0, width: 100, height: 100 },
      { id: "tests", name: "tests", color: "#888", fileCount: 1, x: 0, y: 0, width: 100, height: 100 }
    ],
    nodes: [
      {
        id: "traceperf.py",
        label: "traceperf.py",
        moduleId: "root",
        language: "python",
        lineCount: 1058,
        inDegree: 0,
        outDegree: 1,
        pageRank: 0.9,
        isEntryPoint: true,
        symbols: [{ name: "cmd_skill", kind: "function", startLine: 93, endLine: 175, exported: true }],
        x: 0,
        y: 0
      },
      {
        id: "traceperf/__init__.py",
        label: "__init__.py",
        moduleId: "traceperf",
        language: "python",
        lineCount: 8,
        inDegree: 0,
        outDegree: 0,
        pageRank: 0.1,
        isEntryPoint: false,
        symbols: [],
        x: 0,
        y: 0
      },
      {
        id: "traceperf/impact.py",
        label: "impact.py",
        moduleId: "traceperf",
        language: "python",
        lineCount: 280,
        inDegree: 1,
        outDegree: 0,
        pageRank: 0.7,
        isEntryPoint: false,
        symbols: [
          { name: "load_policy", kind: "function", startLine: 24, endLine: 40, exported: true },
          { name: "enrich_sample", kind: "function", startLine: 130, endLine: 195, exported: true }
        ],
        x: 0,
        y: 0
      },
      {
        id: "runs/old/capture_entry.py",
        label: "capture_entry.py",
        moduleId: "runs",
        language: "python",
        lineCount: 50,
        inDegree: 0,
        outDegree: 0,
        pageRank: 0.2,
        isEntryPoint: false,
        symbols: [],
        x: 0,
        y: 0
      },
      {
        id: "tests/test_orchestrator.py",
        label: "test_orchestrator.py",
        moduleId: "tests",
        language: "python",
        lineCount: 200,
        inDegree: 0,
        outDegree: 1,
        pageRank: 0.1,
        isEntryPoint: false,
        symbols: [],
        x: 0,
        y: 0
      }
    ],
    edges: [],
    symbolEdges: []
  };
}

describe("shared hygiene & quality audit rules", () => {
  it("classifies noise paths and noise modules consistently", () => {
    expect(isNoisePath("tests/test_orchestrator.py")).toBe(true);
    expect(isNoisePath("runs/2026/capture_entry.py")).toBe(true);
    expect(isNoisePath("traceperf/orchestrator.py")).toBe(false);
    expect(isNoiseModule("tests")).toBe(true);
    expect(isNoiseModule("runs")).toBe(true);
    expect(isNoiseModule("traceperf")).toBe(false);
  });

  it("flags outdated rule versions, missing codeExplanation, jargon, English CoT, raw Markdown, and false glob bridges", () => {
    const legacyReadStep: TourStep = {
      id: "s1",
      index: 13,
      timestamp: "",
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolSummary: "read_file traceperf/comparator.py",
      toolOutputPreview: "95: def _is_high_better(k):\n96:     return k in HIGH\n99: def _grade_one(a, b):\n100:     return 'PASS'\n",
      rawReasoning: "",
      targetFiles: ["traceperf/comparator.py"],
      primaryFile: "traceperf/comparator.py",
      focusRange: { startLine: 95, endLine: 214 },
      blastRadiusFiles: [],
      narrator: {
        source: "llm",
        status: "ready",
        title: "comparator.py：厘清compare评级与校验",
        why: "核实评级逻辑",
        whatFound: "_is_high_better 据 C（常量）令 delta>0 表变差，比率按 pp、其余经 hit 按 absMs/pct 判级；早退返 INCOMPLETE；并参考 ppr=1.35",
        discardedHypothesis: "Actually memory says comparator read; but likely verified.",
        nextStepUsage: "顺着本步线索，#15 转到 traceperf/constants.py（get_repo_overview）继续核对局部实现"
      }
    };
    const nextGlobStep: TourStep = {
      ...legacyReadStep,
      id: "s2",
      index: 14,
      actionKind: "glob",
      toolName: "get_repo_overview",
      primaryFile: "traceperf/constants.py"
    };

    const issues = auditNarratorNote(legacyReadStep.narrator, legacyReadStep, nextGlobStep, "zh");
    const codes = new Set(issues.map((i) => i.code));
    expect(codes.has("outdated_rule_version")).toBe(true);
    expect(codes.has("missing_code_explanation")).toBe(true);
    expect(codes.has("unexplained_jargon")).toBe(true);
    expect(codes.has("invalid_discarded_hypothesis")).toBe(true);
    expect(codes.has("false_glob_file_bridge")).toBe(true);
  });

  it("keeps heuristic read, glob-bridged, and summary steps free of high-severity quality violations", () => {
    const graph = makeGraph();
    const readImpact = generateHeuristicNarratorNote({
      task: "探索项目核心实现",
      stepIndex: 15,
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolSummary: "read_file traceperf/impact.py",
      toolOutputPreview: [
        '1: """Versioned, component-independent weighting of lifecycle frame phases for impact analysis."""',
        "24: def load_policy(path=None):",
        "25:     target = resolve_policy_path(path)",
        "26:     return json.loads(target.read_text())",
        "43: def classify_evidence(frames):",
        "44:     def pick(item):",
        "45:         return item.get('score', 0)",
        "46:     return evaluate_frames(frames, pick)"
      ].join("\n"),
      rawReasoning: "Now inspect impact.py (load_policy, classify_evidence).",
      targetFiles: ["traceperf/impact.py"],
      primaryFile: "traceperf/impact.py",
      focusRange: { startLine: 1, endLine: 120 },
      graph,
      language: "zh",
      nextStepContext: {
        stepIndex: 16,
        actionKind: "glob",
        toolName: "get_repo_overview",
        toolArgs: { module: "traceperf" },
        toolSummary: "get_repo_overview traceperf",
        primaryFile: undefined,
        usedSymbolsFromCurrentRange: [],
        referencedSymbolsOutsideRange: []
      }
    });

    expect(readImpact.ruleVersion).toBe(NARRATOR_RULE_VERSION);
    expect(readImpact.codeExplanation?.length).toBeGreaterThan(0);
    expect(readImpact.codeExplanation?.join("\n")).not.toContain("是当前片段的核心逻辑入口");
    expect(readImpact.codeExplanation?.join("\n")).not.toContain("Versioned, component-independent");
    expect(readImpact.nextStepUsage).toContain("模块「traceperf」");
    expect(readImpact.nextStepUsage).not.toContain("constants.py");

    const summaryNote = generateHeuristicNarratorNote({
      task: "探索项目核心实现",
      stepIndex: 21,
      phase: "plan",
      actionKind: "summary",
      toolSummary: "Assistant summary",
      rawReasoning: "Actually memory says comparator read; but likely verified.",
      assistantText: "## Repository exploration summary\n### Architecture map\n| Layer | Role |\n|---|---|\n| Entry | `traceperf.py` |",
      targetFiles: ["traceperf.py", "traceperf/impact.py", "tests/test_orchestrator.py"],
      graph,
      language: "zh"
    });

    expect(summaryNote.discardedHypothesis).toBeUndefined();
    expect(summaryNote.whatFound).not.toContain("|---|");
    expect(summaryNote.whatFound).not.toContain("## Repository");

    const summaryStep: TourStep = {
      id: "sum",
      index: 21,
      timestamp: "",
      phase: "plan",
      actionKind: "summary",
      toolSummary: "Assistant summary",
      rawReasoning: "Actually memory says comparator read; but likely verified.",
      assistantText: "## Repository exploration summary\n- **`metrics.aggregate_repeats(...)`** - Calls `impact.enrich_sample`",
      targetFiles: ["traceperf.py", "traceperf/impact.py"],
      blastRadiusFiles: [],
      narrator: summaryNote
    };
    const readStep: TourStep = {
      id: "r1",
      index: 15,
      timestamp: "",
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolSummary: "read_file traceperf/impact.py",
      toolOutputPreview: "24: def load_policy():\n25:     return resolve_policy_path()\n26:     return {}\n",
      rawReasoning: "",
      targetFiles: ["traceperf/impact.py"],
      primaryFile: "traceperf/impact.py",
      focusRange: { startLine: 1, endLine: 120 },
      blastRadiusFiles: [],
      narrator: readImpact
    };
    const globStep: TourStep = {
      id: "g1",
      index: 16,
      timestamp: "",
      phase: "search",
      actionKind: "glob",
      toolName: "get_repo_overview",
      toolArgs: { module: "traceperf" },
      toolSummary: "get_repo_overview traceperf",
      rawReasoning: "",
      targetFiles: ["traceperf/constants.py"],
      primaryFile: "traceperf/constants.py",
      blastRadiusFiles: [],
      narrator: generateHeuristicNarratorNote({
        task: "探索项目核心实现",
        stepIndex: 16,
        phase: "search",
        actionKind: "glob",
        toolName: "get_repo_overview",
        toolArgs: { module: "traceperf" },
        toolSummary: "get_repo_overview traceperf",
        rawReasoning: "",
        targetFiles: ["traceperf/constants.py"],
        primaryFile: "traceperf/constants.py",
        graph,
        language: "zh"
      })
    };

    expect(auditNarratorNote(readImpact, readStep, globStep, "zh").filter((i) => i.severity === "high")).toEqual([]);
    expect(auditNarratorNote(summaryNote, summaryStep, undefined, "zh").filter((i) => i.severity === "high")).toEqual([]);
  });

  it("excludes noise subGoals, prevents glob primaryFile hijack of phase titles, and avoids raw English Markdown in dossier.summary", () => {
    const graph = makeGraph();
    const steps: TourStep[] = [
      {
        id: "s0",
        index: 0,
        timestamp: "",
        phase: "search",
        actionKind: "glob",
        toolName: "list_files",
        toolArgs: { path: "traceperf" },
        toolSummary: "list_files traceperf",
        rawReasoning: "",
        targetFiles: ["traceperf/__init__.py", "traceperf/impact.py"],
        primaryFile: "traceperf/__init__.py",
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "清点 traceperf 目录结构",
          why: "确认内部模块分工",
          whatFound: "确认 traceperf 为内部库，入口在根目录 traceperf.py。"
        }
      },
      {
        id: "s1",
        index: 1,
        timestamp: "",
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        toolSummary: "read_file traceperf.py",
        toolOutputPreview: "93: def cmd_skill():\n94:     from traceperf.orchestrator import Orchestrator\n95:     return Orchestrator()\n",
        rawReasoning: "",
        targetFiles: ["traceperf.py"],
        primaryFile: "traceperf.py",
        focusRange: { startLine: 1, endLine: 120 },
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "核对 traceperf.py CLI 入口",
          why: "确认统一入口如何委派编排层",
          whatFound: "traceperf.py 负责命令行解析，在 cmd_skill 中导入 Orchestrator 执行编排。",
          codeExplanation: ["L93–L95（cmd_skill 委派编排）：延迟导入 Orchestrator 并启动执行流程。"]
        }
      },
      {
        id: "s2",
        index: 2,
        timestamp: "",
        phase: "search",
        actionKind: "grep",
        toolName: "pack_context",
        toolSummary: "pack_context",
        rawReasoning: "",
        targetFiles: ["runs/old/capture_entry.py", "tests/test_orchestrator.py", "traceperf/impact.py"],
        primaryFile: "traceperf/impact.py",
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "锁定 impact.py 并排除测试与历史产物",
          why: "按关键词召回核心实现",
          whatFound: "锁定 traceperf/impact.py 为体验影响评估核心，排除 runs/ 与 tests/ 文件。",
          discardedHypothesis: "排除了 runs/old/capture_entry.py 与 tests/test_orchestrator.py，均为外围噪音。"
        }
      },
      {
        id: "s3",
        index: 3,
        timestamp: "",
        phase: "plan",
        actionKind: "summary",
        toolSummary: "Assistant summary",
        rawReasoning: "Actually memory says comparator read; but likely verified.",
        assistantText: "## Repository exploration summary\n- **`metrics.aggregate_repeats(samples)`** - Calls `impact.enrich_sample`",
        targetFiles: ["traceperf.py", "traceperf/impact.py"],
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "汇总 traceperf 核心调用链",
          why: "收束前面探索的入口与核心模块结论",
          whatFound: "完整串起 traceperf.py 入口经编排层到 impact.py 评估的端到端主干。"
        }
      }
    ];

    const dossier = generateHeuristicSessionDossier({
      session: { task: "探索一下这个项目是干什么的", steps },
      graph,
      language: "zh"
    });

    expect(dossier.ruleVersion).toBe(DOSSIER_RULE_VERSION);
    expect(dossier.subGoals?.some((g) => g.id === "goal:runs" || g.id === "goal:tests")).toBe(false);
    expect(dossier.summary).not.toContain("metrics.aggregate_repeats");
    expect(dossier.summary).not.toContain("Calls");
    expect(dossier.phases.some((p) => p.title.includes("__init__.py"))).toBe(false);

    const dossierIssues = auditDossierQuality(dossier, steps, "zh");
    expect(dossierIssues.filter((i) => i.severity === "high")).toEqual([]);

    const fullAudit = auditSessionQuality({ steps, dossier } as Pick<TourSession, "steps" | "dossier">, "zh");
    expect(fullAudit.passed).toBe(true);
    expect(fullAudit.highCount).toBe(0);
  });

  it("auto-repairs LLM notes that violate quality rules (missing codeExplanation / unexplained jargon)", async () => {
    let calls = 0;
    const config: NarratorLlmConfig = {
      source: "manual",
      apiKey: "",
      enabled: true,
      baseUrl: "http://mock",
      model: "mock-model",
      language: "zh",
      customTransport: async () => {
        calls += 1;
        const usage = { promptTokens: 10, cachedTokens: 0, completionTokens: 10, reasoningTokens: 0 };
        if (calls === 1) {
          return {
            usage,
            latencyMs: 5,
            text: JSON.stringify({
              title: "comparator.py 核对评级",
              transitionLabel: "核对评级",
              why: "承接上一步核对对比器实现。",
              whatFound: "按 pp 和 absMs/pct 判级并早退返 INCOMPLETE，算主 Δ。",
              codeExplanation: [],
              nextStepUsage: "继续往后读 compare 收尾。"
            })
          };
        }
        return {
          usage,
          latencyMs: 5,
          text: JSON.stringify({
            title: "comparator.py 核对单指标评级与有效性检查",
            transitionLabel: "核对评级",
            why: "承接上一步的多轮聚合结果，核对对比器如何判定两个版本的性能是否退化。",
            whatFound: "compare（L132）先拦截缺失配对或无效样本并返回 INCOMPLETE（样本不全，无法对比）；单指标评级按 pp（百分点）或绝对毫秒差（absMs）与百分比变化（pct）综合判定。",
            codeExplanation: [
              "L95–L129（方向判定与单指标评级）：先查常量方向表确认数值变大是变好还是变差，再按百分点（pp）、绝对毫秒差（absMs）和百分比变化（pct）给出单指标等级。",
              "L132–L179（配对校验与结果组装）：compare 先检查两组样本是否齐全有效，不完整则直接返回 INCOMPLETE（样本不全），否则逐指标汇总对比明细。"
            ],
            nextStepUsage: "本步读至 L214 截断，下一步续读 compare 后半段以确认总等级汇总。"
          })
        };
      }
    };

    const note: NarratorNote = await generateLlmNarratorNote(
      {
        task: "探索项目核心实现",
        stepIndex: 13,
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        toolSummary: "read_file traceperf/comparator.py",
        toolOutputPreview: "95: def _is_high_better(k):\n99: def _grade_one(a, b):\n132: def compare(a, b):\n159:     return 'INCOMPLETE'\n",
        rawReasoning: "Read comparator.py L95-214",
        targetFiles: ["traceperf/comparator.py"],
        primaryFile: "traceperf/comparator.py",
        focusRange: { startLine: 95, endLine: 214 },
        language: "zh"
      },
      config
    );

    expect(calls).toBe(2);
    expect(note.source).toBe("llm");
    expect(note.ruleVersion).toBe(NARRATOR_RULE_VERSION);
    expect(note.codeExplanation?.length).toBe(2);
    const audit = auditNarratorNote(
      note,
      {
        index: 13,
        actionKind: "read",
        toolName: "read_file",
        primaryFile: "traceperf/comparator.py",
        focusRange: { startLine: 95, endLine: 214 },
        toolOutputPreview: "95: def _is_high_better(k):\n99: def _grade_one(a, b):\n132: def compare(a, b):\n159:     return 'INCOMPLETE'\n"
      },
      undefined,
      "zh"
    );
    expect(audit.filter((i) => i.severity === "high")).toEqual([]);
  });

  it("fixes mechanical jargon/ppr/meta-discarded deterministically WITHOUT triggering a slow second LLM repair turn", async () => {
    let calls = 0;
    const partialPatches: Array<Record<string, unknown>> = [];
    const config: NarratorLlmConfig = {
      source: "manual",
      apiKey: "",
      enabled: true,
      baseUrl: "http://mock",
      model: "mock-model",
      language: "zh",
      customTransport: async (_msgs, _signal, onDelta) => {
        calls += 1;
        const json = JSON.stringify({
          title: "锁定 metrics.py 帧指标入口",
          transitionLabel: "排噪定干",
          why: "承接上一步排噪，定位核心帧指标计算模块。",
          whatFound: "锁定 traceperf/metrics.py（ppr=1.35）作为核心模块，按 pp 和 absMs/pct 对比并早退返 INCOMPLETE，算主 Δ。",
          codeExplanation: [
            "L132–L160（比较入口）：对比两版帧耗时指标并处理样本校验。"
          ],
          discardedHypothesis: "Actually memory says comparator read; but likely verified.",
          nextStepUsage: "下一步 #15 继续核对 comparator.py 实现。"
        });
        onDelta?.(json.slice(0, 60));
        onDelta?.(json.slice(60));
        return {
          usage: { promptTokens: 20, cachedTokens: 0, completionTokens: 20, reasoningTokens: 0 },
          latencyMs: 8,
          text: json
        };
      }
    };

    const note = await generateLlmNarratorNote(
      {
        task: "探索项目核心实现",
        stepIndex: 12,
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        toolSummary: "read_file traceperf/metrics.py",
        toolOutputPreview: "132: def compare(a, b):\n133:     return a\n134: pass\n",
        rawReasoning: "",
        targetFiles: ["traceperf/metrics.py"],
        primaryFile: "traceperf/metrics.py",
        focusRange: { startLine: 132, endLine: 160 },
        language: "zh",
        nextStepContext: {
          stepIndex: 13,
          actionKind: "read",
          toolName: "read_file",
          toolSummary: "read_file traceperf/comparator.py",
          primaryFile: "traceperf/comparator.py",
          usedSymbolsFromCurrentRange: [],
          referencedSymbolsOutsideRange: []
        }
      },
      config,
      undefined,
      (patch) => partialPatches.push(patch as Record<string, unknown>)
    );

    // Deterministic sanitizer fixed ppr/jargon/meta-discarded/off-by-one #15->#14 in 0.1ms => 1 call only!
    expect(calls).toBe(1);
    expect(partialPatches.length).toBeGreaterThan(0);
    expect(note.discardedHypothesis).toBeUndefined();
    expect(note.whatFound).not.toContain("ppr=1.35");
    expect(note.whatFound).not.toContain("算主 Δ");
    expect(note.whatFound).toContain("百分点");
    expect(note.whatFound).toContain("样本不全");
    expect(note.nextStepUsage).toContain("#14");
  });

  it("extracts progressive partial fields cleanly from incomplete streaming JSON", () => {
    const partial = extractPartialNarratorFields(
      '```json\n{"title":"精读 orchestrator.py","why":"前面已排除 tests/ 替身，现在看主流程","whatFound":"核心入口位于 L182 的 run'
    );
    expect(partial?.title).toBe("精读 orchestrator.py");
    expect(partial?.why).toContain("排除 tests/");
    expect(partial?.whatFound).toContain("run");

    const sanitized = sanitizeNarratorNoteDeterministic(
      {
        source: "llm",
        status: "ready",
        ruleVersion: NARRATOR_RULE_VERSION,
        title: "测试",
        why: "测试",
        whatFound: "按依赖图召回（ppr=0.82）并串联落盘"
      },
      { index: 0, actionKind: "grep" },
      undefined,
      "zh"
    );
    expect(sanitized.whatFound).toContain("图谱相关度靠前");
    expect(sanitized.whatFound).toContain("串联汇总并保存结果");
  });

  it("packs multiple contiguous steps into one batch LLM call with per-step grounding and hygiene checks", async () => {
    let calls = 0;
    const config: NarratorLlmConfig = {
      source: "manual",
      apiKey: "",
      enabled: true,
      baseUrl: "http://mock",
      model: "mock-model",
      language: "zh",
      customTransport: async () => {
        calls += 1;
        return {
          usage: { promptTokens: 50, cachedTokens: 0, completionTokens: 60, reasoningTokens: 0 },
          latencyMs: 12,
          text: JSON.stringify({
            notes: [
              {
                stepNumber: 1,
                title: "盘点全仓锁定 traceperf 核心包",
                transitionLabel: "全局摸底",
                why: "先看模块全景避免误入外围目录。",
                whatFound: "识别出核心源码在 traceperf/ 与根目录 traceperf.py，排除 runs/ 与 tests/。",
                codeExplanation: [],
                nextStepUsage: "随后在 #2 展开目录定位具体入口文件。"
              },
              {
                stepNumber: 2,
                title: "扫描目录定位 traceperf.py 入口",
                transitionLabel: "定位入口",
                why: "承接 #1 的模块全景，查看具体文件分布。",
                whatFound: "核实根目录 traceperf.py 与核心包结构，排除外围脚本。",
                codeExplanation: [],
                nextStepUsage: "下一步 #3 读取核心包初始化文件。"
              }
            ]
          })
        };
      }
    };

    const batch = await generateLlmNarratorNoteBatch(
      [
        {
          task: "探索项目",
          stepIndex: 0,
          phase: "search",
          actionKind: "glob",
          toolName: "get_repo_overview",
          toolSummary: "get_repo_overview",
          rawReasoning: "",
          targetFiles: ["traceperf.py"],
          language: "zh"
        },
        {
          task: "探索项目",
          stepIndex: 1,
          phase: "search",
          actionKind: "glob",
          toolName: "list_files",
          toolSummary: "list_files",
          rawReasoning: "",
          targetFiles: ["traceperf.py"],
          language: "zh"
        }
      ],
      config
    );

    expect(calls).toBe(1);
    expect(batch.size).toBe(2);
    expect(batch.get(0)?.source).toBe("llm");
    expect(batch.get(1)?.source).toBe("llm");
    expect(batch.get(0)?.ruleVersion).toBe(NARRATOR_RULE_VERSION);
    expect(batch.get(1)?.title).toContain("traceperf.py");
  });

  it("filters Actor reads of historical conversations/session JSONs while keeping repo code & cross-turn re-reads", () => {
    expect(isHistoryConversationPath("/Users/alice/.claude/projects/repo/abc.jsonl")).toBe(true);
    expect(isHistoryConversationPath("C:\\Users\\alice\\.thought-tour\\sessions\\s1.json")).toBe(true);
    expect(isHistoryConversationPath("logs/transcript_full.jsonl")).toBe(true);
    expect(isHistoryConversationPath("chat_history_2026.json")).toBe(true);
    expect(isHistoryConversationPath("packages/trace-ingest/src/conversation-import.ts")).toBe(false);
    expect(isHistoryConversationPath("package.json")).toBe(false);

    const makeBaseStep = (overrides: Partial<TourStep>): TourStep => ({
      id: "st",
      index: 0,
      timestamp: "2026-12-09T00:00:00Z",
      phase: "read",
      actionKind: "read",
      toolName: "read_file",
      toolSummary: "read_file",
      rawReasoning: "",
      targetFiles: [],
      blastRadiusFiles: [],
      narrator: { source: "heuristic", status: "ready", title: "step", why: "", whatFound: "" },
      ...overrides
    });

    const historyRead = makeBaseStep({
      id: "h1",
      toolArgs: { file_path: "/home/u/.claude/projects/demo/session.jsonl" },
      toolSummary: "read_file /home/u/.claude/projects/demo/session.jsonl"
    });
    const historyJsonPayloadRead = makeBaseStep({
      id: "h2",
      toolArgs: { file_path: "/tmp/exported_prev.json" },
      toolSummary: "read_file /tmp/exported_prev.json",
      toolOutputPreview: '{"title":"Prev","actorMessages":[{"role":"user","content":"hi"},{"role":"assistant","content":"ok"}]}'
    });
    const historyBashRead = makeBaseStep({
      id: "h3",
      phase: "command",
      actionKind: "bash",
      toolName: "run_command",
      toolArgs: { command: "Get-Content C:\\logs\\transcript.jsonl" },
      toolSummary: "run_command Get-Content C:\\logs\\transcript.jsonl"
    });
    const repoJsonRead = makeBaseStep({
      id: "c0",
      turnIndex: 1,
      turnPrompt: "第一轮分析入口",
      primaryFile: "package.json",
      targetFiles: ["package.json"],
      toolArgs: { path: "package.json" },
      toolSummary: "read_file package.json",
      toolOutputPreview: '{"name":"traceperf","version":"1.0.0"}'
    });
    const turn1Read = makeBaseStep({
      id: "c1",
      turnIndex: 1,
      turnPrompt: "第一轮分析入口",
      primaryFile: "traceperf.py",
      targetFiles: ["traceperf.py"],
      focusRange: { startLine: 1, endLine: 40 },
      toolArgs: { path: "traceperf.py", startLine: 1, endLine: 40 },
      toolSummary: "read_file traceperf.py",
      toolOutputPreview: "1: def main():\n2:     pass\n"
    });
    const turn2SameFileRead = makeBaseStep({
      id: "c2",
      turnIndex: 2,
      turnPrompt: "第二轮检查退出码",
      primaryFile: "traceperf.py",
      targetFiles: ["traceperf.py"],
      focusRange: { startLine: 1, endLine: 40 },
      toolArgs: { path: "traceperf.py", startLine: 1, endLine: 40 },
      toolSummary: "read_file traceperf.py",
      toolOutputPreview: "1: def main():\n2:     pass\n"
    });

    expect(isHistoryConversationStep(historyRead).matched).toBe(true);
    expect(isHistoryConversationStep(historyJsonPayloadRead).matched).toBe(true);
    expect(isHistoryConversationStep(historyBashRead).matched).toBe(true);
    expect(isHistoryConversationStep(repoJsonRead).matched).toBe(false);

    const pruned = pruneNoiseSteps([
      historyRead,
      repoJsonRead,
      turn1Read,
      historyJsonPayloadRead,
      historyBashRead,
      turn2SameFileRead
    ]);
    expect(pruned.removedCount).toBe(3);
    expect(pruned.removedByReason["history-context"]).toBe(3);
    expect(pruned.steps.map((s) => s.id)).toEqual(["c0", "c1", "c2"]);
  });

  it("splits dossier phases cleanly at conversation turn boundaries and audits mixed-turn phases", () => {
    const graph = makeGraph();
    const steps: TourStep[] = [
      {
        id: "t1-0",
        index: 0,
        turnIndex: 1,
        turnPrompt: "第一轮梳理入口",
        timestamp: "2026-12-09T00:00:00Z",
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        toolSummary: "read_file traceperf.py",
        rawReasoning: "",
        targetFiles: ["traceperf.py"],
        primaryFile: "traceperf.py",
        focusRange: { startLine: 1, endLine: 40 },
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "核对入口",
          why: "从 CLI 入口切入。",
          whatFound: "定位入口路由。",
          codeExplanation: ["L1–40：定义 CLI 入口。"]
        }
      },
      {
        id: "t2-1",
        index: 1,
        turnIndex: 2,
        turnPrompt: "第二轮排查归因逻辑",
        timestamp: "2026-12-09T00:05:00Z",
        phase: "read",
        actionKind: "read",
        toolName: "read_file",
        toolSummary: "read_file traceperf/impact.py",
        rawReasoning: "",
        targetFiles: ["traceperf/impact.py"],
        primaryFile: "traceperf/impact.py",
        focusRange: { startLine: 1, endLine: 60 },
        blastRadiusFiles: [],
        narrator: {
          source: "llm",
          status: "ready",
          ruleVersion: NARRATOR_RULE_VERSION,
          title: "排查影响归因",
          why: "第 2 轮新对话排查归因逻辑。",
          whatFound: "核对影响归因策略。",
          codeExplanation: ["L1–60：加载归因策略。"]
        }
      }
    ];

    const dossier = generateHeuristicSessionDossier({
      session: { task: "第一轮梳理入口", steps },
      graph,
      language: "zh"
    });
    expect(dossier.phases).toHaveLength(2);
    expect(dossier.phases[0]).toMatchObject({ startStep: 0, endStep: 0, turnIndex: 1 });
    expect(dossier.phases[1]).toMatchObject({ startStep: 1, endStep: 1, turnIndex: 2 });
    expect(auditDossierQuality(dossier, steps, "zh").filter((i) => i.severity === "high")).toEqual([]);

    const mixedDossier = {
      ...dossier,
      phases: [{ title: "混合阶段", startStep: 0, endStep: 1, summary: "跨轮混合" }]
    };
    expect(auditDossierQuality(mixedDossier, steps, "zh").some((i) => i.code === "mixed_turn_phase")).toBe(true);
  });
});
