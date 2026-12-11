import type {
  NarratorNote,
  NarratorPartialPatch,
  SessionDossier,
  TourSession,
  TourStep
} from "./types.js";

/**
 * Single source of truth for narrative & dossier quality rules.
 * Increment whenever prompt / walkthrough / hygiene rules change materially
 * so stale cached LLM notes and dossiers are automatically refreshed on load.
 */
export const NARRATOR_RULE_VERSION = 3;

export const DOSSIER_RULE_VERSION = 3;

export const SECRET_PATH_SEGMENT_RE =
  /^(?:\.(?:git|dsh|thought-tour|claude|codex|gemini|ssh|aws|gnupg|npmrc|netrc)|\.env.*|\.?credentials.*|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|key|p12|pfx))$/is;

export function isSecretPathSegment(segment: string): boolean {
  return SECRET_PATH_SEGMENT_RE.test(segment.replace(/[. ]+$/, ""));
}

export function hasSecretPathSegment(path: string): boolean {
  return path.split(/[\\/]/).some(isSecretPathSegment);
}

/**
 * Canonical non-production / noise path matcher shared across trace-ingest,
 * narrator, dossier, server, and web exploration graph.
 */
export const NOISE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|specs?|runs|scripts|fixtures|examples|artifacts|mocks?|bench|benchmarks|tmp|temp|build|dist|out|cache)\/|^(?:tests?|runs|tmp|temp)\/|(?:^|\/)(?:test_[^/]+|[^/]+(?:_test|\.test|\.spec)\.[^/]+)$/i;

export const NOISE_MODULE_RE =
  /^(?:tests?|__tests__|specs?|runs|scripts|fixtures|examples|artifacts|mocks?|bench|benchmarks|tmp|temp|build|dist|out|cache)(?:\/|$)/i;

export function isNoisePath(filePath: string | undefined | null): boolean {
  if (!filePath) return false;
  return NOISE_PATH_RE.test(filePath.replace(/\\/g, "/").trim());
}

export function isNoiseModule(moduleId: string | undefined | null): boolean {
  if (!moduleId) return false;
  return NOISE_MODULE_RE.test(moduleId.replace(/\\/g, "/").trim());
}

/**
 * Canonical matcher for historical conversation logs, transcripts, and exported
 * chat/session JSON files. The working model (Actor) may read these to resume
 * prior context, but the dissector/narrator pipeline MUST filter those reads out
 * of code-architecture analysis.
 */
export const HISTORY_CONVERSATION_PATH_RE =
  /(?:^|\/)\.(?:claude|codex|dsh|gemini|thought-tour|antigravity|t3|cursor)\/(?:projects|sessions|chats|logs|brain|conversations|history|userdata)\/|(?:^|\/)\.system_generated\/logs\/|(?:^|\/)(?:transcript(?:_full|_compact)?\.jsonl?(?:\.zstd)?|rollout-[^/]+\.jsonl|session(?:\.v\d+)?\.jsonl(?:\.zstd)?)$|(?:^|\/)(?:(?:chat|session|agent|model|ai|llm|export(?:ed)?|saved|prev(?:ious)?|prior|old|history)[_-]?)?(?:conversation|conversations|chat[_-]?history|dialog(?:ue)?|session[_-]?history|prompt[_-]?history|transcript)[a-z0-9_.-]*\.(?:json|jsonl|md|txt)$/i;

const HISTORY_JSON_EXT_RE = /\.(?:json|jsonl)(?:\.zstd)?$/i;
const SHELL_MUTATION_OR_BUILD_RE =
  /(?:>>?|(?:\b(?:rm|del|mv|move|cp|copy|git|pnpm|npm|yarn|bun|pytest|vitest|jest|tsc|cargo|go\s+test|mkdir|touch|Set-Content|Out-File|Add-Content|Remove-Item)\b))/i;
const SHELL_READ_HINT_RE =
  /\b(?:cat|head|tail|less|more|sed|awk|jq|rg|grep|findstr|Select-String|Get-Content|type|python3?|node)\b/i;

