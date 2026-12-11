import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  aggregateSessionChanges,
  buildStepEditDiffFromFileEdits,
  hasSecretPathSegment,
  isNoisePath,
  parseUnifiedDiff,
  renderStepEditDiffUnified,
  type StepEditDiff,
  type StepFileEditDiff,
  type TourSession,
  type WorkspaceGitDiffResponse,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import { normalizeCandidateRepoPath, readRepositoryText } from "@thought-tour/trace-ingest";

const runGit = promisify(execFile);
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const MAX_WORKSPACE_DIFF_FILES = 60;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SAFE_GIT_REF_SEGMENT_RE = /^[A-Za-z0-9._/@^~-]+$/;

export const WORKSPACE_GIT_DIFF_SCOPES = new Set<WorkspaceGitDiffScope>([
  "worktree",
  "staged",
  "unstaged",
  "head",
  "ref"
]);

export function validateGitDiffRef(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/[\x00-\x1f\x7f\s:]/.test(trimmed) || trimmed.includes("@{")) return null;
  const rangeParts = trimmed.split(/\.{2,3}/);
  if (rangeParts.length > 2) return null;
  for (const part of rangeParts) {
    if (!part) return null;
    if (part.startsWith("-") || part.startsWith("/") || part.endsWith("/") || part.endsWith(".lock")) {
      return null;
    }
    if (part.includes("..") || part.includes("//") || !SAFE_GIT_REF_SEGMENT_RE.test(part)) {
      return null;
    }
  }
  return trimmed;
}

export interface SessionNetDiff {
  sessionId: string;
  available: boolean;
  source: "git-head" | "git-worktree" | "unavailable";
  reason?: string;
  diff: StepEditDiff | null;
  editedFiles: string[];
}

async function isSafeWorktreeFile(root: string, file: string): Promise<boolean> {
  if (hasSecretPathSegment(file) || /[\x00-\x1f\x7f:]/.test(file)) return false;
  const parts = file.split("/");
  let absolute = root;
  for (const [index, part] of parts.entries()) {
    if (process.platform === "win32" && /[. ]$/.test(part)) return false;
    absolute = join(absolute, part);
    try {
      const info = await lstat(absolute);
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return false;
      if (await realpath(absolute) !== absolute) return false;
    } catch (error) {
      // A missing file or directory can represent a tracked deletion.
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

function parseTrackedDiff(raw: string, editedFiles: readonly string[], redact: (text: string) => string): StepFileEditDiff[] {
  const gitPath = (prefix: string, file: string) => /["\\]/.test(file) ? JSON.stringify(prefix + file) : prefix + file;
  const pathsByHeader = new Map(editedFiles.map((file) => [
    redact(`diff --git ${gitPath("a/", file)} ${gitPath("b/", file)}`), file
  ]));
  return redact(raw).split(/\n(?=diff --git )/).flatMap((patch) => {
    const firstLine = patch.indexOf("\n");
    if (firstLine === -1) return [];
    const filePath = pathsByHeader.get(patch.slice(0, firstLine));
    if (!filePath) return [];
    // Use a known header so Git paths with whitespace or quotes match the same file throughout the patch.
    const hunkStart = patch.indexOf("\n@@ ", firstLine);
    const header = patch.slice(firstLine, hunkStart < 0 ? undefined : hunkStart);
    // Shield hunk lines that start like file headers, then restore their literal text.
    const hunks = hunkStart < 0 ? "" : patch.slice(hunkStart).replace(/^([+-])(?=\1\1 )/gm, "$1\0");
    const file = parseUnifiedDiff("*** Update File: net-diff-file" + header + hunks)?.files[0];
    if (!file) return [];
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.text.startsWith("\0")) line.text = line.text.slice(1);
      }
    }
    return [{ ...file, filePath }];
  });
}

function createSafeGitRunner(root: string) {
  const gitOptions = {
    cwd: root,
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1"
    }
  };
  return (...args: string[]) => runGit("git", args, gitOptions).then(({ stdout }) => stdout);
}

