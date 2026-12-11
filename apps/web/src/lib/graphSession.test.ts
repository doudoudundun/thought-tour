import { expect, it } from "vitest";
import type { TourStep } from "@thought-tour/shared";
import { reuseGraphSteps } from "./graphSession.js";

const step: TourStep = {
  id: "step:0", index: 0, timestamp: "2026-12-10T00:00:00Z", phase: "read", actionKind: "read",
  toolSummary: "Read entry.ts", rawReasoning: "", primaryFile: "entry.ts", targetFiles: ["entry.ts"],
  blastRadiusFiles: [],
  narrator: { title: "读取入口", why: "确认调用方", whatFound: "入口调用加载函数", status: "ready", source: "heuristic" }
};

it("reuses exploration inputs across note edits and partial text while publishing finished narration", () => {
  const previous = [step];
  const withNote = { ...step, pinnedNotes: [{ id: "pin", content: "Bookmark", createdAt: step.timestamp }] };
  expect(reuseGraphSteps(previous, [withNote], "trail")).toBe(previous);
  const partial = { ...withNote, narrator: { ...step.narrator, title: "新的", status: "pending" as const } };
  expect(reuseGraphSteps(previous, [partial], "trail")).toBe(previous);
  const finished = { ...partial, narrator: { ...partial.narrator, title: "新的阶段说明", status: "ready" as const } };
  expect(reuseGraphSteps(previous, [finished], "trail")?.[0]).toBe(finished);
  expect(reuseGraphSteps(previous, [finished], "blueprint")).toBe(previous);
  expect(reuseGraphSteps(previous, [{ ...finished, primaryFile: "loader.ts" }], "blueprint")).not.toBe(previous);
});