export function isHistoryConversationPath(filePath: string | undefined | null): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, "/").trim().replace(/^["']|["']$/g, "");
  if (!normalized) return false;
  return HISTORY_CONVERSATION_PATH_RE.test(normalized);
}

/** Detect JSON/JSONL conversation log payloads (chat messages, ThoughtTour sessions, agent logs). */
export function isHistoryConversationPayload(preview: string | undefined | null): boolean {
  if (!preview || preview.length < 30) return false;
  const sample = preview.slice(0, 4000);
  if (/"actorMessages"\s*:\s*\[|"narratorMessages"\s*:\s*\[|"filteredNoiseSteps"\s*:\s*\[/.test(sample)) {
    return true;
  }
  if (/"mapping"\s*:\s*\{[\s\S]{0,600}"author"\s*:\s*\{/.test(sample)) {
    return true;
  }
  const hasRoleMsg = /"role"\s*:\s*"(?:user|assistant|system|model)"/.test(sample);
  const hasContentField = /"(?:content|parts|text|message)"\s*:/.test(sample);
  const hasAgentEvent =
    /"type"\s*:\s*"(?:user|assistant|user\/message|assistant\/message|response_item|event_msg|tool_use|tool_result|function_call)"/.test(sample);
  const hasTurnMeta = /"(?:sessionId|conversationId|tool_use_id|toolCallId|rawReasoning|thinking|reasoning_content|messages)"\s*:/.test(sample);
  if (hasRoleMsg && hasContentField && (hasTurnMeta || /"role"\s*:\s*"assistant"/.test(sample) || /"role"\s*:\s*"user"/.test(sample))) {
    const roleMatches = sample.match(/"role"\s*:\s*"(?:user|assistant|system|model)"/g)?.length ?? 0;
    if (roleMatches >= 2 || hasTurnMeta || hasAgentEvent) return true;
  }
  if (hasAgentEvent && (hasContentField || hasTurnMeta)) {
    return true;
  }
  return false;
}

function collectRawStepPathCandidates(
  step: Pick<TourStep, "primaryFile" | "targetFiles" | "toolArgs" | "toolSummary">
): string[] {
  const out: string[] = [];
  if (step.primaryFile) out.push(step.primaryFile);
  for (const f of step.targetFiles ?? []) {
    if (f) out.push(f);
  }
  const args = step.toolArgs;
  if (args && typeof args === "object") {
    for (const key of [
      "path",
      "Path",
      "file",
      "filePath",
      "file_path",
      "filename",
      "target_file",
      "directory",
      "dir_path",
      "target_dir",
      "cwd",
      "pattern",
      "glob"
    ]) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) out.push(val.trim());
    }
    const multi = args.paths;
    if (Array.isArray(multi)) {
      for (const item of multi) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
      }
    }
  }
  // Extract path-like tokens from toolSummary as fallback when toolArgs is absent.
  if (step.toolSummary) {
    for (const m of step.toolSummary.matchAll(/(?:[A-Za-z]:[\\/]|\/|~\/|\.\.?\/)?[^\s"'`<>|]+\.(?:jsonl?|md|txt|zstd)\b/gi)) {
      out.push(m[0]);
    }
  }
  return out;
}

const INJECTED_USER_PROMPT_PATTERNS = [
  /^(?:Background\s+)?subagent\s+[0-9a-f-]{8,}\s+reported:/i,
  /^<system-reminder>/i,
  /^<task-notification>/i,
  /^<local-command-caveat>/i,
  /^<command-name>/i,
  /^<SYSTEM_MESSAGE>/i,
  /^<CONTEXT_SUMMARY>/i,
  /^\[System Notice\]/i,
  /^\[Notice\]\s+All your subagents/i,
  /^Base directory for this skill:/i,
  /^This session is being continued from a previous conversation/i
];

/**
 * Canonical detector for system-injected pseudo-user messages (e.g. DSH spliced
 * subagent reports, `<system-reminder>`, Claude/Codex boilerplate) that MUST NOT
 * increment `turnIndex` or create fake conversation turn boundaries.
 */
export function isInjectedUserPrompt(text: string | undefined | null): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  return INJECTED_USER_PROMPT_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Determine whether an Actor step is merely loading/inspecting a historical conversation
 * or conversation JSON/JSONL file (rather than exploring repository source code).
 */
export function isHistoryConversationStep(
  step: Pick<
    TourStep,
    "actionKind" | "toolName" | "toolArgs" | "toolSummary" | "toolOutputPreview" | "primaryFile" | "targetFiles"
  >
): { matched: boolean; detail: string } {
  if (
    step.actionKind === "edit" ||
    step.actionKind === "write" ||
    step.actionKind === "summary" ||
    step.actionKind === "delegate"
  ) {
    return { matched: false, detail: "" };
  }

  const pathCandidates = collectRawStepPathCandidates(step);
  const matchedHistoryPath = pathCandidates.find((p) => isHistoryConversationPath(p));

  if (step.actionKind === "bash") {
    const cmdRaw =
      (typeof step.toolArgs?.command === "string" ? step.toolArgs.command : undefined) ??
      (typeof step.toolArgs?.cmd === "string" ? step.toolArgs.cmd : undefined) ??
      (typeof step.toolArgs?.CommandLine === "string" ? step.toolArgs.CommandLine : undefined) ??
      step.toolSummary ??
      "";
    if (!cmdRaw || SHELL_MUTATION_OR_BUILD_RE.test(cmdRaw)) {
      return { matched: false, detail: "" };
    }
    const normalizedCmd = cmdRaw.replace(/\\/g, "/");
    const cmdTokens = normalizedCmd.match(/(?:[A-Za-z]:\/|\/|~\/|\.\.?\/)?[^\s"'`<>|;]+/g) ?? [];
    const cmdHistoryPath = cmdTokens.find((t) => isHistoryConversationPath(t));
    if (cmdHistoryPath && (SHELL_READ_HINT_RE.test(cmdRaw) || HISTORY_JSON_EXT_RE.test(cmdHistoryPath))) {
      return {
        matched: true,
        detail: `过滤干活模型读取历史对话命令：${cmdHistoryPath.slice(-90)}`
      };
    }
    const cmdJsonToken = cmdTokens.find((t) => HISTORY_JSON_EXT_RE.test(t));
    if (
      cmdJsonToken &&
      SHELL_READ_HINT_RE.test(cmdRaw) &&
      isHistoryConversationPayload(step.toolOutputPreview)
    ) {
      return {
        matched: true,
        detail: `过滤干活模型读取历史对话 JSON：${cmdJsonToken.slice(-90)}`
      };
    }
    return { matched: false, detail: "" };
  }

  if (matchedHistoryPath) {
    return {
      matched: true,
      detail: `过滤干活模型读取历史对话上下文：${matchedHistoryPath.replace(/\\/g, "/").slice(-90)}`
    };
  }

  // Generic JSON/JSONL read whose content is clearly a serialized chat/session log.
  if (step.actionKind === "read" || step.actionKind === "grep") {
    const jsonPath = pathCandidates.find((p) => HISTORY_JSON_EXT_RE.test(p));
    if (jsonPath && isHistoryConversationPayload(step.toolOutputPreview)) {
      return {
        matched: true,
        detail: `过滤干活模型读取历史对话 JSON：${jsonPath.replace(/\\/g, "/").slice(-90)}`
      };
    }
  }

  return { matched: false, detail: "" };
}

/** Strip harness/system wrappers from user prompts and produce a concise single-line turn label. */
export function compactTurnPrompt(raw: string | undefined | null, maxLen = 180): string {
  if (!raw) return "";
  let cleaned = raw
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, " ")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ");
  const userReq = /<user_request>([\s\S]*?)<\/user_request>/i.exec(cleaned);
  if (userReq?.[1]?.trim()) {
    cleaned = userReq[1];
  }
  cleaned = cleaned
    .replace(/<\/?user_request>/gi, " ")
    .replace(/\[Attached image[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export const META_REASONING_RE =
  /(?:working memory checkpoint|the task is vague|system-style instruction|user'?s message is|user'?s prompt is|do not repeat this exact query|loop guard|read-only tools|cached identical|avoid repeating errors|folded \d+ earlier items|no explicit user question|produce a summary of architecture|\bmemory\s+(?:says|shows|notes|mentions)\b|\blikely\s+verified\b|\bwe have \d+ steps? remaining\b|\bno concrete task text\b|\bneed to converge on a structured final answer\b)/i;

export const META_DISCARDED_ONLY_RE =
  /(?:只读探索|只读梳理|代码修复|改动方案|提交代码|不转向代码改动|无明确用户问题|working memory checkpoint|the task is vague|read-only tools|system-style instruction|\bmemory\s+(?:says|shows|notes|mentions)\b|\blikely\s+verified\b)/i;

export const REAL_CODE_EVIDENCE_RE =
  /(?:[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}\b|(?:tests?|runs|scripts|fixtures|examples|artifacts|tmp|mocks?)\/|\b[A-Z][a-z]+[A-Z][A-Za-z0-9_]*\b|\b_[A-Za-z][A-Za-z0-9_]{2,}\b|\b[a-z]+_[a-z][a-z0-9_]*\b)/;

/** English CoT / internal meta chatter that must never leak into Chinese step cards. */
export const ENGLISH_COT_LEAK_RE =
  /(?:working memory checkpoint|the task is vague|system-style instruction|user'?s (?:message|prompt) is|\bactually\s+memory\s+says\b|\blikely\s+verified\b|\bwe have \d+ steps? remaining\b|\blet(?:'s| me)\s+(?:look at|check|see|read|inspect|do parallel calls|explore)\b|\bno explicit (?:user|concrete) question\b|\bdo not repeat this exact query\b|\[Loop Guard:)/i;

/** Raw unformatted Markdown tables / section headers dumped verbatim into prose fields. */
export const RAW_MARKDOWN_DUMP_RE =
  /(?:\|\s*:?-{2,}:?\s*\||(?:^|\s)##{1,3}\s+[A-Za-z0-9\u4e00-\u9fff]|-\s+\*\*`[^`]+`\*\*)/;

export function hasChineseText(text: string | undefined | null): boolean {
  if (!text) return false;
  return /[\u4e00-\u9fff].*[\u4e00-\u9fff]/.test(text);
}

/**
 * Detect non-technical meta-prompt boilerplate or raw English CoT
 * masquerading as a discarded code hypothesis.
 */
export function isInvalidDiscardedHypothesis(
  text: string | undefined | null,
  language: "zh" | "en" = "zh"
): boolean {
  const clean = text?.trim();
  if (!clean) return true;
  if (ENGLISH_COT_LEAK_RE.test(clean)) return true;
  if (language !== "en" && !hasChineseText(clean)) return true;
  if (META_DISCARDED_ONLY_RE.test(clean) && !REAL_CODE_EVIDENCE_RE.test(clean)) {
    return true;
  }
  return false;
}

export type QualityIssueCode =
  | "outdated_rule_version"
  | "missing_code_explanation"
  | "boilerplate_code_explanation"
  | "english_cot_leak"
  | "raw_markdown_dump"
  | "unexplained_jargon"
  | "false_glob_file_bridge"
  | "invalid_discarded_hypothesis"
  | "stale_step_citation"
  | "noise_subgoal"
  | "noise_phase_title"
  | "raw_markdown_dossier_summary"
  | "duplicate_phase_title"
  | "english_cot_in_dossier"
  | "mixed_turn_phase";

export interface QualityAuditIssue {
  code: QualityIssueCode;
  severity: "high" | "medium";
  field: string;
  stepIndex?: number;
  message: string;
  suggestion: string;
}

interface JargonRule {
  pattern: RegExp;
  explainedBy?: RegExp;
  label: string;
  suggestion: string;
}

const ZH_JARGON_RULES: readonly JargonRule[] = [
  {
    pattern: /算主\s*[Δ∆]|(?<![A-Za-z])主\s*[Δ∆]/,
    label: "「主 Δ / 算主 Δ」",
    suggestion: "改写为「计算主要性能差值/变化量」"
  },
  {
    pattern: /(?:串联落盘|按需挂载|末段涵盖|截窗滤空|降级体|启算阶段|早退返)/,
    label: "电报缩写黑话（串联落盘/按需挂载/末段涵盖/截窗滤空/降级体/启算阶段/早退返）",
    suggestion: "用通俗完整的中文动作描述替代压缩黑话"
  },
  {
    pattern: /(?<![A-Za-z_])ppr\s*=\s*\d+(?:\.\d+)?/i,
    explainedBy: /(?:图谱相关度|相关度得分|排序分|PageRank)/i,
    label: "裸内部算法分值 `ppr=...`",
    suggestion: "改用白话表述（如「图谱相关度得分」或「按依赖图排序靠前」）"
  },
  {
    pattern: /(?:按|以|差值)\s*pp\b/i,
    explainedBy: /百分点/,
    label: "未解释缩写 `pp`",
    suggestion: "首次出现时标注 `pp（百分点）`"
  },
  {
    pattern: /\babsMs\s*\/\s*pct\b/i,
    explainedBy: /(?:绝对|毫秒|百分比)/,
    label: "未解释缩写 `absMs/pct`",
    suggestion: "首次出现时说明为「绝对毫秒差（absMs）与百分比变化（pct）」"
  },
  {
    pattern: /(?:返|返回|判)\s*INCOMPLETE\b/,
    explainedBy: /(?:样本不全|数据不全|不完整|无法对比|未完成)/,
    label: "未解释状态码 `INCOMPLETE`",
    suggestion: "首次出现时补充白话含义，如 `INCOMPLETE（样本不全，无法完成对比）`"
  },
  {
    pattern: /(?<!\S)据\s+C（/,
    label: "过度压缩表述「据 C（...）」",
    suggestion: "写清楚常量模块名，如「按常量模块 traceperf.constants 的方向表」"
  }
];

function countCodeLines(preview: string | undefined): number {
  if (!preview) return 0;
  return preview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("[Loop Guard:") && !line.startsWith("// Symbol:"))
    .length;
}

/**
 * Audit a single step's NarratorNote against unified readability, hygiene,
 * grounding-citation, and rule-version gates.
 */
export function auditNarratorNote(
  note: NarratorNote,
  step: Pick<TourStep, "index" | "actionKind" | "toolName" | "primaryFile" | "focusRange" | "toolOutputPreview"> & {
    editDiff?: TourStep["editDiff"];
    toolArgs?: TourStep["toolArgs"];
  },
  nextStep?: Pick<TourStep, "index" | "actionKind" | "toolName" | "primaryFile">,
  language: "zh" | "en" = "zh"
): QualityAuditIssue[] {
  const issues: QualityAuditIssue[] = [];
  const stepNo = step.index + 1;
  const fullText = [
    note.title,
    note.why,
    note.whatFound,
    ...(note.codeExplanation ?? []),
    note.nextStepUsage,
    note.discardedHypothesis,
    ...(note.pitfalls ?? [])
  ]
    .filter(Boolean)
    .join("\n");

  const minRuleVersion =
    step.actionKind === "edit" || step.actionKind === "write" || step.actionKind === "bash"
      ? NARRATOR_RULE_VERSION
      : 2;
  if (note.source === "llm" && (note.ruleVersion ?? 0) < minRuleVersion) {
    issues.push({
      code: "outdated_rule_version",
      severity: "high",
      field: "ruleVersion",
      stepIndex: step.index,
      message: `步骤 #${stepNo} 的 AI 精讲来自旧规则版本（v${note.ruleVersion ?? 1} < v${minRuleVersion}）`,
      suggestion: "按最新规则重新生成步骤精讲"
    });
  }

  // 1. Read and edit/write steps with real code/diff payload must include plain-language codeExplanation.
  if (step.actionKind === "read") {
    const codeLines = countCodeLines(step.toolOutputPreview);
    const hasPreview = codeLines >= 3 || Boolean(step.focusRange && step.focusRange.endLine - step.focusRange.startLine >= 3);
    if (hasPreview && (!note.codeExplanation || note.codeExplanation.length === 0)) {
      issues.push({
        code: "missing_code_explanation",
        severity: "high",
        field: "codeExplanation",
        stepIndex: step.index,
        message: `读代码步骤 #${stepNo} 缺少「代码释义」(codeExplanation)`,
        suggestion: "按行号分段补充 2~4 条通俗中文的代码释义，讲清每段代码具体在做什么"
      });
    }
  } else if (step.actionKind === "edit" || step.actionKind === "write") {
    const hasDiffPayload =
      Boolean(step.editDiff?.files?.length) ||
      Boolean(step.toolOutputPreview && step.toolOutputPreview.trim().length >= 8) ||
      Boolean(
        step.toolArgs &&
          Object.keys(step.toolArgs).some((k) =>
            /^(?:old_string|new_string|oldText|newText|old_text|new_text|patch|diff|content|Content|Target|Replacement|edits|Edits|ReplacementChunks)$/i.test(
              k
            )
          )
      );
    if (hasDiffPayload && (!note.codeExplanation || note.codeExplanation.length === 0)) {
      issues.push({
        code: "missing_code_explanation",
        severity: "high",
        field: "codeExplanation",
        stepIndex: step.index,
        message: `改代码步骤 #${stepNo} 缺少「改动释义」(codeExplanation)`,
        suggestion: "按改动位置分段补充 1~4 条通俗中文的改动释义，讲清改前旧逻辑、本次增删了什么以及为何这样改"
      });
    }
  }

  // 2. Boilerplate / untranslated English docstring dump inside codeExplanation.
  if (note.codeExplanation?.length) {
    const hasBoilerplate = note.codeExplanation.some((item) => item.includes("是当前片段的核心逻辑入口"));
    if (hasBoilerplate) {
      issues.push({
        code: "boilerplate_code_explanation",
        severity: "high",
        field: "codeExplanation",
        stepIndex: step.index,
        message: `步骤 #${stepNo} 的代码释义仍是机械复读模板「是当前片段的核心逻辑入口」`,
        suggestion: "结合代码实际内容说明每个函数/代码块接收什么、做了什么、产出什么"
      });
    }
    if (language !== "en") {
      const hasUntranslatedLongDoc = note.codeExplanation.some((item) =>
        /（[A-Za-z][A-Za-z0-9\s,.:;/_-]{32,}…?[）)]/.test(item)
      );
      if (hasUntranslatedLongDoc) {
        issues.push({
          code: "boilerplate_code_explanation",
          severity: "medium",
          field: "codeExplanation",
          stepIndex: step.index,
          message: `步骤 #${stepNo} 的代码释义直接夹带了截断的英文注释原文`,
          suggestion: "改为简明的中文职责说明，不要生硬截断拼接英文 docstring"
        });
      }
    }
  }

  // 3. English CoT / internal tool notice leaks.
  if (language !== "en") {
    for (const [field, val] of [
      ["title", note.title],
      ["why", note.why],
      ["whatFound", note.whatFound],
      ["nextStepUsage", note.nextStepUsage]
    ] as const) {
      if (val && ENGLISH_COT_LEAK_RE.test(val)) {
        issues.push({
          code: "english_cot_leak",
          severity: "high",
          field,
          stepIndex: step.index,
          message: `步骤 #${stepNo} 的 ${field} 泄漏了英文原始思考或工具提示`,
          suggestion: "清除英文自言自语和内部 Loop Guard 提示，改用完整中文陈述因果"
        });
      }
    }
  }

  // 4. Discarded hypothesis hygiene.
  if (note.discardedHypothesis && isInvalidDiscardedHypothesis(note.discardedHypothesis, language)) {
    issues.push({
      code: "invalid_discarded_hypothesis",
      severity: "high",
      field: "discardedHypothesis",
      stepIndex: step.index,
      message: `步骤 #${stepNo} 的「排除假设」包含英文思考碎片或元提示而非真实代码排噪`,
      suggestion: "仅保留真实的代码/目录/候选排除；若无真实技术排除请返回空字符串"
    });
  }

  // 5. Raw Markdown table / heading dump into whatFound.
  if (note.whatFound && RAW_MARKDOWN_DUMP_RE.test(note.whatFound)) {
    issues.push({
      code: "raw_markdown_dump",
      severity: "high",
      field: "whatFound",
      stepIndex: step.index,
      message: `步骤 #${stepNo} 的「得到」直接倾倒了未排版的原始 Markdown 标题或表格`,
      suggestion: "提炼为 1~2 句干净通俗的中文结论，原始表格留在可展开的总结面板展示"
    });
  }

  // 6. Chinese anti-jargon checks.
  if (language !== "en") {
    for (const rule of ZH_JARGON_RULES) {
      if (!rule.pattern.test(fullText)) continue;
      if (rule.explainedBy && rule.explainedBy.test(fullText)) continue;
      issues.push({
        code: "unexplained_jargon",
        severity: "high",
        field: "whatFound",
        stepIndex: step.index,
        message: `步骤 #${stepNo} 出现未解释的缩写或黑话：${rule.label}`,
        suggestion: rule.suggestion
      });
    }
  }

  // 7. Next-step citation & false glob single-file bridge checks.
  if (nextStep) {
    const expectedNextNo = nextStep.index + 1;
    const nextUsage = note.nextStepUsage ?? "";
    if (nextUsage) {
      for (const match of nextUsage.matchAll(/#(\d+)\b/g)) {
        const cited = Number(match[1]);
        if (Number.isFinite(cited) && cited !== expectedNextNo) {
          issues.push({
            code: "stale_step_citation",
            severity: "high",
            field: "nextStepUsage",
            stepIndex: step.index,
            message: `步骤 #${stepNo} 的承接文案引用了过期步号 #${cited}（实际下一步为 #${expectedNextNo}）`,
            suggestion: `将下一步引用修正为 #${expectedNextNo}`
          });
          break;
        }
      }
      if (
        nextStep.toolName !== "get_repo_overview" &&
        /(?:回看全仓模块概览|全仓模块概览)/.test(nextUsage)
      ) {
        issues.push({
          code: "stale_step_citation",
          severity: "high",
          field: "nextStepUsage",
          stepIndex: step.index,
          message: `步骤 #${stepNo} 错误把下一步描述为「全仓模块概览」`,
          suggestion: "按实际下一步动作重写承接说明"
        });
      }
      if (/片段外符号\s+sleep\b/.test(nextUsage)) {
        issues.push({
          code: "stale_step_citation",
          severity: "high",
          field: "nextStepUsage",
          stepIndex: step.index,
          message: `步骤 #${stepNo} 误把标准库函数 sleep 当作同文件片段外符号`,
          suggestion: "移除通用的 sleep 伪引用"
        });
      }
    }

    if (nextStep.actionKind === "glob") {
      const globFileBridgeRe = new RegExp(
        `(?:引出下一步\\s*#${expectedNextNo}\\s*（[^）\\n]*\\.(?:py|ts|tsx|js|jsx|go|java|kt|rs)）|转到\\s+[^\\s（(]+\\.(?:py|ts|tsx|js|jsx|go|java|kt|rs)\\s*（(?:get_repo_overview|list_files|glob)）)`,
        "i"
      );
      if (globFileBridgeRe.test(note.whatFound) || globFileBridgeRe.test(nextUsage)) {
        issues.push({
          code: "false_glob_file_bridge",
          severity: "high",
          field: "nextStepUsage",
          stepIndex: step.index,
          message: `步骤 #${stepNo} 把下一步目录/模块全景扫描（#${expectedNextNo} ${nextStep.toolName ?? "glob"}）误写成了单文件跳转`,
          suggestion: "按目录/模块视角描述下一步（例如「盘点某模块全景结构」或「展开某目录文件清单」）"
        });
      }
    }
  }

  return issues;
}

/**
 * Audit SessionDossier against noise-module subgoal hygiene, duplicate phase titles,
 * raw Markdown summary dumps, and rule-version freshness.
 */
export function auditDossierQuality(
  dossier: SessionDossier | undefined | null,
  steps: readonly TourStep[],
  language: "zh" | "en" = "zh"
): QualityAuditIssue[] {
  if (!dossier) return [];
  const issues: QualityAuditIssue[] = [];

  if ((dossier.ruleVersion ?? 0) < DOSSIER_RULE_VERSION) {
    issues.push({
      code: "outdated_rule_version",
      severity: "high",
      field: "dossier.ruleVersion",
      message: `阶段概览 (Dossier) 来自旧规则版本（v${dossier.ruleVersion ?? 1} < v${DOSSIER_RULE_VERSION}）`,
      suggestion: "按最新规则重建或刷新阶段概览"
    });
  }

  // Noise subGoals check (only fail when the session actually has non-noise steps)
  const hasCoreSteps = steps.some((s) => s.primaryFile && !isNoisePath(s.primaryFile));
  if (hasCoreSteps && dossier.subGoals?.length) {
    for (const goal of dossier.subGoals) {
      const mods = goal.moduleIds ?? [];
      const modIsNoise = mods.length > 0 && mods.every((m) => isNoiseModule(m));
      const filesAreNoise = goal.files.length > 0 && goal.files.every((f) => isNoisePath(f));
      if (modIsNoise || filesAreNoise) {
        issues.push({
          code: "noise_subgoal",
          severity: "high",
          field: "dossier.subGoals",
          message: `阶段概览的子目标混入了噪音/外围目录：「${goal.title}」`,
          suggestion: "过滤 tests/、runs/、tmp/ 等非核心目录，不将其列为独立探索子目标"
        });
      }
    }
  }

  // Raw Markdown / English list dump in dossier.summary
  if (dossier.summary) {
    const hasRawMd = RAW_MARKDOWN_DUMP_RE.test(dossier.summary) || /-\s+\*\*`?/.test(dossier.summary);
    const hasEnglishClause =
      language !== "en" &&
      /\b(?:Calls|Aggregates|Returns|Computes|Validates|Repository exploration summary)\b/.test(dossier.summary);
    if (hasRawMd || hasEnglishClause) {
      issues.push({
        code: "raw_markdown_dossier_summary",
        severity: "high",
        field: "dossier.summary",
        message: "阶段概览总摘要 (dossier.summary) 混入了原始 Markdown 列表/表格或截断英文片段",
        suggestion: "使用纯中文阶段脉络与结构化结论摘要，剔除原始 Markdown 碎片"
      });
    }
  }

  for (const [field, value] of [
    ["dossier.summary", dossier.summary],
    ...dossier.phases.map((phase) => ["dossier.phases", phase.title] as const)
  ] as const) {
    if (value && [...value.matchAll(/探索定位\s*·\s*([a-z0-9_/-]+)/gi)].some((match) => isNoiseModule(match[1]))) {
      issues.push({
        code: "noise_phase_title",
        severity: "high",
        field,
        message: "阶段概览将非核心目录用作探索阶段标题",
        suggestion: "用相关核心实现或实际探索动作描述阶段"
      });
    }
  }

  // Duplicate phase titles
  const seenTitles = new Set<string>();
  for (const phase of dossier.phases) {
    const key = phase.title.trim().toLowerCase();
    if (seenTitles.has(key)) {
      issues.push({
        code: "duplicate_phase_title",
        severity: "medium",
        field: "dossier.phases",
        message: `阶段概览出现重复标题：「${phase.title}」`,
        suggestion: "为每个阶段生成有区分度的标题，并避免让目录扫描首文件挤占标题"
      });
    }
    seenTitles.add(key);
  }

  // English CoT leaks in pivots/hypotheses
  if (language !== "en") {
    for (const pivot of dossier.pivots ?? []) {
      if (ENGLISH_COT_LEAK_RE.test(pivot) || (!hasChineseText(pivot) && !REAL_CODE_EVIDENCE_RE.test(pivot))) {
        issues.push({
          code: "english_cot_in_dossier",
          severity: "high",
          field: "dossier.pivots",
          message: `阶段概览转折点包含英文原始思考：「${pivot.slice(0, 60)}」`,
          suggestion: "过滤英文自言自语，仅保留真实的技术排噪或路径转折"
        });
      }
    }
  }

  // Ensure phases in multi-turn sessions do not silently merge distinct conversation turns.
  const distinctTurns = new Set(
    steps.map((s) => s.turnIndex).filter((t): t is number => typeof t === "number" && t > 0)
  );
  if (distinctTurns.size > 1) {
    for (const phase of dossier.phases) {
      const turnsInPhase = new Set<number>();
      for (let i = Math.max(0, phase.startStep); i <= Math.min(steps.length - 1, phase.endStep); i++) {
        const t = steps[i]?.turnIndex;
        if (typeof t === "number" && t > 0) turnsInPhase.add(t);
      }
      if (turnsInPhase.size > 1) {
        issues.push({
          code: "mixed_turn_phase",
          severity: "high",
          field: "dossier.phases",
          message: `阶段「${phase.title}」跨混了多个对话轮次（第 ${[...turnsInPhase].join(" / ")} 轮）`,
          suggestion: "按对话轮次边界拆开阶段，每次对话单独成组并保留轮次标识"
        });
      }
    }
  }

  return issues;
}

export interface SessionQualityAuditReport {
  passed: boolean;
  highCount: number;
  mediumCount: number;
  stepIssues: QualityAuditIssue[];
  dossierIssues: QualityAuditIssue[];
}

/**
 * Full-session quality gate across ALL steps and the SessionDossier.
 */
export function auditSessionQuality(
  session: Pick<TourSession, "steps" | "dossier">,
  language: "zh" | "en" = "zh"
): SessionQualityAuditReport {
  const stepIssues: QualityAuditIssue[] = [];
  for (let i = 0; i < session.steps.length; i++) {
    const step = session.steps[i];
    const nextStep = session.steps[i + 1];
    stepIssues.push(...auditNarratorNote(step.narrator, step, nextStep, language));
  }
  const dossierIssues = auditDossierQuality(session.dossier, session.steps, language);
  const all = [...stepIssues, ...dossierIssues];
  const highCount = all.filter((i) => i.severity === "high").length;
  const mediumCount = all.filter((i) => i.severity === "medium").length;
  return {
    passed: highCount === 0,
    highCount,
    mediumCount,
    stepIssues,
    dossierIssues
  };
}

/** Format high-severity quality issues into actionable repair instructions for the narrator LLM. */
export function formatQualityRepairFeedback(issues: readonly QualityAuditIssue[]): string {
  const high = issues.filter((i) => i.severity === "high" && i.code !== "outdated_rule_version");
  if (!high.length) return "";
  const lines = high.map((issue, idx) => `${idx + 1}. [${issue.field}] ${issue.message} → ${issue.suggestion}`);
  return [
    "你上一轮生成的 JSON 存在以下表达规范/质量违规，请逐条修正后重新输出严格 JSON：",
    ...lines,
    "要求：保持全部文件路径、行号与符号名真实准确，同时用通俗完整的中文解释代码与专有名词，禁止黑话缩写、英文思考碎片和未排版 Markdown 表格。"
  ].join("\n");
}


function sanitizeZhProse(text: string): string {
  let out = text
    .replace(/算主\s*[Δ∆]/g, "计算主要性能差值")
    .replace(/(?<![A-Za-z])主\s*[Δ∆]/g, "主要性能差值")
    .replace(/串联落盘/g, "串联汇总并保存结果")
    .replace(/按需挂载/g, "按配置条件动态加载")
    .replace(/末段涵盖/g, "后半段包含")
    .replace(/截窗滤空/g, "按时间窗筛选为空")
    .replace(/降级体/g, "无效兜底结构")
    .replace(/启算阶段/g, "开始计算阶段")
    .replace(/早退返\s*INCOMPLETE\b/g, "提前返回 INCOMPLETE（样本不全，无法对比）")
    .replace(/早退返/g, "提前返回")
    .replace(/[（(]\s*ppr\s*=\s*\d+(?:\.\d+)?([^）)]*)[）)]/gi, (_m, rest: string) => {
      const extra = (rest ?? "").replace(/^[\s,，；;]+/, "").trim();
      return extra ? `（图谱相关度靠前，${extra}）` : "（图谱相关度靠前）";
    })
    .replace(/(?<![A-Za-z_])ppr\s*=\s*\d+(?:\.\d+)?/gi, "图谱相关度得分靠前");

  if (/(?:按|以|差值)\s*pp\b/i.test(out) && !/百分点/.test(out)) {
    out = out.replace(/((?:按|以|差值)\s*pp)\b/i, "$1（百分点）");
  }
  if (/\babsMs\s*\/\s*pct\b/i.test(out) && !/(?:绝对|毫秒|百分比)/.test(out)) {
    out = out.replace(/\babsMs\s*\/\s*pct\b/i, "absMs（绝对毫秒差）/ pct（百分比变化）");
  }
  if (/(?:返|返回|判)\s*INCOMPLETE\b/.test(out) && !/(?:样本不全|数据不全|不完整|无法对比|未完成)/.test(out)) {
    out = out.replace(/((?:返|返回|判)\s*INCOMPLETE)\b/, "$1（样本不全，无法对比）");
  }
  return out;
}

/**
 * Apply zero-latency deterministic hygiene fixes BEFORE deciding whether a slow
 * second LLM repair turn is truly necessary. Only leaves semantic gaps (e.g.
 * missing codeExplanation or hallucinated file paths) for LLM repair.
 */
export function sanitizeNarratorNoteDeterministic(
  note: NarratorNote,
  step: Pick<TourStep, "index" | "actionKind" | "toolName" | "primaryFile" | "focusRange" | "toolOutputPreview">,
  nextStep?: Pick<TourStep, "index" | "actionKind" | "toolName" | "primaryFile">,
  language: "zh" | "en" = "zh"
): NarratorNote {
  let title = note.title;
  let why = note.why;
  let whatFound = note.whatFound;
  let nextStepUsage = note.nextStepUsage;
  let codeExplanation = note.codeExplanation ? [...note.codeExplanation] : undefined;
  let discardedHypothesis = note.discardedHypothesis;
  let pitfalls = note.pitfalls ? [...note.pitfalls] : undefined;

  // 1. Strip meta-prompt / English CoT discardedHypothesis deterministically.
  if (discardedHypothesis && isInvalidDiscardedHypothesis(discardedHypothesis, language)) {
    discardedHypothesis = undefined;
  }

  // 2. Replace telegraph jargon & bare internal ppr scores in Chinese mode.
  if (language !== "en") {
    title = sanitizeZhProse(title);
    why = sanitizeZhProse(why);
    whatFound = sanitizeZhProse(whatFound);
    if (nextStepUsage) nextStepUsage = sanitizeZhProse(nextStepUsage);
    if (codeExplanation) codeExplanation = codeExplanation.map(sanitizeZhProse);
    if (discardedHypothesis) discardedHypothesis = sanitizeZhProse(discardedHypothesis);
    if (pitfalls) pitfalls = pitfalls.map(sanitizeZhProse);
  }

  // 3. Fix deterministic single off-by-one step citation in nextStepUsage (e.g. LLM citing #7 instead of #8).
  if (nextStep && nextStepUsage) {
    const expectedNextNo = nextStep.index + 1;
    const cited = [...nextStepUsage.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1]));
    const uniqueCited = [...new Set(cited.filter((n) => Number.isFinite(n)))];
    if (
      uniqueCited.length === 1 &&
      uniqueCited[0] !== expectedNextNo &&
      Math.abs(uniqueCited[0] - expectedNextNo) <= 2 &&
      uniqueCited[0] !== step.index + 1
    ) {
      nextStepUsage = nextStepUsage.replace(
        new RegExp(`#${uniqueCited[0]}\\b`, "g"),
        `#${expectedNextNo}`
      );
    }
  }

  // 4. Clean internal Loop Guard notice prefixes if leaked.
  const stripGuard = (s: string) => s.replace(/\[Loop Guard:[^\]]*\]\s*/g, "").trim();
  why = stripGuard(why);
  whatFound = stripGuard(whatFound);
  if (nextStepUsage) nextStepUsage = stripGuard(nextStepUsage);

  return {
    ...note,
    title,
    why,
    whatFound,
    ...(codeExplanation?.length ? { codeExplanation } : { codeExplanation: undefined }),
    ...(nextStepUsage ? { nextStepUsage } : { nextStepUsage: undefined }),
    ...(discardedHypothesis ? { discardedHypothesis } : { discardedHypothesis: undefined }),
    ...(pitfalls?.length ? { pitfalls } : { pitfalls: undefined })
  };
}

function decodeJsonStringFragment(raw: string): string {
  // Trim incomplete trailing escape sequence (e.g. `\` or `\u12`) during streaming.
  let safe = raw.replace(/\\u[0-9a-fA-F]{0,3}$/, "").replace(/\\$/, "");
  try {
    return JSON.parse(`"${safe}"`) as string;
  } catch {
    return safe
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

function extractPartialJsonStringField(text: string, key: string): string | undefined {
  const keyToken = `"${key}"`;
  const keyIdx = text.indexOf(keyToken);
  if (keyIdx < 0) return undefined;
  let i = keyIdx + keyToken.length;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== ":") return undefined;
  i++;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '"') return undefined;
  i++;
  const start = i;
  let escaped = false;
  while (i < text.length) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      break;
    }
    i++;
  }
  const decoded = decodeJsonStringFragment(text.slice(start, i)).trim();
  return decoded || undefined;
}

function extractPartialJsonStringArrayField(text: string, key: string, maxItems = 4): string[] | undefined {
  const keyToken = `"${key}"`;
  const keyIdx = text.indexOf(keyToken);
  if (keyIdx < 0) return undefined;
  let i = keyIdx + keyToken.length;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== ":") return undefined;
  i++;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== "[") return undefined;
  i++;
  const items: string[] = [];
  while (i < text.length && items.length < maxItems) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (i >= text.length || text[i] === "]") break;
    if (text[i] !== '"') break;
    i++;
    const start = i;
    let escaped = false;
    let closed = false;
    while (i < text.length) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        closed = true;
        break;
      }
      i++;
    }
    const decoded = decodeJsonStringFragment(text.slice(start, i)).trim();
    if (decoded.length >= 6) items.push(decoded);
    if (!closed) break;
    i++;
  }
  return items.length ? items : undefined;
}

