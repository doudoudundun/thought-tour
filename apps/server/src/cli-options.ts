import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { validateGitDiffRef, type WorkspaceGitDiffScope } from "@thought-tour/shared";
import { parsePrIdentifier } from "./pr-walkthrough.js";

export const USAGE = [
  "Usage:",
  "  thought-tour [open] [repoPath] [--port 4318] [--home <dir>] [--dev] [--no-browser] [--no-scan]",
  "  thought-tour diff [ref] [repoPath] [--scope worktree|staged|unstaged|head|ref] [--ref <ref>] [--title <text>] [--max-steps <n>] [--port 4318] [--no-browser]",
  "  thought-tour pr <num|url> [repoPath] [--title <text>] [--max-steps <n>] [--port 4318] [--no-browser]",
  "  thought-tour pr-review <num|url> [--session <id|latest>] [--repo <dir>] [--dry-run] [--json]",
  "  thought-tour onboard [repoPath] [--title <text>] [--max-steps <n>] [--port 4318] [--no-browser]",
  "  thought-tour export [--diff [ref] | --pr <num|url> | --onboard | --session <id|latest>] [--scope worktree|staged|unstaged|head|ref] [--repo <dir>] [-o <file.html>] [--theme dark|light] [--title <text>] [--max-steps <n>] [--narrate] [--json]",
  "  thought-tour import <tour.html> [repoPath] [--repo <dir>] [--port 4318] [--home <dir>] [--no-browser]"
].join("\n");

export type CliCommand = "open" | "diff" | "export" | "import" | "onboard" | "pr" | "pr-review";

const VALID_DIFF_SCOPES = new Set<WorkspaceGitDiffScope>(["worktree", "staged", "unstaged", "head", "ref"]);

