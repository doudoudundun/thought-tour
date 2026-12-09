import {
  aggregateSessionChanges,
  buildSessionOtelTrace,
  extractStepEditDiff,
  renderStepEditDiffUnified,
  resolveStepCommandVerification,
  type FileChangeKind,
  type SessionPhase,
  type SessionStageKind,
  type TourSession,
  type TourStep
} from "@thought-tour/shared";

const CHANGE_KIND_LABELS: Record<FileChangeKind, string> = {
  modify: "修改",
  create: "新建",
  delete: "删除",
  rename: "重命名"
};

const STAGE_KIND_LABELS: Record<SessionStageKind, string> = {
  discover: "探索",
  implement: "实现",
  verify: "验证",
  plan: "规划"
};

/**
 * Generate a safe lowercase filename stem for exported tour documents.
 */
export function safeFilenameSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "thought-tour";
}

function formatLineRange(startLine?: number, endLine?: number): string {
  if (!startLine) return "";
  if (endLine && endLine > startLine) return `:${startLine}-${endLine}`;
  return `:${startLine}`;
}

function formatPhaseMetadata(phase: SessionPhase): string | null {
  const parts: string[] = [];
  if (phase.stageKind) parts.push(`类型：${STAGE_KIND_LABELS[phase.stageKind]}`);
  if (phase.dominantModule && phase.dominantModule !== "root") {
    parts.push(`主模块：\`${phase.dominantModule}\``);
  }
  if (phase.editCount) parts.push(`改动 ${phase.editCount} 次`);
  if (phase.keyFiles?.length) {
    parts.push(`关键文件：${phase.keyFiles.map((f) => `\`${f}\``).join("、")}`);
  }
  return parts.length ? parts.join(" · ") : null;
}

function collectEditedFiles(steps: readonly TourStep[]): Array<{ file: string; indices: number[] }> {
  const byFile = new Map<string, number[]>();
  for (const step of steps) {
    if (step.phase !== "edit" && step.actionKind !== "edit" && step.actionKind !== "write") continue;
    const file = step.primaryFile || step.targetFiles[0];
    if (!file) continue;
    const list = byFile.get(file);
    if (list) list.push(step.index + 1);
    else byFile.set(file, [step.index + 1]);
  }
  return [...byFile.entries()].map(([file, indices]) => ({ file, indices }));
}

function appendStepsMarkdown(lines: string[], steps: readonly TourStep[]): void {
  if (steps.length === 0) {
    lines.push("_暂无探索步骤。_", "");
    return;
  }
  for (const step of steps) {
    const isEdit = step.actionKind === "edit" || step.actionKind === "write";
    const editDiff = isEdit ? extractStepEditDiff(step) : null;
    const diffCounts = editDiff ? `+${editDiff.totalAdditions} / -${editDiff.totalDeletions}` : "";
    const verification = step.actionKind === "bash" ? resolveStepCommandVerification(step) : null;
    const heading = step.narrator.title || step.toolSummary;
    lines.push(`### 第 ${step.index + 1} 步：${heading}`, "");
    if (step.primaryFile) {
      lines.push(
        `- **焦点位置**: \`${step.primaryFile}${formatLineRange(
          step.focusRange?.startLine,
          step.focusRange?.endLine
        )}\`${step.focusRange?.symbolName ? `（符号 \`${step.focusRange.symbolName}\`）` : ""}`
      );
    }
    if (step.transitionLabel) {
      lines.push(`- **动作阶段**: ${step.transitionLabel} (\`${step.toolName || step.actionKind}\`)`);
    }
    if (step.narrator.why) {
      lines.push(`- **为什么做这一步**: ${step.narrator.why}`);
    }
    if (step.narrator.whatFound) {
      lines.push(`- **发现的证据**: ${step.narrator.whatFound}`);
    }
    if (diffCounts) {
      lines.push(`- **增删行数** ${diffCounts}`);
    }
    if (step.narrator.codeExplanation?.length) {
      lines.push(isEdit ? "- **改动释义**" : "- **代码释义**:");
      for (const item of step.narrator.codeExplanation) {
        lines.push(`  - ${item}`);
      }
    }
    if (step.narrator.nextStepUsage) {
      lines.push(`- **下一步实际用到**: ${step.narrator.nextStepUsage}`);
    }
    if (step.narrator.pitfalls?.length) {
      lines.push("- **易踩坑 / 注意点**:");
      for (const item of step.narrator.pitfalls) {
        lines.push(`  - ${item}`);
      }
    }
    if (step.narrator.focusHint) {
      lines.push(`- **代码阅读提示**: ${step.narrator.focusHint}`);
    }
    if (step.narrator.architectureNote) {
      lines.push(`- **架构定位**: ${step.narrator.architectureNote}`);
    }
    if (step.narrator.discardedHypothesis) {
      lines.push(`- **排除的假设**: ${step.narrator.discardedHypothesis}`);
    }
    if (step.narrator.socraticQuestion) {
      lines.push(`- **自测思考题**: ${step.narrator.socraticQuestion}`);
      if (step.narrator.socraticHint) {
        lines.push(`  - *提示*: ${step.narrator.socraticHint}`);
      }
    }
    if (verification) {
      const status = verification.status === "passed" ? "✓ 通过"
        : verification.status === "failed" ? "✕ 失败" : "已执行";
      lines.push(`- **验证结果** ${status}${verification.summary ? ` · ${verification.summary}` : ""}`);
      for (const location of verification.failureLocations ?? []) {
        lines.push(`  - \`${location.file}${formatLineRange(location.line)}\`${location.message ? ` · ${location.message}` : ""}`);
      }
    }
    if (editDiff) {
      const unifiedDiff = editDiff.unifiedDiff || renderStepEditDiffUnified(editDiff);
      if (unifiedDiff) {
        const backticks = unifiedDiff.match(/`+/g) ?? [];
        const fence = "`".repeat(1 + backticks.reduce((max, run) => Math.max(max, run.length), 2));
        lines.push("", "<details>", `<summary>代码差异 (${diffCounts})</summary>`, "",
          `${fence}diff`, unifiedDiff, fence, "", "</details>");
      }
    }
    if (step.pinnedNotes?.length) {
      lines.push("", "#### 钉选笔记", "");
      for (const note of step.pinnedNotes) {
        if (note.question) lines.push(`**问题** ${note.question}`, "");
        lines.push(note.content, "");
      }
    }
    if (step.rawReasoning) {
      lines.push(
        "",
        "<details>",
        "<summary>原始思维链摘录</summary>",
        "",
        "```text",
        step.rawReasoning.slice(0, 2000),
        "```",
        "",
        "</details>"
      );
    }
    lines.push("");
  }
}

