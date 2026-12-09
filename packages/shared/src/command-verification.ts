import type {
  CommandFailureLocation,
  CommandVerificationKind,
  CommandVerificationStatus,
  StepCommandVerification,
  TourStep
} from "./types.js";

export interface AnalyzeCommandVerificationInput {
  command?: string;
  toolArgs?: Record<string, unknown>;
  output?: string;
  exitCode?: number;
  status?: string;
  normalizePath?: (rawPath: string) => string | undefined;
}

const TEST_CMD_RE =
  /\b(?:vitest|jest|pytest|unittest|mocha|ava|tap|playwright|cypress|rspec|phpunit|ctest|go\s+test|cargo\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test(?::[a-z0-9_-]+)?)\b/i;
const TYPECHECK_CMD_RE =
  /\b(?:tsc\b|typecheck|type-check|mypy|pyright|basedpyright|cargo\s+check|flow\s+check)\b/i;
const BUILD_CMD_RE =
  /\b(?:vite\s+build|tsup|esbuild|webpack|rollup|cargo\s+build|go\s+build|gradle\s+build|mvn\s+(?:package|compile)|make\b|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?build(?::[a-z0-9_-]+)?)\b/i;
const LINT_CMD_RE =
  /\b(?:eslint|ruff|flake8|pylint|biome|prettier|oxlint|clippy|golangci-lint|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?lint)\b/i;
const GIT_CMD_RE = /^\s*git\s+/i;

const EXIT_CODE_PATTERNS = [
  /Command exited with code\s+(-?\d+)/i,
  /Process exited with code\s+(-?\d+)/i,
  /\bexit(?:ed)?\s+(?:with\s+)?(?:status|code)\s*[:=]?\s*(-?\d+)/i,
  /LASTEXITCODE\s*[:=]\s*(-?\d+)/i
];

const FAILURE_OUTPUT_RE =
  /(?:^|\n)\s*(?:FAIL\b|FAILED\b|ERROR\b|ERR_PNPM|ELIFECYCLE|Traceback \(most recent call last\)|AssertionError\b|SyntaxError:|TypeError:|ReferenceError:|RangeError:|Build failed|Command failed|Compilation failed|error TS\d+:|error\[E\d+\]:)/m;

const PASS_OUTPUT_RE =
  /(?:\bAll tests passed\b|\btest result:\s*ok\b|\b0 errors\b|\bbuilt in \d|\bPASS\s+[^\s]|\b\d+\s+passed\b(?!.*\b[1-9]\d*\s+failed\b))/i;

function extractCommandText(input: AnalyzeCommandVerificationInput): string {
  if (input.command?.trim()) return input.command.trim();
  const args = input.toolArgs;
  if (!args) return "";
  for (const key of ["command", "CommandLine", "cmd", "script"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const joined = val.filter((item): item is string => typeof item === "string").join(" ").trim();
      if (joined) return joined;
    }
  }
  return "";
}

function classifyKind(command: string, output: string): CommandVerificationKind {
  if (TEST_CMD_RE.test(command)) return "test";
  if (TYPECHECK_CMD_RE.test(command)) return "typecheck";
  if (BUILD_CMD_RE.test(command)) return "build";
  if (LINT_CMD_RE.test(command)) return "lint";
  if (GIT_CMD_RE.test(command)) return "git";
  if (/\b(?:Test Files|PASS |FAIL |pytest|passed,\s*\d+\s*failed)\b/.test(output)) return "test";
  if (/\berror TS\d+:/.test(output)) return "typecheck";
  return "command";
}

function parseExitCode(explicit: number | undefined, output: string): number | undefined {
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return Math.trunc(explicit);
  }
  for (const pattern of EXIT_CODE_PATTERNS) {
    const match = pattern.exec(output);
    if (match) {
      const code = Number(match[1]);
      if (Number.isFinite(code)) return Math.trunc(code);
    }
  }
  return undefined;
}

