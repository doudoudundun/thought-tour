import type { TourSession } from "@thought-tour/shared";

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
    if (dossier.keyFiles.length > 0) {
      lines.push("### 关键文件", "");
      for (const item of dossier.keyFiles) {
        lines.push(`- \`${item.file}\` — ${item.role}`);
      }
      lines.push("");
    }
  }

  lines.push("## 逐步导览详情", "");
  if (session.steps.length === 0) {
    lines.push("_暂无探索步骤。_", "");
  } else {
    for (const step of session.steps) {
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

  return lines.join("\n");
}

/**
 * Trigger a browser download of the current tour session as a UTF-8 Markdown document.
 */
export function downloadTourMarkdown(session: TourSession): void {
  const markdown = buildTourMarkdown(session);
  const blob = new Blob(["\uFEFF" + markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeFilenameSlug(session.title || session.task)}-tour.md`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