function triggerFileDownload(filename: string, content: string, mimeType: string, withBom = false): void {
  const blob = new Blob([withBom ? "\uFEFF" + content : content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerMarkdownDownload(filename: string, markdown: string): void {
  triggerFileDownload(filename, markdown, "text/markdown;charset=utf-8", true);
}

/**
 * Render a standalone Markdown tour report summarizing the session dossier and step-by-step walkthrough.
 */
export function buildTourMarkdown(session: TourSession): string {
  const title = session.title || session.task || "ThoughtTour 代码探索导览";
  const lines: string[] = [
    `# ${title}`,
    "",
    `- **仓库路径**: \`${session.repoRoot || "未知"}\``,
    `- **会话来源**: \`${session.sourceKind}\`（状态：${session.status}）`,
    `- **步骤数量**: ${session.steps.length}`,
    ...(session.actorModel ? [`- **执行模型**: \`${session.actorModel}\``] : []),
    ...(session.narratorModel ? [`- **拆解模型**: \`${session.narratorModel}\``] : []),
    `- **创建时间**: ${session.createdAt}`,
    ""
  ];

  if (session.task && session.task !== title) {
    lines.push("## 探索任务", "", session.task, "");
  }

  if (session.dossier) {
    const { dossier } = session;
    lines.push(
      `## 会话意图总览（${dossier.source === "llm" ? "Skill 深度复盘" : "即时脉络解析"}）`,
      "",
      `- **总体目标**: ${dossier.goal}`,
      ""
    );
    if (dossier.summary) {
      lines.push(dossier.summary, "");
    }
    if (dossier.phases.length > 0) {
      lines.push("### 探索阶段", "");
      for (const phase of dossier.phases) {
        const range =
          phase.endStep > phase.startStep
            ? `#${phase.startStep + 1}–#${phase.endStep + 1}`
            : `#${phase.startStep + 1}`;
        lines.push(`- ${range} **${phase.title}** — ${phase.summary}`);
        const metaLine = formatPhaseMetadata(phase);
        if (metaLine) {
          lines.push(`  - ${metaLine}`);
        }
      }
      lines.push("");
    }
    if (dossier.pivots.length > 0) {
      lines.push("### 关键转折", "");
      for (const pivot of dossier.pivots) {
        lines.push(`- ${pivot}`);
      }
      lines.push("");
    }
    if (dossier.subGoals?.length) {
      lines.push("### 子目标进度", "");
      for (const goal of dossier.subGoals) {
        const statusLabel = goal.status === "verified" ? "已证实" : goal.status === "exploring" ? "探索中" : "未触达";
        lines.push(`- [${statusLabel}] **${goal.title}**${goal.summary ? ` — ${goal.summary}` : ""}`);
      }
      lines.push("");
    }
    if (dossier.hypotheses?.length) {
      lines.push("### 假设账本", "");
      for (const hyp of dossier.hypotheses) {
        const badge = hyp.status === "confirmed" ? "已证实" : hyp.status === "refuted" ? "已推翻" : "待验证";
        lines.push(`- [${badge}] ${hyp.claim}`);
      }
      lines.push("");
    }
    if (dossier.coverageGaps?.length) {
      lines.push("### 覆盖缺口", "");
      for (const gap of dossier.coverageGaps) {
        lines.push(`- **${gap.area}** — ${gap.reason}`);
      }
      lines.push("");
    }
    if (dossier.keyFiles.length > 0) {
      lines.push("### 关键文件", "");
      for (const item of dossier.keyFiles) {
        lines.push(`- \`${item.file}\` — ${item.role}`);
      }
      lines.push("");
    }
  }

  const changes = aggregateSessionChanges(session.steps);
  if (changes.totalEditSteps > 0) {
    lines.push("## 改动总览", "");
    if (changes.files.length) {
      lines.push("| 文件 | 变更类型 | 增删行数 | 涉及步骤 |", "| --- | --- | --- | --- |");
      for (const file of changes.files) {
        const path = file.filePath.replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
        const counts = `+${file.totalAdditions} / -${file.totalDeletions}`;
        const steps = file.stepIndices.map((index) => `#${index + 1}`).join("、");
        lines.push(`| \`${path}\` | ${CHANGE_KIND_LABELS[file.changeKind]} | ${counts} | ${steps} |`);
      }
    } else {
      lines.push("_会话记录未包含改动文件路径。_");
    }
    lines.push("");
  }

  lines.push("## 逐步导览详情", "");
  appendStepsMarkdown(lines, session.steps);

  return lines.join("\n");
}

/**
 * Render a focused Markdown report for a single macro stage in a session.
 */
export function buildStageMarkdown(session: TourSession, phaseIndex: number): string {
  const title = session.title || session.task || "ThoughtTour 阶段复盘";
  const phase = session.dossier?.phases[phaseIndex];
  if (!phase) {
    return [`# ${title}`, "", `_未找到第 ${phaseIndex + 1} 阶段数据。_`, ""].join("\n");
  }
  const range =
    phase.endStep > phase.startStep
      ? `#${phase.startStep + 1}–#${phase.endStep + 1}`
      : `#${phase.startStep + 1}`;
  const stageSteps = session.steps.slice(phase.startStep, phase.endStep + 1);
  const metaLine = formatPhaseMetadata(phase);
  const editedFiles = collectEditedFiles(stageSteps);

  const lines: string[] = [
    `# ${title}：阶段 ${phaseIndex + 1}（${phase.title}）`,
    "",
    `- **步骤范围**: ${range}（共 ${stageSteps.length} 步）`,
    `- **阶段摘要**: ${phase.keyTakeaway || phase.summary}`,
    ...(metaLine ? [`- **阶段画像**: ${metaLine}`] : []),
    ""
  ];

  if (editedFiles.length > 0) {
    lines.push("## 本阶段变更文件", "");
    for (const item of editedFiles) {
      lines.push(`- \`${item.file}\`（${item.indices.map((n) => `#${n}`).join("、")}）`);
    }
    lines.push("");
  }

  lines.push("## 阶段步骤明细", "");
  appendStepsMarkdown(lines, stageSteps);

  return lines.join("\n");
}

/**
 * Trigger a browser download of the current tour session as a UTF-8 Markdown document.
 */
export function downloadTourMarkdown(session: TourSession): void {
  triggerMarkdownDownload(
    `${safeFilenameSlug(session.title || session.task)}-tour.md`,
    buildTourMarkdown(session)
  );
}

/**
 * Render an OpenTelemetry GenAI (`gen_ai.*`) OTLP/JSON trace document for the session.
 */
export function buildSessionOtelJson(session: TourSession): string {
  return JSON.stringify(buildSessionOtelTrace(session), null, 2) + "\n";
}

/**
 * Trigger a browser download for the session's OpenTelemetry OTLP/JSON trace file.
 */
export function downloadSessionOtelJson(session: TourSession): void {
  triggerFileDownload(
    `${safeFilenameSlug(session.title || session.task)}-otel-trace.json`,
    buildSessionOtelJson(session),
    "application/json;charset=utf-8"
  );
}

/**
 * Trigger a browser download for a single consolidated stage Markdown report.
 */
export function downloadStageMarkdown(session: TourSession, phaseIndex: number): void {
  const phase = session.dossier?.phases[phaseIndex];
  const suffix = phase ? safeFilenameSlug(phase.title) : `stage-${phaseIndex + 1}`;
  triggerMarkdownDownload(
    `${safeFilenameSlug(session.title || session.task)}-stage-${phaseIndex + 1}-${suffix}.md`,
    buildStageMarkdown(session, phaseIndex)
  );
}
