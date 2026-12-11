import { stat } from "node:fs/promises";
import { join } from "node:path";
import { computeBlastRadius } from "@thought-tour/code-graph";
import type {
  CodeGraph,
  ParsedInteractiveHtmlTour,
  ReviewAnnotation,
  SessionDossier,
  StepPinnedNote,
  TourSession,
  TourStep
} from "@thought-tour/shared";

export interface PreparedHtmlImport {
  effectiveRepoRoot: string;
  matchedFiles: string[];
  missingFiles: string[];
  sanitizedSteps: TourStep[];
  sanitizedReviews: ReviewAnnotation[];
  redactedDossier?: SessionDossier;
}

/**
 * Redacts an already-parsed interactive HTML tour and reconciles its file references
 * and live CodeGraph blast radius against the current workspace.
 */
export async function prepareImportedHtmlTour(
  parsed: ParsedInteractiveHtmlTour,
  activeGraph: CodeGraph | null,
  redact: (value: string) => string,
  repoRootOverride?: string
): Promise<PreparedHtmlImport> {
  const redactOpt = (value?: string): string | undefined => (value ? redact(value) : undefined);
  const effectiveRepoRoot = repoRootOverride?.trim() || activeGraph?.repoRoot || "";

  const matchedFiles: string[] = [];
  const missingFiles: string[] = [];
  const graphNodeIds = new Set((activeGraph?.nodes ?? []).map((n) => n.id));
  for (const relPath of parsed.referencedFiles) {
    if (graphNodeIds.has(relPath)) {
      matchedFiles.push(relPath);
      continue;
    }
    if (effectiveRepoRoot) {
      const exists = await stat(join(effectiveRepoRoot, relPath))
        .then((st) => st.isFile())
        .catch(() => false);
      if (exists) {
        matchedFiles.push(relPath);
        continue;
      }
    }
    missingFiles.push(relPath);
  }

  const sanitizedSteps: TourStep[] = parsed.steps.map((step) => {
    const blastRadiusFiles =
      activeGraph && step.primaryFile && graphNodeIds.has(step.primaryFile)
        ? computeBlastRadius(activeGraph, step.primaryFile, 2).directDownstream.slice(0, 12)
        : step.blastRadiusFiles ?? [];
    return {
      ...step,
      toolSummary: redact(step.toolSummary),
      ...(step.toolOutputPreview ? { toolOutputPreview: redact(step.toolOutputPreview) } : {}),
      ...(step.turnPrompt ? { turnPrompt: redact(step.turnPrompt) } : {}),
      blastRadiusFiles,
      ...(step.editDiff
        ? {
            editDiff: {
              ...step.editDiff,
              ...(step.editDiff.unifiedDiff ? { unifiedDiff: redact(step.editDiff.unifiedDiff) } : {}),
              files: step.editDiff.files.map((f) => ({
                ...f,
                hunks: f.hunks.map((h) => ({
                  ...h,
                  ...(h.header ? { header: redact(h.header) } : {}),
                  lines: h.lines.map((l) => ({ ...l, text: redact(l.text) }))
                }))
              }))
            }
          }
        : {}),
      ...(step.commandVerification
        ? {
            commandVerification: {
              ...step.commandVerification,
              command: redact(step.commandVerification.command),
              summary: redact(step.commandVerification.summary),
              ...(step.commandVerification.failureLocations
                ? {
                    failureLocations: step.commandVerification.failureLocations.map((loc) => ({
                      ...loc,
                      ...(loc.message ? { message: redact(loc.message) } : {})
                    }))
                  }
                : {})
            }
          }
        : {}),
      ...(step.pinnedNotes?.length
        ? {
            pinnedNotes: step.pinnedNotes.map((n) => ({
              ...n,
              ...(n.question ? { question: redact(n.question) } : {}),
              content: redact(n.content)
            }))
          }
        : {}),
      narrator: {
        ...step.narrator,
        title: redact(step.narrator.title),
        why: redact(step.narrator.why),
        whatFound: redact(step.narrator.whatFound),
        ...(step.narrator.codeExplanation?.length
          ? { codeExplanation: step.narrator.codeExplanation.map((line) => redact(line)) }
          : {}),
        ...(step.narrator.nextStepUsage ? { nextStepUsage: redact(step.narrator.nextStepUsage) } : {}),
        ...(step.narrator.pitfalls?.length
          ? { pitfalls: step.narrator.pitfalls.map((line) => redact(line)) }
          : {}),
        ...(step.narrator.focusHint ? { focusHint: redactOpt(step.narrator.focusHint) } : {}),
        ...(step.narrator.architectureNote ? { architectureNote: redactOpt(step.narrator.architectureNote) } : {}),
        ...(step.narrator.discardedHypothesis
          ? { discardedHypothesis: redactOpt(step.narrator.discardedHypothesis) }
          : {}),
        ...(step.narrator.socraticQuestion ? { socraticQuestion: redactOpt(step.narrator.socraticQuestion) } : {}),
        ...(step.narrator.socraticHint ? { socraticHint: redactOpt(step.narrator.socraticHint) } : {})
      }
    };
  });

  const sanitizedReviews: ReviewAnnotation[] = parsed.reviewAnnotations.map((r) => ({
    ...r,
    comment: redact(r.comment),
    ...(r.author ? { author: redact(r.author) } : {}),
    ...(r.codeSnippet ? { codeSnippet: redact(r.codeSnippet) } : {})
  }));

  const redactedDossier: SessionDossier | undefined = parsed.dossier
    ? {
        ...parsed.dossier,
        goal: redact(parsed.dossier.goal),
        summary: redact(parsed.dossier.summary),
        phases: parsed.dossier.phases.map((p) => ({
          ...p,
          title: redact(p.title),
          summary: redact(p.summary)
        })),
        pivots: parsed.dossier.pivots.map((p) => redact(p)),
        keyFiles: parsed.dossier.keyFiles.map((kf) => ({
          ...kf,
          role: redact(kf.role)
        })),
        ...(parsed.dossier.subGoals?.length
          ? {
              subGoals: parsed.dossier.subGoals.map((g) => ({
                ...g,
                title: redact(g.title),
                ...(g.summary ? { summary: redact(g.summary) } : {})
              }))
            }
          : {})
      }
    : undefined;

  return {
    effectiveRepoRoot,
    matchedFiles,
    missingFiles,
    sanitizedSteps,
    sanitizedReviews,
    redactedDossier
  };
}

