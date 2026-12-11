import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  hasSecretPathSegment,
  parseUnifiedDiff,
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