async function resolveDisableFilterArgs(git: (...args: string[]) => Promise<string>): Promise<string[]> {
  // Git can run clean/process filters from repository config even with external diff disabled.
  const filterKeys = await git("config", "--null", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|process|required)$")
    .catch((error: { code?: string | number }) => {
      if (Number(error.code) === 1) return "";
      throw error;
    });
  return [...new Set(filterKeys.split("\0").filter(Boolean))].flatMap((key) =>
    ["-c", key + (key.endsWith(".required") ? "=false" : "=")]
  );
}

async function appendUntrackedDiffs(
  root: string,
  untrackedPaths: readonly string[],
  byFile: Map<string, StepFileEditDiff>,
  redact: (text: string) => string
): Promise<void> {
  for (const filePath of untrackedPaths) {
    if (!filePath || byFile.has(filePath) || !await isSafeWorktreeFile(root, filePath)) continue;
    const info = await lstat(join(root, filePath)).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_UNTRACKED_FILE_BYTES) continue;
    const file = await readRepositoryText(root, filePath).catch(() => undefined);
    if (!file || Buffer.byteLength(file.content) > MAX_UNTRACKED_FILE_BYTES) continue;
    const created = buildStepEditDiffFromFileEdits([{
      filePath, oldText: "", newText: redact(file.content), changeKind: "create"
    }])?.files[0];
    byFile.set(filePath, created ? { ...created, filePath } : {
      filePath, changeKind: "create", additions: 0, deletions: 0, hunks: []
    });
  }
}

