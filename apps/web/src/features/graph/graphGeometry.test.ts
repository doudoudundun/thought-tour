import { describe, expect, it } from "vitest";
import type { ExplorationNode } from "../../lib/explorationGraph.js";
import {
  center,
  clipTextByWidth,
  computeGraphBounds,
  edgeGeometry,
  fit
} from "./graphGeometry.js";

function makeNode(file: string, x: number, y: number): ExplorationNode {
  return {
    file,
    moduleId: "src",
    moduleColor: "#8adac3",
    kind: "visited",
    lane: "spine",
    x,
    y,
    width: 308,
    height: 72,
    steps: [0],
    primarySteps: [0],
    firstStep: 0,
    latestStep: 0,
    isFrontier: false,
    active: false,
    activeRelated: false,
    upcoming: false,
    affected: false,
    newlyDiscovered: false,
    hasPivot: false,
    focusedSymbols: [],
    inDegree: 0,
    outDegree: 0
  };
}

describe("Graph geometry helpers", () => {
  it("computes bounding boxes, fits camera within bounds, and centers target nodes", () => {
    const a = makeNode("a.ts", 40, 60);
    const b = makeNode("b.ts", 40, 200);
    const bounds = computeGraphBounds([a, b], [{ x: 20, y: 30, width: 348, height: 260 }]);
    expect(bounds).toEqual({ left: 20, right: 368, top: 30, bottom: 290 });

    const fitted = fit([a, b], [], { width: 800, height: 600 });
    expect(fitted.scale).toBe(1);
    expect(fitted.x).toBeGreaterThan(0);

    const centered = center(b, { width: 800, height: 600 }, 1);
    expect(centered.x).toBeCloseTo(400 - (40 + 154));
  });

  it("produces distinct curve geometries for short vertical, backtrack, and self edges", () => {
    const top = makeNode("top.ts", 40, 40);
    const mid = makeNode("mid.ts", 40, 140);
    const shortGeom = edgeGeometry(top, mid, "trail", [top, mid]);
    expect(shortGeom.isVerticalShort).toBe(true);
    expect(shortGeom.d).toContain("C ");

    const jumpBack = edgeGeometry(mid, top, "trail", [top, mid]);
    expect(jumpBack.isVerticalShort).toBeUndefined();
    expect(jumpBack.midX).toBeLessThan(top.x);

    const selfGeom = edgeGeometry(top, top, "trail", [top]);
    expect(selfGeom.d).toContain("c 30 -32");
  });

  it("clips oversized labels cleanly with ellipsis", () => {
    expect(clipTextByWidth("veryLongFileNameExample.tsx", 60)).toMatch(/…$/);
    expect(clipTextByWidth("a.ts", 120)).toBe("a.ts");
  });
});
