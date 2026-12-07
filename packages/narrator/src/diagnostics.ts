import type {
  CodeGraph,
  TourStep,
  TrajectoryAntiPattern,
  TrajectoryHealthReport
} from "@thought-tour/shared";

function stableArgsKey(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v !== undefined) sorted[k] = typeof v === "string" ? v.trim() : v;
    }
    return JSON.stringify(sorted);
  }
  return "";
}

function stepSignature(step: TourStep): string | null {
  if (step.actionKind === "thought" || step.actionKind === "summary") {
    if (!step.toolName || step.toolName === "propose_edit") return null;
  }
  const tool = step.toolName || step.actionKind;
  const args = stableArgsKey(step.toolArgs ?? { file: step.primaryFile ?? "" });
  return `${tool}:${args}`;
}

function looksLikeToolError(step: TourStep): boolean {
  const summary = step.toolSummary ?? "";
  const preview = step.toolOutputPreview ?? "";
  if (summary === "Tool request rejected") return true;
  if (/^(?:\[Loop Guard:[^\n]+\]\s*)?The (?:requested path is outside|tool arguments or requested file)/i.test(preview)) {
    return true;
  }
  return /(?:Symbol not found in code graph|Module is not present in the code graph|not present in the code graph|ENOENT|exit code [1-9]\d*)/i.test(
    preview
  );
}

/**
 * Computes a deterministic trajectory health scorecard and detects coding-agent anti-patterns
 * (Doom Loops, sequential read_file paging, unverified hub edits, and tool error streaks).
 */
