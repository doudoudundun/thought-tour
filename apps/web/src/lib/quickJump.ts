import {
  isNoisePath,
  type CodeGraph,
  type TourSession,
  type WorkspaceFileEntry
} from "@thought-tour/shared";
import { basename } from "./textHelpers.js";
import { REVIEW_KIND_LABELS } from "./reviewPrompt.js";

export type QuickJumpCategory = "all" | "step" | "note" | "review" | "file" | "symbol";

export interface QuickJumpItem {
  id: string;
  category: Exclude<QuickJumpCategory, "all">;
  title: string;
  subtitle?: string;
  badge?: string;
  score: number;
  stepIndex?: number;
  file?: string;
  line?: number;
  isNoise?: boolean;
}

export interface SearchQuickJumpInput {
  query: string;
  category: QuickJumpCategory;
  session: TourSession | null;
  graph: CodeGraph | null;
  workspaceFiles: readonly WorkspaceFileEntry[];
  limit?: number;
}

function scoreTextMatch(
  tokens: readonly string[],
  primary: string,
  secondary = "",
  extra = ""
): number {
  if (!tokens.length) return 10;
  const pLower = primary.toLowerCase();
  const sLower = secondary.toLowerCase();
  const eLower = extra.toLowerCase();
  const combined = `${pLower} ${sLower} ${eLower}`;

  let total = 0;
  for (const tok of tokens) {
    if (!combined.includes(tok)) return -1;
    if (pLower === tok) total += 120;
    else if (pLower.startsWith(tok)) total += 75;
    else if (pLower.includes(tok)) total += 45;
    else if (sLower.includes(tok)) total += 24;
    else total += 10;
  }
  return total;
}

