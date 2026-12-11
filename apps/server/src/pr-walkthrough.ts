import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  hasSecretPathSegment,
  parseUnifiedDiff,
  type ReviewAnnotation,
  type ReviewAnnotationKind,
  type StepFileEditDiff,
  type WorkspaceGitDiffResponse
} from "@thought-tour/shared";
import type { GitWalkthroughPlan } from "./git-walkthrough.js";

const execFileAsync = promisify(execFile);

export interface ParsedPrIdentifier {
  number: string;
  repo?: string;
}

export interface PrMetadata {
  number: number;
  title: string;
  url?: string;
  author?: string;
  baseRefName?: string;
  headRefName?: string;
  body?: string;
}

export type ExecCommandFn = (
  file: string,
  args: string[],
  options: { cwd: string; maxBuffer: number; timeout: number }
) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: ExecCommandFn = async (file, args, options) => {
  const res = await execFileAsync(file, args, { ...options, encoding: "utf8" });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})(?:\/(?:files|commits|checks)?)?(?:[?#].*)?$/i;

/**
 * Strictly parses a GitHub PR number (`123`, `#123`) or GitHub Pull Request URL.
 * Rejects flags (`--...`), shell metacharacters, and non-GitHub hosts.
 */
export function parsePrIdentifier(raw: string): ParsedPrIdentifier | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("\0") || trimmed.length > 256) {
    return null;
  }
  const numMatch = /^#?(\d{1,7})$/.exec(trimmed);
  if (numMatch) {
    return { number: numMatch[1] };
  }
  const urlMatch = PR_URL_RE.exec(trimmed);
  if (urlMatch) {
    return { repo: urlMatch[1], number: urlMatch[2] };
  }
  return null;
}

/**
 * Fetches PR metadata and unified diff safely via `gh` CLI (with a `git fetch` fallback),
 * filters out secret paths, and redacts configured secrets before parsing.
 */
