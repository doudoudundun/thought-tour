import {
  buildInteractiveTourHtml as buildSharedInteractiveTourHtml,
  safeInteractiveHtmlSlug,
  type CodeGraph,
  type ExportedGraphPayload,
  type FileContentResponse,
  type TourSession
} from "@thought-tour/shared";
import { buildExplorationGraph } from "./explorationGraph.js";
import { apiFetch } from "./apiFetch.js";

export interface InteractiveHtmlExportOptions {
  graph?: CodeGraph | null;
  fileSnippets?: ReadonlyMap<string, FileContentResponse | string>;
  theme?: "dark" | "light";
}

function buildExportedGraph(
  graph: CodeGraph | null | undefined,
  session: TourSession
): ExportedGraphPayload | undefined {
  const built = buildExplorationGraph(
    graph ?? null,
    {
      repoRoot: session.repoRoot,
      activeStepIndex: Math.max(0, session.steps.length - 1),
      steps: session.steps,
      dossier: session.dossier
    },
    {
      showBlast: false,
      showCandidates: false,
      showExcluded: false,
      revealScope: "built"
    }
  );

  if (!built.nodes.length) return undefined;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const d of built.domains) {
    minX = Math.min(minX, d.x);
    minY = Math.min(minY, d.y);
    maxX = Math.max(maxX, d.x + d.width);
    maxY = Math.max(maxY, d.y + d.height);
  }
  for (const n of built.nodes) {
    minX = Math.min(minX, n.x - n.width / 2);
    minY = Math.min(minY, n.y - n.height / 2);
    maxX = Math.max(maxX, n.x + n.width / 2);
    maxY = Math.max(maxY, n.y + n.height / 2);
  }
  if (!Number.isFinite(minX)) return undefined;

  const pad = 28;
  const shiftX = pad - minX;
  const shiftY = pad - minY;
  const width = Math.max(420, Math.round(maxX - minX + pad * 2));
  const height = Math.max(260, Math.round(maxY - minY + pad * 2));

  return {
    width,
    height,
    domains: built.domains.map((d) => ({
      id: d.id,
      name: d.name,
      color: d.color,
      x: Math.round(d.x + shiftX),
      y: Math.round(d.y + shiftY),
      width: Math.round(d.width),
      height: Math.round(d.height)
    })),
    nodes: built.nodes.map((n) => ({
      file: n.file,
      label: n.file.split("/").pop() || n.file,
      x: Math.round(n.x + shiftX),
      y: Math.round(n.y + shiftY),
      width: Math.round(n.width),
      height: Math.round(n.height),
      kind: n.kind,
      color: n.moduleColor,
      firstStep: n.firstStep,
      steps: n.steps
    })),
    edges: built.edges.slice(0, 200).map((e) => ({
      source: e.from,
      target: e.to,
      kind: e.kind,
      ...(e.stepIndex !== undefined ? { stepIndex: e.stepIndex } : {})
    }))
  };
}

/**
 * Generates a self-contained, zero-dependency, XSS-safe offline interactive HTML walkthrough
 * backed by `@thought-tour/shared` so Web and headless CLI exports remain 100% identical
 * and losslessly re-importable into dynamic ThoughtTour sessions.
 */
export function buildInteractiveTourHtml(
  session: TourSession,
  options: InteractiveHtmlExportOptions = {}
): string {
  const slug = safeInteractiveHtmlSlug(session.title || session.task || "thought-tour");
  return buildSharedInteractiveTourHtml(session, {
    graph: options.graph,
    graphLayout: buildExportedGraph(options.graph, session) ?? null,
    fileSnippets: options.fileSnippets,
    theme: options.theme,
    suggestedFilename: `${slug}-interactive-tour.html`
  });
}

function isDesktopHost(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __THOUGHT_TOUR_DESKTOP__?: boolean }).__THOUGHT_TOUR_DESKTOP__)
  );
}

export async function downloadInteractiveTourHtml(
  session: TourSession,
  options: InteractiveHtmlExportOptions = {}
): Promise<{ filename: string; savedPath?: string; canceled?: boolean }> {
  const html = buildInteractiveTourHtml(session, options);
  const slug = safeInteractiveHtmlSlug(session.title || session.task || "thought-tour");
  const filename = `${slug}-interactive-tour.html`;

  if (isDesktopHost()) {
    try {
      const res = await apiFetch<{ savedPath?: string; canceled?: boolean }>("/api/export/save-html", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html, filename })
      });
      if (res.canceled) return { filename, canceled: true };
      if (res.savedPath) return { filename, savedPath: res.savedPath };
    } catch {
      // Fall back to standard browser blob download when native save dialog is unavailable.
    }
  }

  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 100);
  return { filename };
}