export interface CliOptions {
  command: CliCommand;
  repoRoot?: string;
  port: number;
  browser: boolean;
  webDist?: string;
  skillsDir?: string;
  configPath?: string;
  allowedOrigins?: string[];
  diffScope?: WorkspaceGitDiffScope;
  diffScopeExplicit?: boolean;
  diffRef?: string;
  prRef?: string;
  onboard?: boolean;
  sessionId?: string;
  outputPath?: string;
  importHtmlPath?: string;
  theme?: "dark" | "light";
  title?: string;
  maxSteps?: number;
  narrate?: boolean;
  dryRun?: boolean;
  jsonOutput?: boolean;
}

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = args[index];
  if (arg === flag) {
    const value = args[index + 1];
    if (!value) throw new Error(`Missing value for ${flag}`);
    return { value, nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (!value) throw new Error(`Missing value for ${flag}`);
  return { value, nextIndex: index };
}

function looksLikeDirectoryArg(raw: string): boolean {
  if (
    raw === "." ||
    raw === ".." ||
    raw.startsWith("./") ||
    raw.startsWith(".\\") ||
    raw.startsWith("../") ||
    raw.startsWith("..\\") ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(raw)
  ) {
    return true;
  }
  try {
    return existsSync(raw) && statSync(raw).isDirectory();
  } catch {
    return false;
  }
}

export function parseCli(args: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let command: CliCommand = "open";
  let rest = args;
  if (
    args[0] === "open" ||
    args[0] === "diff" ||
    args[0] === "export" ||
    args[0] === "import" ||
    args[0] === "onboard" ||
    args[0] === "pr" ||
    args[0] === "pr-review"
  ) {
    command = args[0];
    rest = args.slice(1);
  }

  let repoPath = "";
  let explicitPort: number | undefined;
  let explicitHome: string | undefined;
  let devFlag = false;
  let browser = command !== "export" && command !== "pr-review";
  let noScan = false;
  let webDist: string | undefined;
  let skillsDir: string | undefined;
  let diffScope: WorkspaceGitDiffScope | undefined;
  let diffScopeExplicit = false;
  let diffRef: string | undefined;
  let prRef: string | undefined;
  let onboard = false;
  let sessionId: string | undefined;
  let outputPath: string | undefined;
  let importHtmlPath: string | undefined;
  let theme: "dark" | "light" | undefined;
  let title: string | undefined;
  let maxSteps: number | undefined;
  let narrate = false;
  let dryRun = false;
  let jsonOutput = false;

  const positionals: string[] = [];

  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--no-browser") browser = false;
    else if (arg === "--no-scan") noScan = true;
    else if (arg === "--dev") devFlag = true;
    else if (arg === "--json") jsonOutput = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--narrate" || arg === "--llm") narrate = true;
    else if (arg === "--onboard") onboard = true;
    else if (arg === "--pr" || arg.startsWith("--pr=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--pr");
      index = nextIndex;
      if (!parsePrIdentifier(value)) throw new Error("Invalid --pr value");
      prRef = value.trim();
    }
    else if (arg === "--staged") {
      diffScope = "staged";
      diffScopeExplicit = true;
    } else if (arg === "--unstaged") {
      diffScope = "unstaged";
      diffScopeExplicit = true;
    } else if (arg === "--head") {
      diffScope = "head";
      diffScopeExplicit = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--port");
      index = nextIndex;
      if (!/^\d+$/.test(value) || Number(value) > 65_535) throw new Error("Invalid --port value");
      explicitPort = Number(value);
    } else if (arg === "--home" || arg.startsWith("--home=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--home");
      index = nextIndex;
      explicitHome = resolve(value);
    } else if (arg === "--web-dist" || arg.startsWith("--web-dist=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--web-dist");
      index = nextIndex;
      webDist = resolve(value);
    } else if (arg === "--skills-dir" || arg.startsWith("--skills-dir=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--skills-dir");
      index = nextIndex;
      skillsDir = resolve(value);
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--repo");
      index = nextIndex;
      repoPath = value;
    } else if (arg === "--scope" || arg.startsWith("--scope=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--scope");
      index = nextIndex;
      if (!VALID_DIFF_SCOPES.has(value as WorkspaceGitDiffScope)) {
        throw new Error("Invalid --scope value");
      }
      diffScope = value as WorkspaceGitDiffScope;
      diffScopeExplicit = true;
    } else if (arg === "--ref" || arg.startsWith("--ref=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--ref");
      index = nextIndex;
      const valid = validateGitDiffRef(value);
      if (!valid) throw new Error("Invalid --ref value");
      diffRef = valid;
      diffScope = "ref";
      diffScopeExplicit = true;
    } else if (arg === "--diff" || arg.startsWith("--diff=")) {
      if (arg.startsWith("--diff=")) {
        const value = arg.slice("--diff=".length);
        const valid = validateGitDiffRef(value);
        if (!valid) throw new Error("Invalid --diff ref value");
        diffRef = valid;
        diffScope = "ref";
        diffScopeExplicit = true;
      } else {
        const next = rest[index + 1];
        if (next && !next.startsWith("-")) {
          const valid = validateGitDiffRef(next);
          if (!valid) throw new Error("Invalid --diff ref value");
          diffRef = valid;
          diffScope = "ref";
          diffScopeExplicit = true;
          index += 1;
        } else if (!diffScope) {
          diffScope = "worktree";
        }
      }
    } else if (arg === "--session" || arg.startsWith("--session=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--session");
      index = nextIndex;
      sessionId = value.trim();
      if (!sessionId) throw new Error("Invalid --session value");
    } else if (arg === "-o" || arg === "--out" || arg.startsWith("--out=") || arg.startsWith("-o=")) {
      const flag = arg.startsWith("--out") ? "--out" : "-o";
      const { value, nextIndex } = readFlagValue(rest, index, flag);
      index = nextIndex;
      outputPath = resolve(value);
    } else if (arg === "--theme" || arg.startsWith("--theme=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--theme");
      index = nextIndex;
      if (value !== "dark" && value !== "light") throw new Error("Invalid --theme value");
      theme = value;
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--title");
      index = nextIndex;
      title = value.trim().slice(0, 140);
      if (!title) throw new Error("Invalid --title value");
    } else if (arg === "--max-steps" || arg.startsWith("--max-steps=")) {
      const { value, nextIndex } = readFlagValue(rest, index, "--max-steps");
      index = nextIndex;
      const n = Number(value);
      if (!/^\d+$/.test(value) || n < 1 || n > 40) throw new Error("Invalid --max-steps value");
      maxSteps = n;
    } else if (arg.startsWith("-")) {
      throw new Error("Unexpected argument");
    } else {
      positionals.push(arg);
    }
  }

  if (command === "open") {
    if (positionals.length > 1 || (positionals.length === 1 && repoPath)) {
      throw new Error("Unexpected argument");
    }
    if (positionals[0]) repoPath = positionals[0];
  } else if (command === "diff") {
    if (positionals.length > 2) throw new Error("Unexpected argument");
    if (positionals.length === 1) {
      const first = positionals[0];
      if (!diffRef && !diffScopeExplicit && !looksLikeDirectoryArg(first)) {
        const valid = validateGitDiffRef(first);
        if (!valid) throw new Error("Invalid git diff ref");
        diffRef = valid;
        diffScope = "ref";
        diffScopeExplicit = true;
      } else if (!repoPath) {
        repoPath = first;
      } else {
        throw new Error("Unexpected argument");
      }
    } else if (positionals.length === 2) {
      if (diffRef || repoPath) throw new Error("Unexpected argument");
      const valid = validateGitDiffRef(positionals[0]);
      if (!valid) throw new Error("Invalid git diff ref");
      diffRef = valid;
      diffScope = "ref";
      diffScopeExplicit = true;
      repoPath = positionals[1];
    }
    if (!diffScope) diffScope = "worktree";
    if (diffScope === "ref" && !diffRef) throw new Error("Missing --ref for ref scope");
  } else if (command === "export") {
    if (positionals.length > 1 || (positionals.length === 1 && repoPath)) {
      throw new Error("Unexpected argument");
    }
    if (positionals[0]) repoPath = positionals[0];
    const exportModes = [
      Boolean(sessionId),
      Boolean(onboard),
      Boolean(prRef),
      Boolean(diffRef || diffScopeExplicit)
    ].filter(Boolean).length;
    if (exportModes > 1) {
      throw new Error("Cannot combine multiple export sources (--session, --onboard, --pr, --diff/--scope/--ref)");
    }
    if (!sessionId && !onboard && !prRef && !diffScope) {
      diffScope = "worktree";
    }
    if (diffScope === "ref" && !diffRef) throw new Error("Missing --ref for ref scope");
  } else if (command === "onboard") {
    if (positionals.length > 1 || (positionals.length === 1 && repoPath)) {
      throw new Error("Unexpected argument");
    }
    if (positionals[0]) repoPath = positionals[0];
    onboard = true;
  } else if (command === "pr" || command === "pr-review") {
    if (prRef) {
      if (positionals.length > 1 || (positionals.length === 1 && repoPath)) {
        throw new Error("Unexpected argument");
      }
      if (positionals[0]) repoPath = positionals[0];
    } else {
      if (positionals.length < 1 || positionals.length > 2) {
        throw new Error("Expected <pr-number|pr-url>");
      }
      if (!parsePrIdentifier(positionals[0])) {
        throw new Error("Invalid GitHub PR number or URL");
      }
      prRef = positionals[0].trim();
      if (positionals[1]) {
        if (repoPath) throw new Error("Unexpected argument");
        repoPath = positionals[1];
      }
    }
  } else if (command === "import") {
    if (positionals.length < 1 || positionals.length > 2) {
      throw new Error("Expected <tour.html> path");
    }
    importHtmlPath = resolve(positionals[0]);
    if (positionals[1]) {
      if (repoPath) throw new Error("Unexpected argument");
      repoPath = positionals[1];
    }
  }

  const devMode = devFlag || env.THOUGHT_TOUR_DEV === "1" || env.THOUGHT_TOUR_DEV === "true";

  let port: number;
  if (explicitPort !== undefined) {
    port = explicitPort;
  } else {
    const envPort = env.THOUGHT_TOUR_PORT?.trim();
    if (envPort) {
      if (!/^\d+$/.test(envPort) || Number(envPort) > 65_535) {
        throw new Error("Invalid THOUGHT_TOUR_PORT value");
      }
      port = Number(envPort);
    } else {
      port = devMode ? 4319 : 4318;
    }
  }

  const envHome = env.THOUGHT_TOUR_HOME?.trim();
  const resolvedHome =
    explicitHome ?? (envHome ? resolve(envHome) : devMode ? join(homedir(), ".thought-tour-dev") : undefined);
  const webPort = Number(env.THOUGHT_TOUR_WEB_PORT || 5173);
  const allowedOrigins =
    devMode && Number.isInteger(webPort) && webPort > 0 && webPort <= 65535
      ? ["127.0.0.1", "localhost", "[::1]"].map((host) => new URL("http://" + host + ":" + webPort).origin)
      : undefined;

  return {
    command,
    repoRoot: noScan ? undefined : resolve(repoPath || "."),
    port,
    browser,
    webDist,
    skillsDir,
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ...(resolvedHome ? { configPath: join(resolvedHome, "config.json") } : {}),
    ...(diffScope ? { diffScope } : {}),
    ...(diffScopeExplicit ? { diffScopeExplicit } : {}),
    ...(diffRef ? { diffRef } : {}),
    ...(prRef ? { prRef } : {}),
    ...(onboard ? { onboard } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(outputPath ? { outputPath } : {}),
    ...(importHtmlPath ? { importHtmlPath } : {}),
    ...(theme ? { theme } : {}),
    ...(title ? { title } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(narrate ? { narrate } : {}),
    ...(dryRun ? { dryRun } : {}),
    ...(jsonOutput ? { jsonOutput } : {})
  };
}
