import { randomUUID } from "node:crypto";
import type {
  CodeGraph,
  ConversationFileFormat,
  ConversationTaskPlan,
  DistilledTaskItem,
  ImportedConversationMessage
} from "@thought-tour/shared";
import { extractJsonObject, requestNarratorWithMeta, type NarratorLlmConfig } from "./model.js";

export interface ParsedConversationInput {
  fileName: string;
  format: ConversationFileFormat;
  title: string;
  messages: ImportedConversationMessage[];
  referencedFiles: string[];
  compactTranscript: string;
}

export interface DistillConversationInput {
  parsed: ParsedConversationInput;
  graph?: CodeGraph | null;
  extraInstruction?: string;
  language?: "zh" | "en";
}

function cleanBullet(raw: string, max = 220): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

function inferPriority(text: string): "high" | "medium" | "low" {
  const lower = text.toLowerCase();
  if (/p0|urgent|critical|blocker|bug|error|fail|crash|必须|紧急|阻塞|报错|修复/.test(lower)) {
    return "high";
  }
  if (/p2|optional|nice|polish|doc|readme|可选|顺便|优化文案|文档/.test(lower)) {
    return "low";
  }
  return "medium";
}

function matchFilesForText(text: string, candidateFiles: readonly string[]): string[] {
  const normalized = text.replace(/\\/g, "/");
  const matched = candidateFiles.filter((f) => {
    const base = f.split("/").pop() ?? f;
    return normalized.includes(f) || (base.length >= 4 && normalized.includes(base));
  });
  return matched.slice(0, 6);
}

export function composeTaskHandoffPrompt(
  plan: Pick<
    ConversationTaskPlan,
    "title" | "summary" | "completedItems" | "constraints" | "referencedFiles" | "tasks"
  >,
  extraInstruction?: string
): string {
  const lines: string[] = [
    `# 交接任务：${plan.title}`,
    "",
    "你正在接手一份外部历史对话整理后的开发/分析任务，请直接基于当前工作区真实代码推进未完成事项。"
  ];

  if (plan.summary.trim()) {
    lines.push("", "## 背景摘要", plan.summary.trim());
  }

  if (plan.completedItems.length) {
    lines.push("", "## 历史对话中已完成部分（无需重复做）");
    for (const item of plan.completedItems) {
      lines.push(`- ${item}`);
    }
  }

  const activeTasks = plan.tasks.filter((t) => t.selected !== false);
  lines.push("", "## 待完成任务清单");
  if (activeTasks.length === 0) {
    lines.push("1. 结合上述背景核对当前仓库代码状态，补齐并验证对话中提出的未完成目标。");
  } else {
    activeTasks.forEach((task, idx) => {
      const pri = task.priority === "high" ? "高" : task.priority === "low" ? "低" : "中";
      lines.push(`${idx + 1}. **[${pri}] ${task.title}**`);
      if (task.description && task.description !== task.title) {
        lines.push(`   - 详情：${task.description}`);
      }
      if (task.targetFiles.length) {
        lines.push(`   - 涉及文件：${task.targetFiles.map((f) => `\`${f}\``).join("、")}`);
      }
      if (task.acceptanceCriteria) {
        lines.push(`   - 验收标准：${task.acceptanceCriteria}`);
      }
    });
  }

  if (plan.constraints.length) {
    lines.push("", "## 约束与注意事项");
    for (const c of plan.constraints) {
      lines.push(`- ${c}`);
    }
  }

  if (plan.referencedFiles.length) {
    lines.push("", "## 对话提及的相关文件", plan.referencedFiles.map((f) => `\`${f}\``).join("、"));
  }

  if (extraInstruction?.trim()) {
    lines.push("", "## 额外补充指令", extraInstruction.trim());
  }

  lines.push(
    "",
    "## 执行要求",
    "- 先用只读工具核对上述文件及实际符号契约，不要凭空臆断；",
    "- 按顺序完成待办任务（若当前权限允许写文件，请直接落地改动并运行相关构建/测试核验）；",
    "- 最终简要汇报每项任务的完成结果、改动文件与验证情况。"
  );

  return lines.join("\n");
}