export async function buildWorkspaceGitDiff(
  repoRoot: string,
  options: { scope?: WorkspaceGitDiffScope; ref?: string },
  redact: (text: string) => string
): Promise<WorkspaceGitDiffResponse> {
  const scope: WorkspaceGitDiffScope = options.scope && WORKSPACE_GIT_DIFF_SCOPES.has(options.scope)
    ? options.scope
    : "worktree";
  const safeRef = scope === "ref" ? validateGitDiffRef(options.ref) ?? undefined : undefined;
  const unavailable = (reason: string, branch?: string): WorkspaceGitDiffResponse => ({
    repoRoot,
    available: false,
    scope,
    ...(safeRef ? { ref: safeRef } : {}),
    ...(branch ? { branch } : {}),
    reason,
    diff: null
  });

  if (scope === "ref" && !safeRef) {
    return unavailable("无效的 Git 引用或范围表达式。");
  }
  if (!isAbsolute(repoRoot)) {
    return unavailable("当前工作区路径无效，无法读取 Git Diff。");
  }
  const root = await realpath(repoRoot).catch(() => undefined);
  if (!root) {
    return unavailable("当前工作区不可用，无法读取 Git Diff。");
  }
  if (hasSecretPathSegment(root)) {
    return { repoRoot, available: true, scope, diff: null };
  }

  const git = createSafeGitRunner(root);
  const inWorktree = await git("rev-parse", "--is-inside-work-tree").catch(() => "");
  if (inWorktree.trim() !== "true") {
    return unavailable("当前工作区不是 Git 仓库，无法读取 Git Diff。");
  }

  let branch: string | undefined;
  try {
    const [branchRaw, hasHead, disableFilters] = await Promise.all([
      git("rev-parse", "--abbrev-ref", "HEAD").catch(() => ""),
      git("rev-parse", "--verify", "HEAD").then(() => true, () => false),
      resolveDisableFilterArgs(git)
    ]);
    branch = branchRaw.trim() && branchRaw.trim() !== "HEAD" ? branchRaw.trim() : undefined;
    const commonDiffPrefix = [
      "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...disableFilters,
      "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--ignore-submodules=all", "--relative", "--src-prefix=a/", "--dst-prefix=b/"
    ];

    let diffTargetArgs: string[];
    let includeUntracked = false;

    if (scope === "staged") {
      diffTargetArgs = ["--cached"];
    } else if (scope === "unstaged") {
      diffTargetArgs = [];
      includeUntracked = true;
    } else if (scope === "head") {
      if (!hasHead) {
        return unavailable("当前仓库尚无提交记录，无法查看最近提交的 Diff。", branch);
      }
      const hasParent = await git("rev-parse", "--verify", "HEAD~1").then(() => true, () => false);
      diffTargetArgs = hasParent ? ["HEAD~1", "HEAD"] : [EMPTY_TREE_HASH, "HEAD"];
    } else if (scope === "ref") {
      diffTargetArgs = [safeRef!];
    } else {
      // worktree: staged + unstaged vs HEAD (or working tree on unborn repo) + untracked
      diffTargetArgs = hasHead ? ["HEAD"] : [];
      includeUntracked = true;
    }

    let trackedNamesRaw = "";
    try {
      trackedNamesRaw = await git(...commonDiffPrefix, "--name-only", "-z", ...diffTargetArgs);
    } catch {
      if (scope === "ref") {
        return unavailable(`无法解析 Git 引用或范围：${safeRef}`, branch);
      }
      throw new Error("git diff name-only failed");
    }

    const untrackedRaw = includeUntracked
      ? await git("-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z")
      : "";

    const trackedSet = new Set<string>();
    const untrackedSet = new Set<string>();
    let omittedSecretCount = 0;

    const filterList = async (rawZero: string, into: Set<string>) => {
      for (const entry of rawZero.split("\0")) {
        if (!entry) continue;
        if (hasSecretPathSegment(entry)) {
          omittedSecretCount += 1;
          continue;
        }
        const normalized = normalizeCandidateRepoPath(entry, root);
        if (!normalized) continue;
        if (hasSecretPathSegment(normalized)) {
          omittedSecretCount += 1;
          continue;
        }
        if (await isSafeWorktreeFile(root, normalized)) {
          into.add(normalized);
        }
      }
    };

    await filterList(trackedNamesRaw, trackedSet);
    if (includeUntracked) {
      await filterList(untrackedRaw, untrackedSet);
    }

    const allSafeFiles = [...new Set([...trackedSet, ...untrackedSet])].sort((a, b) => {
      const noiseDiff = Number(isNoisePath(a)) - Number(isNoisePath(b));
      if (noiseDiff !== 0) return noiseDiff;
      const untrackedDiff = Number(!trackedSet.has(a)) - Number(!trackedSet.has(b));
      if (untrackedDiff !== 0) return untrackedDiff;
      return a.localeCompare(b);
    });
    if (allSafeFiles.length === 0) {
      return {
        repoRoot,
        available: true,
        scope,
        ...(safeRef ? { ref: safeRef } : {}),
        ...(branch ? { branch } : {}),
        diff: null,
        ...(omittedSecretCount > 0 ? { omittedSecretCount } : {})
      };
    }

    const cappedFiles = allSafeFiles.slice(0, MAX_WORKSPACE_DIFF_FILES);
    const truncatedFiles = Math.max(0, allSafeFiles.length - cappedFiles.length);
    const cappedTracked = cappedFiles.filter((file) => trackedSet.has(file));
    const cappedUntracked = cappedFiles.filter((file) => untrackedSet.has(file));

    const byFile = new Map<string, StepFileEditDiff>();
    if (cappedTracked.length > 0) {
      const rawPatch = await git(...commonDiffPrefix, "--unified=3", ...diffTargetArgs, "--", ...cappedTracked);
      for (const file of parseTrackedDiff(rawPatch, cappedTracked, redact)) {
        byFile.set(file.filePath, file);
      }
    }
    if (cappedUntracked.length > 0) {
      await appendUntrackedDiffs(root, cappedUntracked, byFile, redact);
    }

    const files = [...byFile.values()];
    const diff: StepEditDiff | null = files.length
      ? {
          files,
          totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
          totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
          unifiedDiff: renderStepEditDiffUnified({ files }, 24_000)
        }
      : null;

    return {
      repoRoot,
      available: true,
      scope,
      ...(safeRef ? { ref: safeRef } : {}),
      ...(branch ? { branch } : {}),
      diff,
      ...(truncatedFiles > 0 ? { truncatedFiles } : {}),
      ...(omittedSecretCount > 0 ? { omittedSecretCount } : {})
    };
  } catch {
    return unavailable("Git 无法读取当前工作区的 Diff。", branch);
  }
}

