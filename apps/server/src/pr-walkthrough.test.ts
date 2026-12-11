import { describe, expect, it } from "vitest";
import { buildGitWalkthroughPlan } from "./git-walkthrough.js";
import {
  formatPrWalkthroughComment,
  parsePrIdentifier,
  resolvePrDiffAndMetadata,
  type ExecCommandFn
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
});