function parseCounts(output: string): { passedCount?: number; failedCount?: number } {
  let passedCount: number | undefined;
  let failedCount: number | undefined;

  // Vitest / Jest: "Tests  2 failed | 21 passed (23)" or "Tests: 2 failed, 10 passed"
  const vitestTests = /\bTests?\s*:?\s*(?:(\d+)\s+failed(?:\s*[|,]\s*)?)?(?:(\d+)\s+passed)?/i.exec(output);
  if (vitestTests && (vitestTests[1] || vitestTests[2])) {
    if (vitestTests[1]) failedCount = Number(vitestTests[1]);
    if (vitestTests[2]) passedCount = Number(vitestTests[2]);
  }

  // Pytest / Cargo: "2 failed, 14 passed" or "12 passed; 0 failed"
  if (passedCount === undefined) {
    const mPass = /\b(\d+)\s+passed\b/i.exec(output);
    if (mPass) passedCount = Number(mPass[1]);
  }
  if (failedCount === undefined) {
    const mFail = /\b(\d+)\s+failed\b/i.exec(output);
    if (mFail) failedCount = Number(mFail[1]);
  }

  // TypeScript errors: "Found 3 errors" or count of "error TSxxxx:"
  if (failedCount === undefined) {
    const tsFound = /Found\s+(\d+)\s+errors?\b/i.exec(output);
    if (tsFound) {
      failedCount = Number(tsFound[1]);
    } else {
      const tsMatches = output.match(/error TS\d+:/g);
      if (tsMatches?.length) failedCount = tsMatches.length;
    }
  }

  return { passedCount, failedCount };
}

function normalizeLocationPath(
  rawPath: string,
  normalizePath?: (raw: string) => string | undefined
): string | undefined {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("node_modules/") || cleaned.startsWith("node:")) return undefined;
  if (!/\.[a-z0-9]{1,8}$/i.test(cleaned)) return undefined;
  if (normalizePath) {
    const normalized = normalizePath(cleaned);
    if (normalized) return normalized;
  }
  // Keep repo-relative-looking paths; avoid exposing external drive-root paths unless normalizePath accepted them.
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith("/")) {
    const marker = cleaned.match(/\/((?:apps|packages|src|lib|tests?|scripts|traceperf)\/[^:\s)]+)$/i);
    return marker ? marker[1] : undefined;
  }
  return cleaned;
}