export async function buildSessionNetDiff(session: TourSession, redact: (text: string) => string): Promise<SessionNetDiff> {
  const unavailable = (reason: string, editedFiles: string[] = []): SessionNetDiff => ({
    sessionId: session.id, available: false, source: "unavailable", reason, diff: null, editedFiles
  });
  const empty: SessionNetDiff = {
    sessionId: session.id, available: true, source: "git-head", diff: null, editedFiles: []
  };
  const { files: changes } = aggregateSessionChanges(session.steps);
  if (!changes.length || !isAbsolute(session.repoRoot)) return empty;
  const root = await realpath(session.repoRoot).catch(() => undefined);
  if (!root) return unavailable("当前工作区不可用，无法计算净改动。");
  if (hasSecretPathSegment(root)) return empty;

  const candidates = new Set<string>();
  for (const { filePath } of changes) {
    if (hasSecretPathSegment(filePath)) continue;
    const normalized = normalizeCandidateRepoPath(filePath, root);
    if (normalized) candidates.add(normalized);
  }
  const editedFiles: string[] = [];
  for (const file of candidates) {
    if (await isSafeWorktreeFile(root, file)) editedFiles.push(file);
  }
  if (!editedFiles.length) return empty;

  const gitOptions = {
    cwd: root,
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1"
    }
  };
  const git = (...args: string[]) => runGit("git", args, gitOptions).then(({ stdout }) => stdout);
  const inWorktree = await git("rev-parse", "--is-inside-work-tree").catch(() => "");
  if (inWorktree.trim() !== "true") {
    return unavailable("当前工作区不是 Git 仓库，无法计算相对基线的净改动。", editedFiles);
  }

  try {
    const hasHead = await git("rev-parse", "--verify", "HEAD").then(() => true, () => false);
    // Git can run clean/process filters from repository config even with external diff disabled.
    const filterKeys = await git("config", "--null", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|process|required)$")
      .catch((error: { code?: string | number }) => {
        if (Number(error.code) === 1) return "";
        throw error;
      });
    const disableFilters = [...new Set(filterKeys.split("\0").filter(Boolean))].flatMap((key) =>
      ["-c", key + (key.endsWith(".required") ? "=false" : "=")]);
    const [raw, untracked] = await Promise.all([
      git("-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...disableFilters,
        "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--ignore-submodules=all", "--relative", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3",
        ...(hasHead ? ["HEAD"] : []), "--", ...editedFiles),
      git("-c", "core.fsmonitor=false", "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...editedFiles)
    ]);

    const byFile = new Map(parseTrackedDiff(raw, editedFiles, redact).map((file) => [file.filePath, file]));
    const allowed = new Set(editedFiles);
    for (const filePath of untracked.split("\0")) {
      if (!allowed.has(filePath) || byFile.has(filePath) || !await isSafeWorktreeFile(root, filePath)) continue;
      const info = await lstat(join(root, filePath)).catch(() => undefined);
      if (!info?.isFile() || info.size > MAX_UNTRACKED_FILE_BYTES) continue;
      const file = await readRepositoryText(root, filePath).catch(() => undefined);
      if (!file || Buffer.byteLength(file.content) > MAX_UNTRACKED_FILE_BYTES) continue;
      const created = buildStepEditDiffFromFileEdits([{
        filePath, oldText: "", newText: redact(file.content), changeKind: "create"
      }])?.files[0];
      byFile.set(filePath, created ? { ...created, filePath } : {
        filePath, changeKind: "create", additions: 0, deletions: 0, hunks: []
      });
    }

    const files = [...byFile.values()];
    const diff = files.length ? {
      files,
      totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
      totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
      unifiedDiff: renderStepEditDiffUnified({ files })
    } : null;
    return { sessionId: session.id, available: true, source: hasHead ? "git-head" : "git-worktree", diff, editedFiles };
  } catch {
    return unavailable("Git 无法读取当前工作区的净改动。", editedFiles);
  }
}
