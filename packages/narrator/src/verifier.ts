import { basename } from "node:path";
import type {
  ChatAttachment,
  CodeGraph,
  GroundingIssue,
  GroundingReport,
  NarratorNote,
  SessionDossier,
  TourStep
} from "@thought-tour/shared";
import type { NarratorSymbolRef } from "./heuristic.js";

const GENERIC_MANIFEST_BASENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml"
]);

const BUILTIN_IDENTIFIERS = new Set([
  "Promise", "Array", "Map", "Set", "WeakMap", "WeakSet", "Record", "Partial",
  "Required", "Readonly", "ReadonlyArray", "ReadonlyMap", "ReadonlySet",
  "Pick", "Omit", "Exclude", "Extract", "NonNullable", "ReturnType", "Parameters",
  "InstanceType", "Awaited", "Error", "TypeError", "SyntaxError", "RangeError",
  "RegExp", "Date", "URL", "URLSearchParams", "Headers", "Request", "Response",
  "AbortController", "AbortSignal", "ReadableStream", "WritableStream",
  "TextDecoder", "TextEncoder", "Buffer", "JSON", "Math", "Object", "Number",
  "String", "Boolean", "Symbol", "BigInt", "Function", "ReactNode", "ReactElement",
  "MouseEvent", "KeyboardEvent", "FocusEvent", "ChangeEvent", "HTMLElement",
  "HTMLDivElement", "HTMLInputElement", "WebSocket", "WebSocketServer",
  "IncomingMessage", "ServerResponse", "Server", "Readable", "Writable",
  "PassThrough", "EventEmitter", "setTimeout", "clearTimeout", "setInterval",
  "clearInterval", "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame",
  "fetch", "console", "process", "useState", "useEffect", "useMemo", "useRef",
  "useCallback", "useContext", "useReducer", "createContext", "undefined", "null",
  "true", "false", "unknown", "never", "void", "any", "string", "number", "boolean"
]);

export interface VerifyNoteContext {
  graph?: CodeGraph | null;
  steps?: readonly TourStep[];
  currentStep?: TourStep;
  definedSymbols?: readonly NarratorSymbolRef[];
  nextStepSymbols?: readonly NarratorSymbolRef[];
  knownFiles?: ReadonlySet<string>;
  currentFile?: { relPath: string; startLine: number; content: string };
  attachments?: readonly ChatAttachment[];
}

interface VerificationIndex {
  knownPaths: Set<string>;
  pathsByBasename: Map<string, string[]>;
  lineCounts: Map<string, number>;
  knownSymbols: Set<string>;
  evidenceTexts: string[];
  hasGraphFiles: boolean;
  hasIndexedSymbols: boolean;
  totalSteps: number;
  primaryFile?: string;
}

function collectIdentifiers(text: string | undefined, into: Set<string>): void {
  if (!text) return;
  const matches = text.match(/\b[A-Za-z_][A-Za-z0-9_]{1,80}\b/g);
  if (!matches) return;
  for (const token of matches) into.add(token);
}