export function analyzeTrajectoryDiagnostics(
  steps: readonly TourStep[],
  graph?: CodeGraph | null
): TrajectoryHealthReport {
  if (!steps.length) {
    return {
      score: 100,
      duplicateCallCount: 0,
      duplicateCallRatio: 0,
      blindPagingCount: 0,
      unverifiedHubEdits: 0,
      toolErrorCount: 0,
      antiPatterns: []
    };
  }

  const nodeMap = new Map(graph?.nodes.map((n) => [n.id, n]) ?? []);
  const antiPatterns: TrajectoryAntiPattern[] = [];

  // 1. Doom-loop / duplicate call detection
  const seenCalls = new Map<string, number[]>();
  let toolStepsCount = 0;
  let duplicateCallCount = 0;
  for (const step of steps) {
    const sig = stepSignature(step);
    if (!sig) continue;
    toolStepsCount++;
    const indices = seenCalls.get(sig) ?? [];
    if (indices.length > 0) duplicateCallCount++;
    indices.push(step.index);
    seenCalls.set(sig, indices);
  }

  for (const [sig, indices] of seenCalls.entries()) {
    if (indices.length < 2) continue;
    let closeRepeat = false;
    for (let i = 1; i < indices.length; i++) {
      if (indices[i] - indices[i - 1] <= 6) {
        closeRepeat = true;
        break;
      }
    }
    if (closeRepeat || indices.length >= 3) {
      const files = [...new Set(indices.map((i) => steps[i]?.primaryFile).filter((f): f is string => Boolean(f)))];
      const toolLabel = sig.split(":")[0];
      antiPatterns.push({
        kind: "doom_loop",
        severity: indices.length >= 3 ? "high" : "medium",
        title: `重复调用 ${toolLabel} (${indices.length} 次)`,
        detail: `步骤 ${indices.map((i) => `#${i + 1}`).join("、")} 使用相同参数重复执行 ${toolLabel}，产生冗余探索消耗。`,
        stepIndices: indices,
        files,
        recommendation: "复用已读符号或改用 find_references / pack_context 转向未访问的调用方或模块。"
      });
    }
  }

  // 2. Blind sequential read_file paging when AST symbol index exists
  let blindPagingCount = 0;
  let runFile: string | undefined;
  let runSteps: number[] = [];
  const flushPagingRun = () => {
    if (!runFile || runSteps.length < 3) {
      runFile = undefined;
      runSteps = [];
      return;
    }
    const symCount = nodeMap.get(runFile)?.symbols.length ?? 0;
    if (symCount >= 2 || runSteps.length >= 4) {
      blindPagingCount++;
      antiPatterns.push({
        kind: "blind_paging",
        severity: "medium",
        title: `连续整文件翻页读取 ${runFile} (${runSteps.length} 步)`,
        detail: `步骤 #${runSteps[0] + 1}–#${runSteps[runSteps.length - 1] + 1} 连续对同一文件分段 read_file${symCount ? `（该文件含 ${symCount} 个 AST 符号）` : ""}。`,
        stepIndices: [...runSteps],
        files: [runFile],
        recommendation: "优先使用 read_symbol 按符号边界精准读取，并用 find_references 定位跨文件调用链。"
      });
    }
    runFile = undefined;
    runSteps = [];
  };

  for (const step of steps) {
    const isPlainFileRead =
      step.actionKind === "read" &&
      step.toolName !== "read_symbol" &&
      step.toolName !== "inspect_dependencies" &&
      Boolean(step.primaryFile);
    if (isPlainFileRead && step.primaryFile === runFile) {
      runSteps.push(step.index);
    } else if (isPlainFileRead && step.primaryFile) {
      flushPagingRun();
      runFile = step.primaryFile;
      runSteps = [step.index];
    } else {
      flushPagingRun();
    }
  }
  flushPagingRun();

  // 3. Unverified high-fan-out hub edits
  let unverifiedHubEdits = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const isEdit = step.phase === "edit" || step.actionKind === "edit" || step.actionKind === "write";
    if (!isEdit) continue;
    const file = step.primaryFile || step.targetFiles[0];
    if (!file) continue;
    const node = nodeMap.get(file);
    const fanOut = Math.max(node?.inDegree ?? 0, step.blastRadiusFiles.length);
    if (fanOut < 3) continue;

    const downstreamSet = new Set(step.blastRadiusFiles);
    let verifiedAfter = false;
    for (let j = i + 1; j < steps.length; j++) {
      const later = steps[j];
      if (
        later.phase === "command" ||
        later.actionKind === "bash" ||
        later.actionKind === "deps" ||
        later.toolName === "find_references" ||
        later.toolName === "inspect_dependencies"
      ) {
        verifiedAfter = true;
        break;
      }
      if (later.primaryFile && downstreamSet.has(later.primaryFile)) {
        verifiedAfter = true;
        break;
      }
    }

    if (!verifiedAfter) {
      unverifiedHubEdits++;
      antiPatterns.push({
        kind: "unverified_hub_edit",
        severity: "high",
        title: `高扇出枢纽文件修改后未核对影响面 (${file})`,
        detail: `步骤 #${step.index + 1} 修改了被 ${fanOut} 个上游/下游依赖的核心节点 ${file}，后续未追踪调用方也未运行检查命令。`,
        stepIndices: [step.index],
        files: [file],
        recommendation: "修改高扇出模块后应执行 find_references / inspect_dependencies 核对调用方契约，或运行测试验证回归。"
      });
    }
  }

  // 4. Consecutive tool errors
  let toolErrorCount = 0;
  let errorRun: number[] = [];
  const flushErrorRun = () => {
    if (errorRun.length >= 2) {
      const files = [...new Set(errorRun.map((i) => steps[i]?.primaryFile).filter((f): f is string => Boolean(f)))];
      antiPatterns.push({
        kind: "tool_error_streak",
        severity: errorRun.length >= 3 ? "high" : "medium",
        title: `连续工具调用失败 (${errorRun.length} 步)`,
        detail: `步骤 #${errorRun[0] + 1}–#${errorRun[errorRun.length - 1] + 1} 连续触发工具报错或路径拒绝，未及时调整检索策略。`,
        stepIndices: [...errorRun],
        files,
        recommendation: "遇到路径/符号未命中时先用 get_repo_overview 或 find_symbol 确认精确名称与目录。"
      });
    }
    errorRun = [];
  };

  for (const step of steps) {
    if (looksLikeToolError(step)) {
      toolErrorCount++;
      errorRun.push(step.index);
    } else {
      flushErrorRun();
    }
  }
  flushErrorRun();

  let penalty = 0;
  for (const ap of antiPatterns) {
    penalty += ap.severity === "high" ? 18 : ap.severity === "medium" ? 10 : 5;
  }
  const duplicateCallRatio = toolStepsCount > 0 ? Number((duplicateCallCount / toolStepsCount).toFixed(3)) : 0;
  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));

  return {
    score,
    duplicateCallCount,
    duplicateCallRatio,
    blindPagingCount,
    unverifiedHubEdits,
    toolErrorCount,
    antiPatterns
  };
}
