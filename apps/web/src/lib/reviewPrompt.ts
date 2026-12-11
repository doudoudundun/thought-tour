import type { ReviewAnnotation, ReviewAnnotationKind } from "@thought-tour/shared";

export const REVIEW_KIND_LABELS: Record<ReviewAnnotationKind, string> = {
  bug: "缺陷 Bug",
  risk: "风险 Risk",
  suggestion: "建议 Suggestion",
  question: "疑问 Question"
};

/**
 * Compiles unresolved (or all selected) inline review annotations into a crisp,
 * file-grouped, line-anchored Fix Prompt ready to copy or dispatch directly to an Agent.
 */
export function buildReviewFixPrompt(
  annotations: readonly ReviewAnnotation[],
  options: { sessionTitle?: string; includeResolved?: boolean } = {}
): string {
  const list = options.includeResolved
    ? [...annotations]
    : annotations.filter((a) => !a.resolved);
  if (!list.length) return "";

  const byFile = new Map<string, ReviewAnnotation[]>();
  for (const item of list) {
    const group = byFile.get(item.file);
    if (group) group.push(item);
    else byFile.set(item.file, [item]);
  }
  for (const group of byFile.values()) {
    group.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  }

  const lines: string[] = [
    `请根据以下 ${list.length} 条代码审查批注逐项定位并修复${options.sessionTitle ? `（来源导览：${options.sessionTitle}）` : ""}：`,
    ""
  ];

  let idx = 1;
  for (const [file, items] of byFile.entries()) {
    lines.push(`### \`${file}\``);
    for (const item of items) {
      const range =
        item.endLine > item.startLine
          ? `L${item.startLine}-${item.endLine}`
          : `L${item.startLine}`;
      lines.push(
        `${idx}. **[${REVIEW_KIND_LABELS[item.kind]}]** \`${file}:${range}\`${item.stepIndex !== undefined ? `（步骤 #${item.stepIndex + 1}）` : ""}`
      );
      lines.push(`   - 审查意见：${item.comment}`);
      if (item.codeSnippet?.trim()) {
        const snippet = item.codeSnippet.trim().split(/\r?\n/).slice(0, 8).join("\n");
        lines.push("   ```", snippet, "   ```");
      }
      idx++;
    }
    lines.push("");
  }

  lines.push("修复完成后请运行相关类型检查与单元测试，并逐条说明每项批注的改动位置与验证结果。");
  return lines.join("\n").trim();
}
