import { useMemo, useRef } from "react";
import type { TourSession, TourStep } from "@thought-tour/shared";

const blueprintFields = ["id", "actionKind", "primaryFile", "targetFiles"] as const;
const explorationFields = [
  ...blueprintFields, "focusRange", "discoveredFiles", "searchHits", "toolSummary",
  "rawReasoning", "toolArgs", "transitionLabel", "turnIndex", "turnPrompt", "blastRadiusFiles"
] as const;

export function reuseGraphSteps(
  previous: TourStep[] | undefined,
  steps: TourStep[] | undefined,
  lens: "trail" | "blueprint"
): TourStep[] | undefined {
  if (!steps) return undefined;
  const fields = lens === "trail" ? explorationFields : blueprintFields;
  let changed = previous?.length !== steps.length;
  const next = steps.map((step, index) => {
    const before = previous?.[index];
    if (before === step) return step;
    const note = step.narrator;
    const waiting = lens === "trail" && note?.status === "pending";
    const narrator = waiting && before?.id === step.id ? before.narrator : note;
    const oldNote = before?.narrator;
    const sameNote = lens === "blueprint" || (oldNote?.title === narrator?.title &&
      oldNote?.transitionLabel === narrator?.transitionLabel &&
      oldNote?.why === narrator?.why &&
      oldNote?.discardedHypothesis === narrator?.discardedHypothesis);
    if (before && sameNote && fields.every((field) => before[field] === step[field])) return before;
    changed = true;
    return narrator === note ? step : { ...step, narrator };
  });
  return changed ? next : previous;
}

export function useGraphSteps(session: TourSession | null, lens: "trail" | "blueprint", enabled = true) {
  const id = session?.id;
  const source = enabled ? session?.steps : undefined;
  const previous = useRef<{ id?: string; steps?: TourStep[] }>({});
  return useMemo(() => {
    if (!enabled) return undefined;
    const steps = reuseGraphSteps(previous.current.id === id ? previous.current.steps : undefined, source, lens);
    previous.current = { id, steps };
    return steps;
  }, [enabled, id, lens, source]);
}