export function distillConversationTasksHeuristic(
  input: DistillConversationInput
): ConversationTaskPlan {
  const { parsed, extraInstruction } = input;
  const completedItems: string[] = [];
  const constraints: string[] = [];
  const rawTasks: Array<{ title: string; description: string; priority?: "high" | "medium" | "low" }> = [];
  const seenTask = new Set<string>();
  const seenCompleted = new Set<string>();
  const seenConstraint = new Set<string>();

  const addTask = (titleRaw: string, descRaw?: string, priority?: "high" | "medium" | "low") => {
    const title = cleanBullet(titleRaw, 100);
    const description = cleanBullet(descRaw || titleRaw, 320);
    const key = title.toLowerCase();
    if (!title || title.length < 2 || seenTask.has(key)) return;
    seenTask.add(key);
    rawTasks.push({ title, description, priority: priority ?? inferPriority(`${title} ${description}`) });
  };

  for (const msg of parsed.messages) {
    const lines = msg.content.split("\n");
    let inFence = false;
    let inTodoSection = false;
    let inConstraintSection = false;

    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (/^#{1,4}\s*(?:待办|未完成|下一步|任务|计划|todo|next\s*steps?|remaining|action\s*items?)/i.test(trimmed)) {
        inTodoSection = true;
        inConstraintSection = false;
        continue;
      }
      if (/^#{1,4}\s*(?:约束|注意|限制|规范|constraints?|notes?)/i.test(trimmed)) {
        inConstraintSection = true;
        inTodoSection = false;
        continue;
      }
      if (/^#{1,4}\s+/.test(trimmed)) {
        inTodoSection = false;
        inConstraintSection = false;
        continue;
      }

      const checked = /^[-*]\s+\[[xX]\]\s+(.+)$/.exec(trimmed);
      if (checked?.[1]) {
        const text = cleanBullet(checked[1], 180);
        if (!seenCompleted.has(text)) {
          seenCompleted.add(text);
          completedItems.push(text);
        }
        continue;
      }

      const unchecked = /^[-*]\s+\[\s\]\s+(.+)$/.exec(trimmed);
      if (unchecked?.[1]) {
        addTask(unchecked[1], unchecked[1], "high");
        continue;
      }

      const listMatch = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(trimmed);
      if (listMatch?.[1]) {
        const body = listMatch[1];
        if (inConstraintSection || /^(?:不要|禁止|必须|注意|avoid|must|do not)\b/i.test(body)) {
          const text = cleanBullet(body, 180);
          if (!seenConstraint.has(text)) {
            seenConstraint.add(text);
            constraints.push(text);
          }
          continue;
        }
        if (
          inTodoSection ||
          (msg.role === "user" && body.length >= 6) ||
          /^(?:todo|fixme|下一步|待做|待处理|修复|实现|补充|新增|重构)[:：]?\s*/i.test(body)
        ) {
          addTask(body);
          continue;
        }
      }

      if (inConstraintSection || /(?:不要修改|禁止|切勿|注意兼容|must not|do not modify)/i.test(trimmed)) {
        const text = cleanBullet(trimmed, 180);
        if (!seenConstraint.has(text) && constraints.length < 6) {
          seenConstraint.add(text);
          constraints.push(text);
        }
      }
    }
  }

  // Always check recent user turns if explicit bullet tasks are sparse.
  if (rawTasks.length < 2) {
    const userMsgs = parsed.messages.filter((m) => m.role === "user");
    for (const msg of userMsgs.slice(-3)) {
      const firstLine = msg.content
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#") && !l.startsWith("```"));
      if (firstLine) {
        addTask(firstLine, msg.content.slice(0, 320), "high");
      }
    }
  }

  if (!rawTasks.length) {
    addTask(parsed.title || "推进历史对话中的代码任务", parsed.messages[0]?.content.slice(0, 320) || parsed.title, "high");
  }

  const tasks: DistilledTaskItem[] = rawTasks.slice(0, 12).map((item, idx) => {
    const matched = matchFilesForText(`${item.title}\n${item.description}`, parsed.referencedFiles);
    return {
      id: `task-${idx + 1}`,
      title: item.title,
      description: item.description,
      priority: item.priority ?? "medium",
      targetFiles: matched.length ? matched : parsed.referencedFiles.slice(0, 3),
      selected: true
    };
  });

  const userSummaryParts = parsed.messages
    .filter((m) => m.role === "user")
    .slice(0, 2)
    .map((m) => cleanBullet(m.content, 160));
  const lastAssistant = [...parsed.messages].reverse().find((m) => m.role === "assistant")?.content;
  const summaryLines = [
    userSummaryParts.length ? `初始诉求：${userSummaryParts.join("；")}` : null,
    lastAssistant ? `最近进展：${cleanBullet(lastAssistant, 220)}` : null
  ].filter(Boolean);
  const summary = summaryLines.join("\n") || `整理自外部对话文件 ${parsed.fileName}（共 ${parsed.messages.length} 条消息）`;

  const recentMessages = parsed.messages.slice(-8);
  const partialPlan: ConversationTaskPlan = {
    id: randomUUID(),
    fileName: parsed.fileName,
    format: parsed.format,
    source: "heuristic",
    messageCount: parsed.messages.length,
    title: parsed.title,
    summary,
    completedItems: completedItems.slice(0, 8),
    constraints: constraints.slice(0, 6),
    referencedFiles: parsed.referencedFiles,
    tasks,
    handoffPrompt: "",
    recentMessages
  };
  partialPlan.handoffPrompt = composeTaskHandoffPrompt(partialPlan, extraInstruction);
  return partialPlan;
}

