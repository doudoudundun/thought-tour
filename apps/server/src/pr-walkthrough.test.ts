import { describe, expect, it } from "vitest";
import { buildGitWalkthroughPlan } from "./git-walkthrough.js";
import {
  buildGitHubPendingReviewPayload,
  formatPrWalkthroughComment,
  parsePrIdentifier,
  resolvePrDiffAndMetadata,
  submitGitHubPendingReview,
  type ExecCommandFn,
  type ExecStdinFn
} from "./pr-walkthrough.js";

describe("pr-walkthrough", () => {
  it("parses valid PR numbers and GitHub URLs while rejecting unsafe inputs", () => {
    expect(parsePrIdentifier("42")).toEqual({ number: "42" });
    expect(parsePrIdentifier("#108")).toEqual({ number: "108" });
    expect(parsePrIdentifier("https://github.com/doudoudundun/thought-tour/pull/77")).toEqual({
      repo: "doudoudundun/thought-tour",
      number: "77"
    });
    expect(parsePrIdentifier("https://github.com/org/repo/pull/99/files#diff-1")).toEqual({
      repo: "org/repo",
      number: "99"
    });

    expect(parsePrIdentifier("--exec=evil")).toBeNull();
    expect(parsePrIdentifier("https://evil.example.com/a/b/pull/1")).toBeNull();
    expect(parsePrIdentifier("abc")).toBeNull();
  });

  it("fetches PR diff via gh, filters secrets, redacts tokens, and formats PR Markdown comment", async () => {
    const mockExec: ExecCommandFn = async (cmd, args) => {
      if (cmd === "gh" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            number: 12,
            title: "Refactor auth middleware",
            baseRefName: "main",
            headRefName: "feat/auth",
            url: "https://github.com/acme/demo/pull/12",
            author: { login: "alice" }
          }),
          stderr: ""
        };
      }
      if (cmd === "gh" && args[1] === "diff") {
        return {
          stdout: [
            "diff --git a/.env b/.env",
            "--- a/.env",
            "+++ b/.env",
            "@@ -1 +1 @@",
            "+SECRET_KEY=top-secret-token-value",
            "diff --git a/src/auth.ts b/src/auth.ts",
            "--- a/src/auth.ts",
            "+++ b/src/auth.ts",
            "@@ -1,2 +1,3 @@",
            " export function verify(token: string) {",
            "-  return Boolean(token);",
            "+  // test token top-secret-token-value",
            "+  return token.trim().length > 8;",
            " }"
          ].join("\n"),
          stderr: ""
        };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const redact = (text: string) => text.replace(/top-secret-token-value/g, "[redacted]");
    const { diffResp, pr } = await resolvePrDiffAndMetadata("/repo/demo", "#12", redact, mockExec);

    expect(pr.number).toBe(12);
    expect(pr.title).toBe("Refactor auth middleware");
    expect(diffResp.diff?.files.map((f) => f.filePath)).toEqual(["src/auth.ts"]);
    expect(diffResp.diff?.unifiedDiff).not.toContain("top-secret-token-value");

    const plan = buildGitWalkthroughPlan(null, diffResp, { title: `PR #${pr.number} · ${pr.title}` });
    const comment = formatPrWalkthroughComment(plan, { pr, artifactName: "pr-walkthrough.html" });
    expect(comment).toContain("<!-- thought-tour-pr-walkthrough -->");
    expect(comment).toContain("#12 Refactor auth middleware");
    expect(comment).toContain("`src/auth.ts`");
    expect(comment).toContain("pr-walkthrough.html");
  });

  it("maps in-hunk annotations to inline GitHub Pending Review comments, rolls off-hunk ones into body, and omits event for draft safety", async () => {
    const mockExec: ExecCommandFn = async (cmd, args) => {
      if (cmd === "gh" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            number: 18,
            title: "Tighten token checks",
            url: "https://github.com/acme/demo/pull/18"
          }),
          stderr: ""
        };
      }
      if (cmd === "gh" && args[1] === "diff") {
        return {
          stdout: [
            "diff --git a/src/auth.ts b/src/auth.ts",
            "--- a/src/auth.ts",
            "+++ b/src/auth.ts",
            "@@ -10,2 +10,3 @@",
            " export function check(v: string) {",
            "-  return v.length > 0;",
            "+  if (!v.trim()) return false;",
            "+  return v.length >= 8;",
            " }"
          ].join("\n"),
          stderr: ""
        };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const captured: { body?: Record<string, unknown> } = {};
    const mockStdin: ExecStdinFn = async (_cmd, args, stdinText) => {
      expect(args).toContain("repos/acme/demo/pulls/18/reviews");
      captured.body = JSON.parse(stdinText) as Record<string, unknown>;
      return {
        stdout: JSON.stringify({ id: 901, html_url: "https://github.com/acme/demo/pull/18#pullrequestreview-901" }),
        stderr: ""
      };
    };

    const annotations = [
      {
        id: "r1",
        file: "src/auth.ts",
        startLine: 11,
        endLine: 12,
        kind: "bug" as const,
        comment: "需要兼容 unicode 空白字符",
        author: "alice",
        resolved: false,
        createdAt: "2026-12-11T00:00:00Z"
      },
      {
        id: "r2",
        file: "src/other.ts",
        startLine: 5,
        endLine: 5,
        kind: "suggestion" as const,
        comment: "建议补充单测",
        resolved: false,
        createdAt: "2026-12-11T00:01:00Z"
      },
      {
        id: "r3",
        file: ".env",
        startLine: 1,
        endLine: 1,
        kind: "risk" as const,
        comment: "secret must never be pushed",
        resolved: false,
        createdAt: "2026-12-11T00:02:00Z"
      }
    ];

    const res = await submitGitHubPendingReview("/repo/demo", "#18", annotations, (t) => t, {
      sessionTitle: "Auth PR",
      execFn: mockExec,
      execStdinFn: mockStdin
    });

    expect(res.dryRun).toBe(false);
    expect(res.reviewId).toBe(901);
    expect(res.payload.inlineCount).toBe(1);
    expect(res.payload.summaryCount).toBe(1);
    expect(res.payload.comments[0]).toMatchObject({
      path: "src/auth.ts",
      start_line: 11,
      line: 12,
      side: "RIGHT"
    });
    expect(captured.body).toBeDefined();
    // Crucial safety guarantee: no `event` field => GitHub creates a PENDING draft review
    expect(captured.body).not.toHaveProperty("event");
    expect(String(captured.body?.body)).not.toContain(".env");
    expect(buildGitHubPendingReviewPayload([], []).totalCount).toBe(0);
  });
});