/**
 * Incrementally parse partial streaming JSON from a step narrator LLM into
 * progressive UI fields (`title`, `why`, `whatFound`, `codeExplanation`, `nextStepUsage`).
 */
export function extractPartialNarratorFields(rawText: string): NarratorPartialPatch | null {
  const cleaned = rawText
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/^```(?:json)?\s*/i, "");
  const braceIdx = cleaned.indexOf("{");
  if (braceIdx < 0) return null;
  const slice = cleaned.slice(braceIdx);

  const patch: NarratorPartialPatch = {};
  const title = extractPartialJsonStringField(slice, "title");
  if (title && title.length >= 4) patch.title = title;
  const transitionLabel = extractPartialJsonStringField(slice, "transitionLabel");
  if (transitionLabel && transitionLabel.length >= 2 && transitionLabel.length <= 8) {
    patch.transitionLabel = transitionLabel;
  }
  const why = extractPartialJsonStringField(slice, "why");
  if (why && why.length >= 6) patch.why = why;
  const whatFound = extractPartialJsonStringField(slice, "whatFound");
  if (whatFound && whatFound.length >= 6) patch.whatFound = whatFound;
  const codeExplanation = extractPartialJsonStringArrayField(slice, "codeExplanation", 4);
  if (codeExplanation?.length) patch.codeExplanation = codeExplanation;
  const nextStepUsage = extractPartialJsonStringField(slice, "nextStepUsage");
  if (nextStepUsage && nextStepUsage.length >= 6) patch.nextStepUsage = nextStepUsage;

  return Object.keys(patch).length > 0 ? patch : null;
}
