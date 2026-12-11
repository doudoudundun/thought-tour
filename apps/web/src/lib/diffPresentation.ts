import {
  computeInlineWordDiff,
  renderStepEditDiffUnified,
  type InlineDiffSegment,
  type LanguageKind,
  type StepDiffLine,
  type StepEditDiff,
  type StepFileEditDiff,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import {
  findAllMatchesInLines,
  type FileFindMatch,
  type FileFindOptions
} from "./stepPresentation.js";
import { tokenizeDocumentCached, type SyntaxToken } from "./syntaxHighlight.js";

export type DiffLayout = "unified" | "split";

const DIFF_LANGUAGES: Record<string, LanguageKind> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", pyi: "python", go: "go", rs: "rust",
  kt: "kotlin", kts: "kotlin", java: "java", c: "c", h: "c",
  cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", inl: "cpp", ipp: "cpp",
  cs: "csharp", swift: "swift", dart: "dart", php: "php", phtml: "php", rb: "ruby", rake: "ruby",
  json: "json", jsonc: "json", md: "markdown", mdx: "markdown",
  css: "css", html: "html", htm: "html", xml: "html", yml: "yaml", yaml: "yaml"
};

export function findMatchesInDiff(file: StepFileEditDiff, query: string, options: FileFindOptions = {}) {
  const lines = file.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text));
  return findAllMatchesInLines(lines, query, { maxMatches: Infinity, ...options });
}

interface DiffLine {
  /** 1-based position within the file diff, independent of both source line numbers. */
  id: number;
  line: StepDiffLine;
  oldTokens?: SyntaxToken[];
  newTokens?: SyntaxToken[];
  words?: InlineDiffSegment[];
}

export type SplitDiffRow = [old: DiffLine | undefined, current: DiffLine | undefined];

export function prepareDiffHunks(file: StepFileEditDiff) {
  const extension = /\.([a-z0-9]+)$/i.exec(file.filePath)?.[1]?.toLowerCase() ?? "";
  const language = DIFF_LANGUAGES[extension] ?? "other";
  let nextId = 1;

  return file.hunks.map((hunk) => {
    const lines: DiffLine[] = hunk.lines.map((line) => ({ id: nextId++, line }));
    const oldLines = lines.filter(({ line }) => line.kind !== "add");
    const newLines = lines.filter(({ line }) => line.kind !== "del");
    const oldTokens = tokenizeDocumentCached(oldLines.map(({ line }) => line.text).join("\n"), language);
    const newTokens = tokenizeDocumentCached(newLines.map(({ line }) => line.text).join("\n"), language);
    oldLines.forEach((line, index) => { line.oldTokens = oldTokens[index]; });
    newLines.forEach((line, index) => { line.newTokens = newTokens[index]; });

    const pairs: SplitDiffRow[] = [];
    let index = 0;
    while (index < lines.length) {
      const current = lines[index];
      if (current.line.kind === "context") {
        pairs.push([current, current]);
        index++;
        continue;
      }

      const deleted: DiffLine[] = [];
      const added: DiffLine[] = [];
      while (index < lines.length && lines[index].line.kind !== "context") {
        const changed = lines[index++];
        (changed.line.kind === "del" ? deleted : added).push(changed);
      }
      for (let offset = 0; offset < Math.max(deleted.length, added.length); offset++) {
        const oldLine = deleted[offset];
        const newLine = added[offset];
        if (oldLine && newLine) {
          const { oldSegments, newSegments } = computeInlineWordDiff(oldLine.line.text, newLine.line.text);
          oldLine.words = oldSegments;
          newLine.words = newSegments;
        }
        pairs.push([oldLine, newLine]);
      }
    }
    return { hunk, lines, pairs };
  });
}

export type DiffFindMatch = FileFindMatch & { active: boolean };

export function overlayDiffTokens(
  tokens: readonly SyntaxToken[],
  words: readonly InlineDiffSegment[] = [],
  matches: readonly DiffFindMatch[] = []
) {
  const changed: Array<{ start: number; end: number }> = [];
  let wordEnd = 0;
  for (const word of words) {
    const start = wordEnd;
    wordEnd += word.text.length;
    if (word.changed) changed.push({ start, end: wordEnd });
  }

  const fragments: Array<SyntaxToken & { changed: boolean; match?: DiffFindMatch }> = [];
  let start = 0;
  let wordIndex = 0;
  let matchIndex = 0;
  for (const token of tokens) {
    const tokenStart = start;
    const tokenEnd = start + token.text.length;
    while (start < tokenEnd) {
      while (changed[wordIndex]?.end <= start) wordIndex++;
      while (matches[matchIndex]?.end <= start) matchIndex++;
      const word = changed[wordIndex];
      const match = matches[matchIndex];
      const inWord = Boolean(word && word.start <= start);
      const inMatch = match && match.start <= start ? match : undefined;
      const end = Math.min(
        tokenEnd,
        (inWord ? word?.end : word?.start) ?? tokenEnd,
        (inMatch ? match.end : match?.start) ?? tokenEnd
      );
      fragments.push({
        kind: token.kind,
        text: token.text.slice(start - tokenStart, end - tokenStart),
        changed: inWord,
        match: inMatch
      });
      start = end;
    }
  }
  return fragments;
}

export function buildWorkspaceGitDiffUrl(scope: WorkspaceGitDiffScope, ref?: string): string {
  const params = new URLSearchParams({ scope });
  if (scope === "ref" && ref?.trim()) {
    params.set("ref", ref.trim());
  }
  return `/api/workspace/git-diff?${params.toString()}`;
}

export function formatDiffAttachmentText(
  title: string,
  target: StepEditDiff | StepFileEditDiff,
  maxChars = 16_000
): string {
  const files = "files" in target ? target.files : [target];
  const additions = "files" in target ? target.totalAdditions : target.additions;
  const deletions = "files" in target ? target.totalDeletions : target.deletions;
  const header = `# ${title} (${files.length} 个文件, +${additions} / -${deletions})`;
  const body =
    "files" in target && target.unifiedDiff?.trim()
      ? target.unifiedDiff.trim().slice(0, maxChars)
      : renderStepEditDiffUnified({ files }, maxChars);
  return `${header}\n\n${body}`;
}
