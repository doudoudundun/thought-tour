import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isSecretPath } from "@thought-tour/code-graph";
import {
  aggregateSessionChanges,
  buildStepEditDiffFromFileEdits,
  parseUnifiedDiff,
  renderStepEditDiffUnified,
  type StepEditDiff,
  type StepFileEditDiff,
  type TourSession
} from "@thought-tour/shared";
import { normalizeCandidateRepoPath, readRepositoryText } from "@thought-tour/trace-ingest";

const runGit = promisify(execFile);
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;

export interface SessionNetDiff {
  sessionId: string;
  available: boolean;
  source: "git-head" | "git-worktree" | "unavailable";
  reason?: string;
  diff: StepEditDiff | null;
  editedFiles: string[];
}

async function isSafeWorktreeFile(root: string, file: string): Promise<boolean> {
  if (isSecretPath(file) || /[\x00-\x1f\x7f:]/.test(file)) return false;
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
  if (isSecretPath(root)) return empty;

  const candidates = new Set<string>();
  for (const { filePath } of changes) {
    if (isSecretPath(filePath)) continue;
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
