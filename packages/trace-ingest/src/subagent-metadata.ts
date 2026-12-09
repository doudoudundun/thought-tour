import { pruneNoiseSteps, type SubagentRunStatus, type SubagentRunSummary } from "@thought-tour/shared";
import { setStepDelegation, type ParsedAgentSession } from "./session-accumulator.js";

export const MAX_CHILD_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_SUBAGENT_DEPTH = 3;
export const MAX_CHILD_LOGS = 40;

export function compactSubagentSummary(text: string): string {
  return text.trim().slice(0, 2000);
}

export function subagentStatus(value: unknown): SubagentRunStatus | undefined {
  switch (typeof value === "string" ? value.toLowerCase().replace(/[- ]/g, "_") : "") {
    case "completed": case "success": case "succeeded": case "done": return "completed";
    case "running": case "pending": case "queued": case "started": case "async_launched": return "running";
    case "failed": case "error": return "failed";
    case "killed": case "cancelled": case "canceled": case "shutdown": return "killed";
    default: return undefined;
  }
}

export function updateSubagentDelegations(parsed: ParsedAgentSession): ParsedAgentSession {
  const runs = new Map(parsed.subagentRuns?.map((run) => [run.id, run]));
  for (const step of parsed.steps) {
    if (!step.delegation) continue;
    const run = runs.get(step.delegation.runId);
    if (run) setStepDelegation(step, run);
  }
  return parsed;
}

export function summarizeChildLog(parsed: ParsedAgentSession): Pick<
  SubagentRunSummary, "stepCount" | "fileCount" | "editedFiles" | "totalAdditions" | "totalDeletions" | "summary"
> {
  const { steps } = pruneNoiseSteps(parsed.steps);
  const files = new Set<string>();
  const editedFiles = new Set<string>();
  let totalAdditions = 0;
  let totalDeletions = 0;
  let summary: string | undefined;
  for (const step of steps) {
    if (step.actionKind === "summary" && step.assistantText) summary = step.assistantText;
    for (const file of step.targetFiles) files.add(file);
    if (step.actionKind !== "edit" && step.actionKind !== "write") continue;
    for (const file of step.editDiff?.files ?? []) {
      files.add(file.filePath);
      editedFiles.add(file.filePath);
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
    }
    for (const file of step.targetFiles) editedFiles.add(file);
  }
  return {
    stepCount: steps.length,
    fileCount: files.size,
    editedFiles: [...editedFiles],
    totalAdditions,
    totalDeletions,
    summary: summary ? compactSubagentSummary(summary) : undefined
  };
}