function clipPreview(text: string, maxLen = 96): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function searchQuickJumpItems(input: SearchQuickJumpInput): QuickJumpItem[] {
  const { session, graph, workspaceFiles, category } = input;
  const limit = input.limit ?? 32;
  const rawQuery = input.query.trim();
  const normalizedQuery = rawQuery.toLowerCase();
  const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
  const stepNumMatch = rawQuery.match(/^#?(\d+)$/);
  const exactStepNum = stepNumMatch ? Number(stepNumMatch[1]) : null;

  const visitedStepByFile = new Map<string, number>();
  if (session?.steps.length) {
    session.steps.forEach((step, idx) => {
      if (step.primaryFile && !visitedStepByFile.has(step.primaryFile)) {
        visitedStepByFile.set(step.primaryFile, idx);
      }
      for (const f of step.targetFiles) {
        if (!visitedStepByFile.has(f)) visitedStepByFile.set(f, idx);
      }
    });
  }

  const results: QuickJumpItem[] = [];

  // 1. Steps
  if ((category === "all" || category === "step") && session?.steps.length) {
    session.steps.forEach((step, idx) => {
      const num = idx + 1;
      const title = step.narrator.title || step.toolSummary || step.toolName || `步骤 #${num}`;
      const filePart = step.primaryFile
        ? step.focusRange
          ? `${step.primaryFile}:L${step.focusRange.startLine}${step.focusRange.endLine > step.focusRange.startLine ? `–${step.focusRange.endLine}` : ""}`
          : step.primaryFile
        : (step.toolName ?? step.actionKind);
      const extra = `${step.narrator.why} ${step.narrator.whatFound} ${step.turnPrompt ?? ""} #${num}`;

      let score: number;
      if (exactStepNum !== null && exactStepNum === num) {
        score = 300;
      } else if (!tokens.length) {
        // When browsing empty query, surface active step and nearby steps cleanly
        const dist = Math.abs(idx - Math.max(0, session.activeStepIndex));
        score = 90 - Math.min(dist, 50) * 0.5;
      } else {
        score = scoreTextMatch(tokens, title, filePart, extra);
        if (score < 0) return;
        score += 35; // Slight preference for narrative steps in "all"
      }

      results.push({
        id: `step:${step.id}`,
        category: "step",
        title,
        subtitle: clipPreview(
          step.narrator.whatFound ? `${filePart} · ${step.narrator.whatFound}` : filePart,
          104
        ),
        badge: `#${num}`,
        score,
        stepIndex: idx,
        file: step.primaryFile,
        line: step.focusRange?.startLine
      });
    });
  }

  // 2. Pinned Notes
  if ((category === "all" || category === "note") && session?.steps.length) {
    session.steps.forEach((step, idx) => {
      const notes = step.pinnedNotes ?? [];
      notes.forEach((note, noteIdx) => {
        const title = clipPreview(note.question || note.content, 72);
        const subtitle = clipPreview(note.content, 108);
        const score = !tokens.length
          ? 78 - idx * 0.1
          : scoreTextMatch(tokens, title, subtitle, `${step.primaryFile ?? ""} #${idx + 1}`);
        if (score < 0) return;
        results.push({
          id: `note:${step.id}:${note.id || noteIdx}`,
          category: "note",
          title,
          subtitle,
          badge: `#${idx + 1} 笔记`,
          score: score + 28,
          stepIndex: idx,
          file: step.primaryFile
        });
      });
    });
  }

  // 2.5 Review Annotations
  if ((category === "all" || category === "review") && session?.reviewAnnotations?.length) {
    for (const item of session.reviewAnnotations) {
      const kindLabel = REVIEW_KIND_LABELS[item.kind] ?? item.kind;
      const loc = `${item.file}:L${item.startLine}${item.endLine > item.startLine ? `–${item.endLine}` : ""}`;
      const title = clipPreview(item.comment, 84);
      const score = !tokens.length
        ? (item.resolved ? 52 : 82)
        : scoreTextMatch(tokens, title, loc, `${kindLabel} ${item.codeSnippet ?? ""}`);
      if (score < 0) continue;
      results.push({
        id: `review:${item.id}`,
        category: "review",
        title,
        subtitle: loc,
        badge: item.resolved ? `${kindLabel} ✓` : kindLabel,
        score: score + (item.resolved ? 4 : 30),
        file: item.file,
        line: item.startLine,
        stepIndex: item.stepIndex
      });
    }
  }

  // 3. Files
  if (category === "all" || category === "file") {
    const fileMap = new Map<string, { relPath: string; rank: number; symbols: number }>();
    for (const node of graph?.nodes ?? []) {
      fileMap.set(node.id, { relPath: node.id, rank: node.pageRank, symbols: node.symbols.length });
    }
    for (const entry of workspaceFiles) {
      if (!fileMap.has(entry.relPath)) {
        fileMap.set(entry.relPath, { relPath: entry.relPath, rank: 0, symbols: 0 });
      }
    }

    for (const item of fileMap.values()) {
      const visitedStep = visitedStepByFile.get(item.relPath);
      const noise = isNoisePath(item.relPath);
      const name = basename(item.relPath);
      if (!tokens.length) {
        // Without a query, only pre-populate visited or top-ranked files
        if (visitedStep === undefined && (noise || item.rank <= 0)) continue;
        const base = visitedStep !== undefined ? 74 : 40 + item.rank * 20;
        results.push({
          id: `file:${item.relPath}`,
          category: "file",
          title: name,
          subtitle: item.relPath,
          badge: visitedStep !== undefined ? `#${visitedStep + 1}` : undefined,
          score: base,
          file: item.relPath,
          stepIndex: visitedStep,
          isNoise: noise
        });
        continue;
      }

      const matchScore = scoreTextMatch(tokens, name, item.relPath);
      if (matchScore < 0) continue;
      let score = matchScore + (visitedStep !== undefined ? 26 : 0) + item.rank * 8;
      if (noise) score -= 35;
      results.push({
        id: `file:${item.relPath}`,
        category: "file",
        title: name,
        subtitle: item.relPath,
        badge: visitedStep !== undefined ? `#${visitedStep + 1}` : undefined,
        score,
        file: item.relPath,
        stepIndex: visitedStep,
        isNoise: noise
      });
    }
  }

  // 4. Symbols from CodeGraph
  if ((category === "all" || category === "symbol") && graph?.nodes.length) {
    for (const node of graph.nodes) {
      const noise = isNoisePath(node.id);
      const visitedStep = visitedStepByFile.get(node.id);
      if (!tokens.length && visitedStep === undefined && noise) continue;

      for (const sym of node.symbols) {
        if (!tokens.length) {
          if (visitedStep === undefined && node.pageRank < 0.2) continue;
          const base = (visitedStep !== undefined ? 58 : 28) + node.pageRank * 15 - (noise ? 30 : 0);
          results.push({
            id: `sym:${node.id}:${sym.startLine}:${sym.name}`,
            category: "symbol",
            title: sym.name,
            subtitle: `${node.id}:${sym.startLine}${sym.signature ? ` · ${clipPreview(sym.signature, 48)}` : ""}`,
            badge: sym.kind,
            score: base,
            file: node.id,
            line: sym.startLine,
            isNoise: noise
          });
          continue;
        }

        const matchScore = scoreTextMatch(tokens, sym.name, node.id, sym.signature ?? "");
        if (matchScore < 0) continue;
        let score = matchScore + (visitedStep !== undefined ? 22 : 0) + node.pageRank * 6;
        if (noise) score -= 40;
        results.push({
          id: `sym:${node.id}:${sym.startLine}:${sym.name}`,
          category: "symbol",
          title: sym.name,
          subtitle: `${node.id}:${sym.startLine}`,
          badge: sym.kind,
          score,
          file: node.id,
          line: sym.startLine,
          isNoise: noise
        });
      }
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.title.localeCompare(b.title);
  });

  if (!tokens.length && category === "all") {
    // Keep a balanced default preview when query is empty (steps + notes + reviews + files + symbols)
    const buckets: Record<Exclude<QuickJumpCategory, "all">, number> = {
      step: 0,
      note: 0,
      review: 0,
      file: 0,
      symbol: 0
    };
    const caps: Record<Exclude<QuickJumpCategory, "all">, number> = {
      step: 8,
      note: 5,
      review: 5,
      file: 6,
      symbol: 5
    };
    const balanced: QuickJumpItem[] = [];
    for (const item of results) {
      if (buckets[item.category] >= caps[item.category]) continue;
      buckets[item.category]++;
      balanced.push(item);
      if (balanced.length >= limit) break;
    }
    return balanced;
  }

  return results.slice(0, limit);
}