export async function resolvePrDiffAndMetadata(
  repoRoot: string,
  prInput: string,
  redact: (text: string) => string,
  execFn: ExecCommandFn = defaultExec
): Promise<{ diffResp: WorkspaceGitDiffResponse; pr: PrMetadata }> {
  const parsed = parsePrIdentifier(prInput);
  if (!parsed) {
    throw new Error(`无效的 GitHub PR 编号或链接："${prInput}"（支持如 123、#123 或 https://github.com/owner/repo/pull/123）`);
  }

  const repoArgs = parsed.repo ? ["-R", parsed.repo] : [];
  let pr: PrMetadata = {
    number: Number(parsed.number),
    title: `PR #${parsed.number}`
  };
  let rawDiff = "";

  try {
    const viewRes = await execFn(
      "gh",
      [
        "pr",
        "view",
        parsed.number,
        ...repoArgs,
        "--json",
        "number,title,body,baseRefName,headRefName,url,author"
      ],
      { cwd: repoRoot, maxBuffer: 4 * 1024 * 1024, timeout: 20_000 }
    );
    const meta = JSON.parse(viewRes.stdout) as {
      number?: number;
      title?: string;
      body?: string;
      baseRefName?: string;
      headRefName?: string;
      url?: string;
      author?: { login?: string };
    };
    pr = {
      number: typeof meta.number === "number" ? meta.number : Number(parsed.number),
      title: redact((meta.title || `PR #${parsed.number}`).trim()).slice(0, 140),
      ...(meta.url ? { url: meta.url } : {}),
      ...(meta.author?.login ? { author: meta.author.login } : {}),
      ...(meta.baseRefName ? { baseRefName: meta.baseRefName } : {}),
      ...(meta.headRefName ? { headRefName: meta.headRefName } : {}),
      ...(meta.body ? { body: redact(meta.body).slice(0, 2000) } : {})
    };

    const diffRes = await execFn(
      "gh",
      ["pr", "diff", parsed.number, ...repoArgs],
      { cwd: repoRoot, maxBuffer: 12 * 1024 * 1024, timeout: 30_000 }
    );
    rawDiff = diffRes.stdout;
  } catch (ghErr) {
    // Fallback: try fetching `pull/<num>/head` via git when gh CLI is unavailable
    try {
      await execFn(
        "git",
        ["fetch", "origin", `pull/${parsed.number}/head:refs/remotes/origin/pr/${parsed.number}`],
        { cwd: repoRoot, maxBuffer: 2 * 1024 * 1024, timeout: 30_000 }
      );
      const baseRef = await execFn(
        "git",
        ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        { cwd: repoRoot, maxBuffer: 64 * 1024, timeout: 5_000 }
      )
        .then((r) => r.stdout.trim() || "origin/main")
        .catch(() => "origin/main");
      const diffRes = await execFn(
        "git",
        ["diff", "--no-color", "--unified=3", `${baseRef}...origin/pr/${parsed.number}`],
        { cwd: repoRoot, maxBuffer: 12 * 1024 * 1024, timeout: 20_000 }
      );
      rawDiff = diffRes.stdout;
      pr.baseRefName = baseRef;
      pr.headRefName = `pr/${parsed.number}`;
    } catch {
      const detail = ghErr instanceof Error ? redact(ghErr.message).slice(0, 200) : "";
      throw new Error(
        `无法获取 PR #${parsed.number} 的差异（请确认已安装并登录 GitHub CLI \`gh\`，或本地仓库配置了可拉取 PR 的 origin 远程）${detail ? `：${detail}` : ""}`
      );
    }
  }

  const redactedDiff = redact(rawDiff);
  const parsedDiff = parseUnifiedDiff(redactedDiff);
  const safeFiles = (parsedDiff?.files ?? []).filter(
    (f) => f.filePath && !hasSecretPathSegment(f.filePath)
  );

  if (!safeFiles.length) {
    throw new Error(`PR #${parsed.number} 中没有可用于生成导览的非敏感代码改动。`);
  }

  const totalAdditions = safeFiles.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = safeFiles.reduce((sum, f) => sum + f.deletions, 0);

  const diffResp: WorkspaceGitDiffResponse = {
    repoRoot,
    available: true,
    scope: "ref",
    ref: pr.baseRefName && pr.headRefName ? `${pr.baseRefName}...${pr.headRefName}` : `PR#${pr.number}`,
    branch: pr.headRefName,
    diff: {
      files: safeFiles,
      totalAdditions,
      totalDeletions,
      unifiedDiff: redactedDiff.slice(0, 120_000)
    }
  };

  return { diffResp, pr };
}

/**
 * Formats a topological Git/PR walkthrough plan into a concise GitHub PR summary comment.
 */
export function formatPrWalkthroughComment(
  plan: GitWalkthroughPlan,
  options: { pr?: PrMetadata; artifactName?: string } = {}
): string {
  const lines: string[] = [
    "<!-- thought-tour-pr-walkthrough -->",
    `## 🧭 ThoughtTour PR 拓扑导览${options.pr ? ` · #${options.pr.number} ${options.pr.title}` : ""}`,
    "",
    `> 共 **${plan.summary.totalFiles}** 个变更文件（\`+${plan.summary.totalAdditions}\` / \`-${plan.summary.totalDeletions}\`），已按「契约/配置 → 上游优先核心逻辑 → 入口/UI → 测试」自动排序：`,
    ""
  ];

  plan.steps.forEach((step, idx) => {
    const file = step.primaryFile || step.toolSummary;
    const tag = step.transitionLabel ? `\`${step.transitionLabel}\`` : "";
    const hubWarn = step.narrator.pitfalls?.some((p) => p.includes("高扇入"))
      ? " ⚠️ **高扇入枢纽**"
      : "";
    lines.push(`${idx + 1}. ${tag} **\`${file}\`**${hubWarn} — ${step.narrator.whatFound}`);
  });

  lines.push("");
  if (options.artifactName) {
    lines.push(
      `📦 **离线交互式 HTML 导览包**：请在本次 Workflow Run 的 Artifacts 中下载 \`${options.artifactName}\`（双击离线浏览，支持行内批注并可拖回 ThoughtTour 桌面端/Web 自动合并派发修复）。`
    );
    lines.push("");
  }
  lines.push("_Generated headlessly by [ThoughtTour](https://github.com/doudoudundun/thought-tour)_");
  return lines.join("\n");
}