function addKnownPath(
  path: string | undefined,
  knownPaths: Set<string>,
  pathsByBasename: Map<string, string[]>
): void {
  if (!path || !path.trim()) return;
  const clean = path.trim().replace(/^\.\//, "");
  if (knownPaths.has(clean)) return;
  knownPaths.add(clean);
  const base = basename(clean);
  const list = pathsByBasename.get(base) ?? [];
  list.push(clean);
  pathsByBasename.set(base, list);
}

function buildIndex(ctx: VerifyNoteContext): VerificationIndex {
  const knownPaths = new Set<string>();
  const pathsByBasename = new Map<string, string[]>();
  const lineCounts = new Map<string, number>();
  const knownSymbols = new Set<string>();
  const evidenceTexts: string[] = [];

  for (const node of ctx.graph?.nodes ?? []) {
    addKnownPath(node.id, knownPaths, pathsByBasename);
    if (node.lineCount > 0) lineCounts.set(node.id, node.lineCount);
    for (const sym of node.symbols) {
      knownSymbols.add(sym.name);
      const dot = sym.name.lastIndexOf(".");
      if (dot >= 0) knownSymbols.add(sym.name.slice(dot + 1));
    }
  }

  for (const edge of ctx.graph?.symbolEdges ?? []) {
    if (edge.sourceSymbol) knownSymbols.add(edge.sourceSymbol);
    if (edge.targetSymbol) knownSymbols.add(edge.targetSymbol);
  }

  for (const file of ctx.knownFiles ?? []) {
    addKnownPath(file, knownPaths, pathsByBasename);
  }

  const allSteps: TourStep[] = [];
  if (ctx.steps?.length) allSteps.push(...ctx.steps);
  if (ctx.currentStep && !ctx.steps?.some((s) => s.id === ctx.currentStep?.id)) {
    allSteps.push(ctx.currentStep);
  }

  for (const step of allSteps) {
    addKnownPath(step.primaryFile, knownPaths, pathsByBasename);
    for (const f of step.targetFiles) addKnownPath(f, knownPaths, pathsByBasename);
    for (const f of step.blastRadiusFiles) addKnownPath(f, knownPaths, pathsByBasename);
    for (const d of step.discoveredFiles ?? []) addKnownPath(d.file, knownPaths, pathsByBasename);
    for (const h of step.searchHits ?? []) {
      addKnownPath(h.file, knownPaths, pathsByBasename);
      if (h.preview) {
        evidenceTexts.push(h.preview);
        collectIdentifiers(h.preview, knownSymbols);
      }
    }
    for (const file of step.editDiff?.files ?? []) {
      const diffPaths = [file.filePath, file.oldFilePath].filter((path): path is string => Boolean(path));
      for (const path of diffPaths) addKnownPath(path, knownPaths, pathsByBasename);
      for (const hunk of file.hunks) {
        const hunkEnd = Math.max(hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines);
        for (const path of diffPaths) {
          lineCounts.set(path, Math.max(lineCounts.get(path) ?? 0, hunkEnd));
        }
        for (const line of hunk.lines) {
          evidenceTexts.push(line.text);
          collectIdentifiers(line.text, knownSymbols);
        }
      }
    }
    for (const location of step.commandVerification?.failureLocations ?? []) {
      addKnownPath(location.file, knownPaths, pathsByBasename);
      if (location.line) {
        lineCounts.set(location.file, Math.max(lineCounts.get(location.file) ?? 0, location.line));
      }
    }
    if (step.focusRange?.symbolName) knownSymbols.add(step.focusRange.symbolName);
    if (step.toolOutputPreview) {
      evidenceTexts.push(step.toolOutputPreview);
      collectIdentifiers(step.toolOutputPreview, knownSymbols);
    }
    if (step.rawReasoning) {
      evidenceTexts.push(step.rawReasoning);
      collectIdentifiers(step.rawReasoning, knownSymbols);
    }
    if (step.assistantText) {
      evidenceTexts.push(step.assistantText);
      collectIdentifiers(step.assistantText, knownSymbols);
    }
  }

  for (const sym of ctx.definedSymbols ?? []) knownSymbols.add(sym.name);
  for (const sym of ctx.nextStepSymbols ?? []) knownSymbols.add(sym.name);

  if (ctx.currentFile) {
    addKnownPath(ctx.currentFile.relPath, knownPaths, pathsByBasename);
    const snippetEnd = ctx.currentFile.startLine - 1 + ctx.currentFile.content.split(/\r?\n/).length;
    const existing = lineCounts.get(ctx.currentFile.relPath) ?? 0;
    if (snippetEnd > existing && existing === 0) {
      lineCounts.set(ctx.currentFile.relPath, snippetEnd);
    }
    evidenceTexts.push(ctx.currentFile.content);
    collectIdentifiers(ctx.currentFile.content, knownSymbols);
  }

  for (const att of ctx.attachments ?? []) {
    if (att.relPath) addKnownPath(att.relPath, knownPaths, pathsByBasename);
    if (att.name) addKnownPath(att.name, knownPaths, pathsByBasename);
    if (att.textContent) {
      evidenceTexts.push(att.textContent);
      collectIdentifiers(att.textContent, knownSymbols);
      const targetPath = (att.relPath || att.name).replace(/^\.\//, "");
      if (targetPath) {
        const lineEnd = (att.startLine ?? 1) - 1 + att.textContent.split(/\r?\n/).length;
        const existing = lineCounts.get(targetPath) ?? 0;
        if (existing === 0 && lineEnd > 0) {
          lineCounts.set(targetPath, lineEnd);
        }
      }
    }
  }

  const graphHasSymbols = (ctx.graph?.nodes.some((n) => n.symbols.length > 0) ?? false);
  return {
    knownPaths,
    pathsByBasename,
    lineCounts,
    knownSymbols,
    evidenceTexts,
    hasGraphFiles: Boolean(ctx.graph?.nodes.length) || knownPaths.size > 0,
    hasIndexedSymbols: graphHasSymbols || (ctx.definedSymbols?.length ?? 0) > 0,
    totalSteps: ctx.steps?.length ?? 0,
    primaryFile: ctx.currentStep?.primaryFile ?? ctx.currentFile?.relPath
  };
}

function isCodeLikeSymbolClaim(raw: string): boolean {
  if (!raw || raw.length < 3 || raw.length > 64) return false;
  if (raw.includes("/") || raw.includes("-") || raw.includes(":")) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(raw)) return false;
  if (BUILTIN_IDENTIFIERS.has(raw)) return false;
  // Require camelCase, PascalCase, Class.member, or multi-part snake_case so plain English prose words aren't flagged.
  return (
    raw.includes(".") ||
    /[a-z][A-Z]/.test(raw) ||
    /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(raw) ||
    /^[a-z]+_[a-z][a-z0-9_]*$/.test(raw)
  );
}

function verifyTextClaims(
  texts: readonly string[],
  index: VerificationIndex
): GroundingReport {
  const issues: GroundingIssue[] = [];
  const seenIssueKeys = new Set<string>();
  const checkedTokens = new Set<string>();
  const failedTokens = new Set<string>();

  const recordIssue = (issue: GroundingIssue, claimKey: string) => {
    const key = `${issue.kind}:${claimKey}`;
    if (seenIssueKeys.has(key)) return;
    seenIssueKeys.add(key);
    failedTokens.add(claimKey);
    issues.push(issue);
  };

  const PATH_RE = /(?:^|[\s`("'[（])((?:\.\.?\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|py|go|css|scss|html|json|ya?ml|md))(?::L?(\d+)(?:-L?(\d+))?)?\b/g;
  const STANDALONE_LINE_RE = /\bL(\d+)(?:-L?(\d+))?\b/g;
  const STEP_REF_RE = /(?:^|[\s(（])#(\d+)\b|(?:步骤|Step)\s*#?(\d+)\b/g;
  const BACKTICK_RE = /`([^`\n]{2,80})`/g;

  for (const rawText of texts) {
    if (!rawText) continue;

    // 1. Path & path:line validation
    for (const match of rawText.matchAll(PATH_RE)) {
      const idx = match.index ?? 0;
      const beforeSlice = rawText.slice(Math.max(0, idx - 8), idx + 2);
      if (beforeSlice.includes("://")) continue;

      let candidate = match[1].replace(/^\.\//, "");
      if (GENERIC_MANIFEST_BASENAMES.has(candidate)) continue;
      // Ignore relative ESM specifiers from code snippets like `../foo.js`
      if (candidate.startsWith("../")) continue;

      const startLine = match[2] ? Number(match[2]) : undefined;
      const endLine = match[3] ? Number(match[3]) : undefined;
      const claimKey = startLine !== undefined ? `${candidate}:${startLine}` : candidate;
      checkedTokens.add(claimKey);

      let canonical: string | undefined;
      if (index.knownPaths.has(candidate)) {
        canonical = candidate;
      } else if (!candidate.includes("/")) {
        const matches = index.pathsByBasename.get(candidate);
        if (matches?.length) canonical = matches[0];
      }

      if (!canonical && index.hasGraphFiles) {
        const mentionedInEvidence = index.evidenceTexts.some((ev) => ev.includes(candidate));
        if (!mentionedInEvidence) {
          const byBase = index.pathsByBasename.get(basename(candidate));
          recordIssue(
            {
              kind: "invalid_path",
              severity: "high",
              token: match[0].trim(),
              detail: `Referenced file "${candidate}" was not found in the repository graph or session trace.`,
              suggestedFix: byBase?.length ? `Did you mean ${byBase[0]}?` : undefined
            },
            claimKey
          );
          continue;
        }
      }

      if (canonical && startLine !== undefined) {
        const maxLines = index.lineCounts.get(canonical);
        if (maxLines !== undefined && maxLines > 0) {
          const checkEnd = endLine ?? startLine;
          if (startLine < 1 || startLine > maxLines || checkEnd < startLine || checkEnd > maxLines) {
            recordIssue(
              {
                kind: "line_out_of_bounds",
                severity: "high",
                token: `${candidate}:${startLine}${endLine ? `-${endLine}` : ""}`,
                detail: `Referenced line range exceeds ${canonical} line count (${maxLines} lines).`,
                suggestedFix: `Clamp lines within 1..${maxLines}`
              },
              claimKey
            );
          }
        }
      }
    }

    // 2. Scoped L<n> ranges against primaryFile lineCount (only when not attached to an explicit path)
    if (index.primaryFile) {
      const primaryMax = index.lineCounts.get(index.primaryFile);
      if (primaryMax && primaryMax > 0) {
        for (const match of rawText.matchAll(STANDALONE_LINE_RE)) {
          const prefix = rawText.slice(Math.max(0, (match.index ?? 0) - 1), match.index ?? 0);
          if (prefix === ":") continue;
          const start = Number(match[1]);
          const end = match[2] ? Number(match[2]) : start;
          const claimKey = `${index.primaryFile}:L${start}`;
          checkedTokens.add(claimKey);
          if (start < 1 || start > primaryMax || end < start || end > primaryMax) {
            recordIssue(
              {
                kind: "line_out_of_bounds",
                severity: "high",
                token: match[0],
                detail: `${match[0]} exceeds ${index.primaryFile} (${primaryMax} lines).`,
                suggestedFix: `Use line range within 1..${primaryMax}`
              },
              claimKey
            );
          }
        }
      }
    }

    // 3. Step #N references
    if (index.totalSteps > 0) {
      for (const match of rawText.matchAll(STEP_REF_RE)) {
        const numStr = match[1] ?? match[2];
        const stepNum = Number(numStr);
        if (!Number.isSafeInteger(stepNum)) continue;
        const claimKey = `#${stepNum}`;
        checkedTokens.add(claimKey);
        if (stepNum < 1 || stepNum > index.totalSteps) {
          recordIssue(
            {
              kind: "invalid_step_ref",
              severity: "high",
              token: `#${stepNum}`,
              detail: `Referenced step #${stepNum} is outside recorded session steps (1..${index.totalSteps}).`,
              suggestedFix: `Cite a step within 1..${index.totalSteps}`
            },
            claimKey
          );
        }
      }
    }

    // 4. Inline backticked code symbol claims (strip fenced blocks first so triple-backticks never mispair)
    if (index.hasIndexedSymbols) {
      const proseOnly = rawText.replace(/```[\s\S]*?```/g, " ");
      for (const match of proseOnly.matchAll(BACKTICK_RE)) {
        const inner = match[1].trim().replace(/\(\)$/, "");
        if (!isCodeLikeSymbolClaim(inner)) continue;
        if (/\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|py|go|css|html|json|ya?ml|md)(?::|$)/i.test(inner)) {
          continue;
        }
        const claimKey = `sym:${inner}`;
        checkedTokens.add(claimKey);

        if (index.knownSymbols.has(inner)) continue;
        if (inner.includes(".")) {
          const parts = inner.split(".");
          if (parts.some((p) => index.knownSymbols.has(p) || BUILTIN_IDENTIFIERS.has(p))) {
            continue;
          }
        }
        const mentionedInEvidence = index.evidenceTexts.some((ev) => ev.includes(inner));
        if (mentionedInEvidence) continue;

        recordIssue(
          {
            kind: "invalid_symbol",
            severity: "high",
            token: inner,
            detail: `Symbol \`${inner}\` does not appear in the repository AST symbol index or observed tool evidence.`
          },
          claimKey
        );
      }
    }
  }

  const checkedClaims = checkedTokens.size;
  const verifiedClaims = Math.max(0, checkedClaims - failedTokens.size);
  const score = checkedClaims === 0 ? 1 : Number((verifiedClaims / checkedClaims).toFixed(3));
  const hasHigh = issues.some((issue) => issue.severity === "high");

  return {
    status: hasHigh || score < 0.8 ? "flagged" : "verified",
    score,
    checkedClaims,
    verifiedClaims,
    repairAttempts: 0,
    issues
  };
}

/**
 * Verifies file paths, line ranges, step citations, and symbol names in a NarratorNote
 * against the repository CodeGraph and session trace evidence.
 */
export function verifyNarratorNote(
  note: NarratorNote,
  context: VerifyNoteContext
): GroundingReport {
  const index = buildIndex(context);
  const texts = [
    note.title,
    note.why,
    note.whatFound,
    ...(note.codeExplanation ?? []),
    note.nextStepUsage,
    note.focusHint,
    note.architectureNote,
    note.discardedHypothesis,
    ...(note.pitfalls ?? [])
  ].filter((t): t is string => Boolean(t && t.trim()));

  return verifyTextClaims(texts, index);
}

/**
 * Verifies keyFiles, phase step ranges, file paths, and symbol citations in a SessionDossier.
 */
export function verifySessionDossier(
  dossier: SessionDossier,
  steps: readonly TourStep[],
  graph?: CodeGraph | null
): GroundingReport {
  const index = buildIndex({ graph, steps });
  const texts = [
    dossier.goal,
    dossier.summary,
    ...dossier.phases.flatMap((p) => [p.title, p.summary, p.keyTakeaway ?? ""]),
    ...dossier.pivots,
    ...dossier.keyFiles.map((k) => `${k.file} ${k.role}`)
  ];
  return verifyTextClaims(texts, index);
}

/**
 * Verifies file paths, line numbers, step citations, and code-formatted symbols in Narrator Chat replies.
 */
export function verifyChatCitations(
  content: string,
  context: VerifyNoteContext
): GroundingReport {
  const index = buildIndex(context);
  return verifyTextClaims([content], index);
}

/**
 * Formats concrete GroundingIssues into a single concise Self-Repair prompt feedback block.
 */
export function formatRepairFeedback(report: GroundingReport): string {
  const lines = report.issues.slice(0, 6).map((issue) => {
    const fix = issue.suggestedFix ? ` (${issue.suggestedFix})` : "";
    return `- [${issue.kind}] ${issue.token}: ${issue.detail}${fix}`;
  });
  return [
    "Grounding verification rejected unverified claims in your previous response:",
    ...lines,
    "Rewrite using ONLY verified file paths, exact line ranges within file bounds, valid step numbers, and symbols present in the provided AST/evidence. Remove or correct every flagged reference."
  ].join("\n");
}