/**
 * Idempotently merges imported review annotations and step pinned notes into an existing
 * live session without clobbering conversation history or narration progress.
 */
export function mergeImportedReviewsIntoSession(
  current: TourSession,
  sanitizedReviews: readonly ReviewAnnotation[],
  sanitizedSteps: readonly TourStep[]
): {
  reviewAnnotations: ReviewAnnotation[];
  addedReviewsCount: number;
  updatedReviewsCount: number;
  updatedStepNotes: Array<{ stepIndex: number; pinnedNotes: StepPinnedNote[] }>;
} {
  const existing = [...(current.reviewAnnotations ?? [])];
  const byId = new Map(existing.map((item, idx) => [item.id, idx]));
  const fingerprint = (a: ReviewAnnotation) =>
    `${a.file}:${a.startLine}:${a.endLine}:${a.comment.trim()}`;
  const byFp = new Map(existing.map((item, idx) => [fingerprint(item), idx]));
  let addedReviewsCount = 0;
  let updatedReviewsCount = 0;

  for (const incoming of sanitizedReviews) {
    const matchIdx = byId.get(incoming.id) ?? byFp.get(fingerprint(incoming));
    if (matchIdx === undefined) {
      const nextIdx = existing.length;
      existing.push(incoming);
      byId.set(incoming.id, nextIdx);
      byFp.set(fingerprint(incoming), nextIdx);
      addedReviewsCount += 1;
    } else {
      const prev = existing[matchIdx];
      if (
        prev.resolved !== incoming.resolved ||
        prev.comment !== incoming.comment ||
        prev.kind !== incoming.kind ||
        prev.author !== incoming.author
      ) {
        existing[matchIdx] = {
          ...prev,
          kind: incoming.kind,
          comment: incoming.comment,
          resolved: incoming.resolved,
          ...(incoming.author ? { author: incoming.author } : {})
        };
        updatedReviewsCount += 1;
      }
    }
  }

  const updatedStepNotes: Array<{ stepIndex: number; pinnedNotes: StepPinnedNote[] }> = [];
  for (const importedStep of sanitizedSteps) {
    const targetStep = current.steps[importedStep.index];
    if (!targetStep || !importedStep.pinnedNotes?.length) continue;
    const notes = [...(targetStep.pinnedNotes ?? [])];
    const noteSet = new Set(notes.map((n) => `${n.id}|${n.content}`));
    let noteChanged = false;
    for (const note of importedStep.pinnedNotes) {
      const key = `${note.id}|${note.content}`;
      if (!noteSet.has(key) && !notes.some((n) => n.content === note.content)) {
        notes.push(note);
        noteSet.add(key);
        noteChanged = true;
      }
    }
    if (noteChanged) {
      targetStep.pinnedNotes = notes;
      updatedStepNotes.push({ stepIndex: targetStep.index, pinnedNotes: notes });
    }
  }

  current.reviewAnnotations = existing;
  current.updatedAt = new Date().toISOString();

  return {
    reviewAnnotations: existing,
    addedReviewsCount,
    updatedReviewsCount,
    updatedStepNotes
  };
}