export interface GitHubPendingReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  start_line?: number;
  start_side?: "RIGHT";
  body: string;
}

export interface GitHubPendingReviewPayload {
  body: string;
  comments: GitHubPendingReviewComment[];
  inlineCount: number;
  summaryCount: number;
  totalCount: number;
}

export interface SubmitGitHubPendingReviewResult {
  dryRun: boolean;
  pr: PrMetadata;
  repoFullName?: string;
  reviewId?: number;
  reviewUrl?: string;
  payload: GitHubPendingReviewPayload;
}

const REVIEW_KIND_LABEL_ZH: Record<ReviewAnnotationKind, string> = {
  bug: "🔴 缺陷 Bug",
  risk: "🟠 风险 Risk",
  suggestion: "💡 建议 Suggestion",
  question: "❓ 疑问 Question"
};

function normFile(file: string): string {
  return file.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

/**
 * Maps unresolved review annotations onto GitHub Pull Request Pending Review inline comments
 * when their target lines fall inside a PR diff hunk, rolling any off-hunk annotations into the
 * review body so zero review items are ever lost.
 */
export function buildGitHubPendingReviewPayload(
  annotations: readonly ReviewAnnotation[],
  diffFiles: readonly StepFileEditDiff[],
  options: { sessionTitle?: string; redact?: (text: string) => string } = {}
): GitHubPendingReviewPayload {
  const redact = options.redact ?? ((t: string) => t);
  const open = annotations.filter((a) => !a.resolved && a.file && !hasSecretPathSegment(a.file));
  const diffByFile = new Map<string, StepFileEditDiff>();
  for (const f of diffFiles) {
    diffByFile.set(normFile(f.filePath), f);
  }

  const comments: GitHubPendingReviewComment[] = [];
  const summaryOnly: ReviewAnnotation[] = [];

  for (const ann of open) {
    const filePath = normFile(ann.file);
    const startLine = Math.max(1, ann.startLine);
    const endLine = Math.max(startLine, ann.endLine);
    const diff = diffByFile.get(filePath);
    const label = REVIEW_KIND_LABEL_ZH[ann.kind] ?? ann.kind;
    const authorSuffix = ann.author ? ` · _@${ann.author.replace(/^@/, "")}_` : "";
    const commentText = redact(ann.comment.trim());

    let matchedHunk: StepFileEditDiff["hunks"][number] | undefined;
    if (diff && diff.changeKind !== "delete") {
      matchedHunk = diff.hunks.find((h) =>
        h.lines.some((l) => l.kind !== "del" && l.newLine === endLine)
      );
    }

    if (matchedHunk) {
      const startInSameHunk =
        startLine < endLine &&
        matchedHunk.lines.some((l) => l.kind !== "del" && l.newLine === startLine);
      comments.push({
        path: filePath,
        line: endLine,
        side: "RIGHT",
        ...(startInSameHunk ? { start_line: startLine, start_side: "RIGHT" as const } : {}),
        body: `**[${label}]**${authorSuffix}\n\n${commentText}`
      });
    } else {
      summaryOnly.push(ann);
    }
  }

  const bodyLines: string[] = [
    `## 🧭 ThoughtTour PR 审查草稿${options.sessionTitle ? ` · ${redact(options.sessionTitle)}` : ""}`,
    "",
    `共整理 **${open.length}** 条未解决审查意见（其中 **${comments.length}** 条已精准挂载到 PR Diff 行内，**${summaryOnly.length}** 条汇总于下方）。`
  ];

  if (summaryOnly.length) {
    bodyLines.push("", "### 补充审查意见（不在本次 Diff 上下文行内）");
    for (const ann of summaryOnly) {
      const range = ann.endLine > ann.startLine ? `L${ann.startLine}-L${ann.endLine}` : `L${ann.startLine}`;
      const label = REVIEW_KIND_LABEL_ZH[ann.kind] ?? ann.kind;
      const authorSuffix = ann.author ? ` · _@${ann.author.replace(/^@/, "")}_` : "";
      bodyLines.push(`- **[${label}]** \`${normFile(ann.file)}:${range}\`${authorSuffix}：${redact(ann.comment.trim())}`);
    }
  }

  bodyLines.push("", "_Draft created by [ThoughtTour](https://github.com/doudoudundun/thought-tour) — 请在 GitHub 页面复核后点击 Submit Review 发布。_");

  return {
    body: bodyLines.join("\n"),
    comments,
    inlineCount: comments.length,
    summaryCount: summaryOnly.length,
    totalCount: open.length
  };
}

export type ExecStdinFn = (
  file: string,
  args: string[],
  stdinText: string,
  options: { cwd: string; timeout: number }
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecWithStdin: ExecStdinFn = (file, args, stdinText, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Command timed out: ${file}`));
    }, options.timeout);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || `${file} exited with code ${code}`));
    });
    child.stdin.end(stdinText, "utf8");
  });

/**
 * Creates a GitHub Pull Request **PENDING** draft review (never auto-submits public comments)
 * via `gh api repos/{owner}/{repo}/pulls/{num}/reviews` using inline hunk comments + fallback summary.
 */
export async function submitGitHubPendingReview(
  repoRoot: string,
  prInput: string,
  annotations: readonly ReviewAnnotation[],
  redact: (text: string) => string,
  options: {
    sessionTitle?: string;
    dryRun?: boolean;
    execFn?: ExecCommandFn;
    execStdinFn?: ExecStdinFn;
  } = {}
): Promise<SubmitGitHubPendingReviewResult> {
  const execFn = options.execFn ?? defaultExec;
  const execStdinFn = options.execStdinFn ?? defaultExecWithStdin;
  const parsed = parsePrIdentifier(prInput);
  if (!parsed) {
    throw new Error(`无效的 GitHub PR 编号或链接："${prInput}"`);
  }

  const { diffResp, pr } = await resolvePrDiffAndMetadata(repoRoot, prInput, redact, execFn);
  const payload = buildGitHubPendingReviewPayload(annotations, diffResp.diff?.files ?? [], {
    sessionTitle: options.sessionTitle,
    redact
  });
  if (payload.totalCount === 0) {
    throw new Error("当前没有未解决的 Review 批注可推送到 GitHub PR。");
  }

  let repoFullName = parsed.repo;
  if (!repoFullName && pr.url) {
    const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\//i.exec(pr.url);
    if (m) repoFullName = m[1];
  }
  if (!repoFullName) {
    const repoView = await execFn("gh", ["repo", "view", "--json", "nameWithOwner"], {
      cwd: repoRoot,
      maxBuffer: 256 * 1024,
      timeout: 10_000
    });
    const parsedRepo = JSON.parse(repoView.stdout) as { nameWithOwner?: string };
    repoFullName = parsedRepo.nameWithOwner?.trim();
  }
  if (!repoFullName || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoFullName)) {
    throw new Error("无法解析目标 GitHub 仓库（owner/repo），请直接传入完整的 GitHub PR 链接。");
  }

  if (options.dryRun) {
    return {
      dryRun: true,
      pr,
      repoFullName,
      payload
    };
  }

  // Omitting `event` makes GitHub create a PENDING draft review for human verification before submission.
  const apiBody = JSON.stringify({
    body: payload.body,
    ...(payload.comments.length ? { comments: payload.comments } : {})
  });
  const apiRes = await execStdinFn(
    "gh",
    [
      "api",
      `repos/${repoFullName}/pulls/${pr.number}/reviews`,
      "--method",
      "POST",
      "--input",
      "-"
    ],
    apiBody,
    { cwd: repoRoot, timeout: 25_000 }
  );
  const created = JSON.parse(apiRes.stdout || "{}") as { id?: number; html_url?: string };
  return {
    dryRun: false,
    pr,
    repoFullName,
    ...(typeof created.id === "number" ? { reviewId: created.id } : {}),
    ...(created.html_url ? { reviewUrl: created.html_url } : pr.url ? { reviewUrl: pr.url } : {}),
    payload
  };
}