export async function distillConversationTasks(
  input: DistillConversationInput,
  llmConfig?: NarratorLlmConfig,
  signal?: AbortSignal
): Promise<ConversationTaskPlan> {
  const fallback = distillConversationTasksHeuristic(input);
  if (!llmConfig?.enabled) {
    return fallback;
  }

  const lang = input.language === "en" ? "English" : "简体中文";
  const repoFilesHint = (input.graph?.nodes ?? []).slice(0, 60).map((n) => n.id);

  const systemPrompt = [
    "你是 ThoughtTour 的「历史对话任务拆解器」。",
    "用户导入了一份外部历史对话文件（可能包含前因后果、已做完的部分、排查结论和尚未完成的诉求）。",
    "你的职责是从对话中精准提取结构化上下文，整理出可直接交给下游编程 Agent（如 Kimi / Codex / Claude）接着完成的清晰待办任务清单。",
    `请用${lang}严格输出单个 JSON 对象（不要输出额外 Markdown 包裹以外的多余解释），格式如下：`,
    "{",
    '  "title": "不超过40字的清晰总任务标题",',
    '  "summary": "120~260字概括这段对话背景、当前状态以及为什么交接给下一个 Agent",',
    '  "completedItems": ["历史对话里已经确认完成或验证通过的事项（简短字符串数组）"],',
    '  "constraints": ["不能破坏的约束、兼容性要求、规范或避坑事项（简短字符串数组）"],',
    '  "tasks": [',
    "    {",
    '      "title": "可执行的具体任务标题（不超过60字）",',
    '      "description": "具体要改什么/查什么、关键符号与上下文细节",',
    '      "priority": "high" | "medium" | "low",',
    '      "targetFiles": ["相关仓库相对路径，仅引用真实出现或仓库存在的文件"],',
    '      "acceptanceCriteria": "完成该项任务后的验收或测试标准"',
    "    }",
    "  ]",
    "}",
    "要求：剔除已完成项，避免重复劳动；至少整理出 1 条具体可执行的任务，最多 8 条。"
  ].join("\n");

  const userPayload = {
    fileName: input.parsed.fileName,
    format: input.parsed.format,
    extraInstruction: input.extraInstruction?.trim() || undefined,
    referencedFilesInTranscript: input.parsed.referencedFiles,
    workspaceFilesSample: repoFilesHint,
    transcript: input.parsed.compactTranscript
  };

  try {
    const meta = await requestNarratorWithMeta(
      llmConfig,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify(userPayload, null, 2) }
      ],
      signal
    );
    const parsedJson = meta.text ? extractJsonObject(meta.text) : null;
    if (!parsedJson) return fallback;

    const rawTasks = Array.isArray(parsedJson.tasks) ? parsedJson.tasks : [];
    const tasks: DistilledTaskItem[] = rawTasks
      .map((entry, idx): DistilledTaskItem | null => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
        const obj = entry as Record<string, unknown>;
        const title = typeof obj.title === "string" ? cleanBullet(obj.title, 100) : "";
        if (!title) return null;
        const description = typeof obj.description === "string" && obj.description.trim()
          ? cleanBullet(obj.description, 420)
          : title;
        const priority = obj.priority === "high" || obj.priority === "medium" || obj.priority === "low"
          ? obj.priority
          : inferPriority(`${title} ${description}`);
        const targetFiles = Array.isArray(obj.targetFiles)
          ? obj.targetFiles
              .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
              .map((f) => f.trim().replace(/\\/g, "/"))
              .slice(0, 6)
          : matchFilesForText(`${title} ${description}`, input.parsed.referencedFiles);
        const acceptanceCriteria =
          typeof obj.acceptanceCriteria === "string" && obj.acceptanceCriteria.trim()
            ? cleanBullet(obj.acceptanceCriteria, 200)
            : undefined;
        return {
          id: `task-${idx + 1}`,
          title,
          description,
          priority,
          targetFiles,
          ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
          selected: true
        };
      })
      .filter((t): t is DistilledTaskItem => t !== null)
      .slice(0, 10);

    if (!tasks.length) return fallback;

    const completedItems = Array.isArray(parsedJson.completedItems)
      ? parsedJson.completedItems
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => cleanBullet(x, 180))
          .slice(0, 10)
      : fallback.completedItems;

    const constraints = Array.isArray(parsedJson.constraints)
      ? parsedJson.constraints
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => cleanBullet(x, 180))
          .slice(0, 8)
      : fallback.constraints;

    const plan: ConversationTaskPlan = {
      ...fallback,
      source: "llm",
      title: typeof parsedJson.title === "string" && parsedJson.title.trim()
        ? cleanBullet(parsedJson.title, 100)
        : fallback.title,
      summary: typeof parsedJson.summary === "string" && parsedJson.summary.trim()
        ? cleanBullet(parsedJson.summary, 600)
        : fallback.summary,
      completedItems,
      constraints,
      tasks
    };
    plan.handoffPrompt = composeTaskHandoffPrompt(plan, input.extraInstruction);
    return plan;
  } catch {
    return fallback;
  }
}