export function extractCommandFailureLocations(
  output: string,
  normalizePath?: (raw: string) => string | undefined,
  maxLocations = 10
): CommandFailureLocation[] {
  if (!output.trim()) return [];
  const locations: CommandFailureLocation[] = [];
  const seen = new Set<string>();

  const pushLoc = (rawFile: string, lineStr?: string, colStr?: string, message?: string) => {
    if (locations.length >= maxLocations) return;
    const file = normalizeLocationPath(rawFile, normalizePath);
    if (!file) return;
    const line = lineStr ? Number(lineStr) : undefined;
    const column = colStr ? Number(colStr) : undefined;
    const safeLine = line && Number.isFinite(line) && line > 0 ? Math.trunc(line) : undefined;
    const safeCol = column && Number.isFinite(column) && column > 0 ? Math.trunc(column) : undefined;
    const key = `${file}:${safeLine ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cleanMsg = message?.trim().replace(/\s+/g, " ").slice(0, 140) || undefined;
    locations.push({
      file,
      ...(safeLine ? { line: safeLine } : {}),
      ...(safeCol ? { column: safeCol } : {}),
      ...(cleanMsg ? { message: cleanMsg } : {})
    });
  };

  for (const rawLine of output.split(/\r?\n/)) {
    if (locations.length >= maxLocations) break;
    const line = rawLine.trim();
    if (!line) continue;

    // 1. TypeScript: path/file.ts(42,10): error TS2345: ...
    const tsParen = /^([^\s(]+\.[a-z0-9]{1,8})\((\d+),(\d+)\):\s*(error\s+TS\d+:.*)$/i.exec(line);
    if (tsParen) {
      pushLoc(tsParen[1], tsParen[2], tsParen[3], tsParen[4]);
      continue;
    }

    // 2. Python traceback: File "path/file.py", line 42, in func
    const pyFile = /File\s+"([^"]+\.py)",\s+line\s+(\d+)(?:,\s+in\s+([^\s]+))?/i.exec(line);
    if (pyFile) {
      pushLoc(pyFile[1], pyFile[2], undefined, pyFile[3] ? `in ${pyFile[3]}` : undefined);
      continue;
    }

    // 3. Vitest / Node stack / ESLint / Rust / Go: (path/file.ts:42:10) or ❯ path/file.ts:42:10 or --> src/main.rs:42:10
    const colonLoc =
      /(?:^|[\s(❯>]|-->\s*)([A-Za-z0-9_./\\-]+\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|cpp|cc|c|h|cs|rb|php|vue|svelte|css)):(\d+)(?::(\d+))?(?:\)?\s*[:-]?\s*(.*))?$/i.exec(
        line
      );
    if (colonLoc) {
      pushLoc(colonLoc[1], colonLoc[2], colonLoc[3], colonLoc[4]);
    }
  }

  return locations;
}

function kindLabelZh(kind: CommandVerificationKind): string {
  switch (kind) {
    case "test":
      return "测试";
    case "typecheck":
      return "类型检查";
    case "build":
      return "构建";
    case "lint":
      return "代码检查";
    case "git":
      return "Git 命令";
    default:
      return "命令";
  }
}

export function analyzeCommandVerification(
  input: AnalyzeCommandVerificationInput
): StepCommandVerification | null {
  const command = extractCommandText(input);
  const output = (input.output ?? "").trim();
  if (!command && !output) return null;

  const kind = classifyKind(command, output);
  const exitCode = parseExitCode(input.exitCode, output);
  const { passedCount, failedCount } = parseCounts(output);

  const explicitFailed =
    input.status === "failed" ||
    (exitCode !== undefined && exitCode !== 0) ||
    (failedCount !== undefined && failedCount > 0) ||
    FAILURE_OUTPUT_RE.test(output);

  let status: CommandVerificationStatus = "neutral";
  if (explicitFailed) {
    status = "failed";
  } else if (
    (kind === "test" || kind === "typecheck" || kind === "build" || kind === "lint") &&
    (exitCode === 0 || (passedCount !== undefined && passedCount > 0) || PASS_OUTPUT_RE.test(output))
  ) {
    status = "passed";
  } else if (exitCode === 0 && passedCount !== undefined && passedCount > 0) {
    status = "passed";
  }

  const failureLocations =
    status === "failed" ? extractCommandFailureLocations(output, input.normalizePath) : undefined;

  const label = kindLabelZh(kind);
  let summary: string;
  if (status === "failed") {
    if (failedCount && passedCount) {
      summary = `${label}失败（${failedCount} 项失败，${passedCount} 项通过）`;
    } else if (failedCount) {
      summary = `${label}失败（${failedCount} 处错误/失败）`;
    } else if (exitCode !== undefined && exitCode !== 0) {
      summary = `${label}失败（退出码 ${exitCode}）`;
    } else {
      summary = `${label}失败`;
    }
  } else if (status === "passed") {
    if (passedCount) {
      summary = `${label}通过（${passedCount} 项通过）`;
    } else {
      summary = `${label}通过`;
    }
  } else {
    summary = exitCode === 0 ? `${label}执行完成` : `${label}已执行`;
  }

  return {
    status,
    kind,
    command: command.slice(0, 260),
    ...(exitCode !== undefined ? { exitCode } : {}),
    summary,
    ...(passedCount !== undefined ? { passedCount } : {}),
    ...(failedCount !== undefined ? { failedCount } : {}),
    ...(failureLocations?.length ? { failureLocations } : {})
  };
}

/**
 * Resolve persisted `step.commandVerification` or compute it on demand for backward compatibility.
 */
export function resolveStepCommandVerification(
  step: Pick<TourStep, "actionKind" | "toolArgs" | "toolSummary" | "toolOutputPreview" | "commandVerification">,
  normalizePath?: (rawPath: string) => string | undefined
): StepCommandVerification | null {
  if (step.commandVerification) return step.commandVerification;
  if (step.actionKind !== "bash") return null;
  return analyzeCommandVerification({
    toolArgs: step.toolArgs,
    command: step.toolSummary,
    output: step.toolOutputPreview,
    normalizePath
  });
}
