import { describe, expect, it } from "vitest";
import {
  activateTab,
  dockAsTab,
  dockPane,
  findSplitRatio,
  getDefaultLayout,
  getLayoutPresets,
  getLeafPanes,
  hasPane,
  leaf,
  listAvailablePaneIds,
  listVisiblePanes,
  moveOrDockPane,
  removePane,
  sanitizeLayoutTree,
  split,
  tabGroup,
  updateSplitRatio
} from "./workbenchLayout.js";

describe("workbenchLayout", () => {
  it("builds distinct web and VS Code embed presets without invalid panes", () => {
    const webPresets = getLayoutPresets(false);
    const embedPresets = getLayoutPresets(true);
    expect(webPresets).toHaveLength(5);
    expect(embedPresets).toHaveLength(5);

    expect(listVisiblePanes(webPresets[0].layout)).toEqual(["code", "guide", "graph"]);
    expect(listVisiblePanes(embedPresets[0].layout)).toEqual(["guide", "graph"]);
    expect(webPresets.some((p) => p.id === "compact-tabs")).toBe(true);
    expect(embedPresets.some((p) => p.id === "compact-tabs")).toBe(true);
    for (const p of embedPresets) {
      expect(hasPane(p.layout, "code")).toBe(false);
    }
    expect(listAvailablePaneIds(false)).toContain("code");
    expect(listAvailablePaneIds(true)).not.toContain("code");
  });

  it("updates and clamps split ratios cleanly", () => {
    const base = getDefaultLayout(true);
    expect(base.kind).toBe("split");
    if (base.kind !== "split") return;

    const widened = updateSplitRatio(base, base.id, 0.99);
    expect(findSplitRatio(widened, base.id)).toBe(0.85);

    const narrowed = updateSplitRatio(base, base.id, 0.02);
    expect(findSplitRatio(narrowed, base.id)).toBe(0.15);

    const exact = updateSplitRatio(base, base.id, 0.42);
    expect(findSplitRatio(exact, base.id)).toBe(0.42);
  });

  it("moves, swaps, docks, and removes panes while collapsing orphan splits and protecting the last leaf", () => {
    const start = split("row", 0.5, leaf("code"), split("column", 0.4, leaf("guide"), leaf("graph"), "s2"), "s1");

    // Self-drop is a no-op
    expect(moveOrDockPane(start, "guide", "guide", "left")).toBe(start);

    // Swap panes in place
    const swapped = moveOrDockPane(start, "code", "graph", "swap");
    expect(listVisiblePanes(swapped)).toEqual(["graph", "guide", "code"]);

    // Directional splits: top/bottom/left/right
    const movedLeft = moveOrDockPane(start, "graph", "code", "left", 0.35);
    expect(listVisiblePanes(movedLeft)).toEqual(["graph", "code", "guide"]);
    expect(movedLeft.kind).toBe("split");
    if (movedLeft.kind === "split") {
      expect(movedLeft.direction).toBe("row");
      expect(movedLeft.a.kind).toBe("split");
      if (movedLeft.a.kind === "split") {
        expect(movedLeft.a.ratio).toBe(0.35);
        expect(movedLeft.a.a).toMatchObject({ kind: "leaf", pane: "graph" });
        expect(movedLeft.a.b).toMatchObject({ kind: "leaf", pane: "code" });
      }
    }

    const movedTop = moveOrDockPane(start, "guide", "code", "top", 0.5);
    expect(listVisiblePanes(movedTop)).toEqual(["guide", "code", "graph"]);

    // Dock a new hidden pane anchored beside graph
    const withIntent = dockPane(start, "intent", "graph", "right", 0.36);
    expect(listVisiblePanes(withIntent)).toEqual(["code", "guide", "graph", "intent"]);
    expect(hasPane(withIntent, "intent")).toBe(true);

    // Remove collapses parent split cleanly
    const stripped = removePane(withIntent, "intent");
    expect(listVisiblePanes(stripped)).toEqual(["code", "guide", "graph"]);

    // Refuse to remove the final surviving pane
    const single = removePane(removePane(start, "guide"), "graph");
    expect(listVisiblePanes(single)).toEqual(["code"]);
    expect(removePane(single, "code")).toEqual(single);
  });

  it("sanitizes corrupted or duplicated layout payloads and strips code pane in VS Code embed", () => {
    const dirty = {
      kind: "split",
      id: "dup",
      direction: "row",
      ratio: 5,
      a: { kind: "leaf", pane: "code" },
      b: {
        kind: "split",
        id: "dup",
        direction: "column",
        ratio: 0.01,
        a: { kind: "leaf", pane: "code" }, // duplicate
        b: {
          kind: "split",
          direction: "column",
          ratio: 0.5,
          a: { kind: "leaf", pane: "guide" },
          b: { kind: "leaf", pane: "bogus" }
        }
      }
    };

    const webSafe = sanitizeLayoutTree(dirty, false);
    expect(webSafe).not.toBeNull();
    expect(listVisiblePanes(webSafe!)).toEqual(["code", "guide"]);
    expect(findSplitRatio(webSafe!, "dup")).toBe(0.85);

    const embedSafe = sanitizeLayoutTree(dirty, true);
    expect(embedSafe).toEqual({ kind: "leaf", id: "pane-guide", pane: "guide" });

    expect(sanitizeLayoutTree({ kind: "leaf", pane: "nope" }, true)).toBeNull();
    expect(sanitizeLayoutTree(null, false)).toBeNull();
  });

  it("merges panes into tab groups, activates tabs, tears out tabs to edges, and closes individual tabs cleanly", () => {
    const start = split("column", 0.4, leaf("guide"), leaf("graph"), "root");

    const tabbed = dockAsTab(start, "intent", "guide");
    expect(listVisiblePanes(tabbed)).toEqual(["guide", "intent", "graph"]);
    if (tabbed.kind === "split" && tabbed.a.kind === "leaf") {
      expect(getLeafPanes(tabbed.a)).toEqual(["guide", "intent"]);
      expect(tabbed.a.pane).toBe("intent");
    }

    const activated = activateTab(tabbed, "guide");
    if (activated.kind === "split" && activated.a.kind === "leaf") {
      expect(activated.a.pane).toBe("guide");
    }

    const tornOut = moveOrDockPane(tabbed, "intent", "intent", "right", 0.4);
    expect(tornOut.kind).toBe("split");
    if (tornOut.kind === "split" && tornOut.a.kind === "split") {
      expect(tornOut.a.direction).toBe("row");
      expect(tornOut.a.a).toMatchObject({ kind: "leaf", pane: "guide" });
      expect(tornOut.a.b).toMatchObject({ kind: "leaf", pane: "intent" });
    }

    const threeTabs = tabGroup(["guide", "intent", "chat"], "intent", "t3");
    const withGraph = split("column", 0.45, threeTabs, leaf("graph"), "outer");
    const removedActive = removePane(withGraph, "intent");
    if (removedActive.kind === "split" && removedActive.a.kind === "leaf") {
      expect(getLeafPanes(removedActive.a)).toEqual(["guide", "chat"]);
      expect(removedActive.a.pane).toBe("chat");
    }
    const removedSingleLeft = removePane(removedActive, "guide");
    if (removedSingleLeft.kind === "split" && removedSingleLeft.a.kind === "leaf") {
      expect(removedSingleLeft.a).toEqual({ kind: "leaf", id: "t3", pane: "chat" });
    }

    const dirtyTabbed = {
      kind: "split",
      id: "s",
      direction: "column",
      ratio: 0.4,
      a: { kind: "leaf", id: "tl", pane: "intent", tabs: ["code", "guide", "bogus", "guide", "intent"] },
      b: { kind: "leaf", id: "gl", pane: "graph", tabs: ["intent", "graph"] }
    };
    const sanitizedEmbed = sanitizeLayoutTree(dirtyTabbed, true);
    expect(sanitizedEmbed?.kind).toBe("split");
    if (sanitizedEmbed?.kind === "split" && sanitizedEmbed.a.kind === "leaf" && sanitizedEmbed.b.kind === "leaf") {
      expect(getLeafPanes(sanitizedEmbed.a)).toEqual(["guide", "intent"]);
      expect(sanitizedEmbed.a.pane).toBe("intent");
      expect(sanitizedEmbed.b).toEqual({ kind: "leaf", id: "gl", pane: "graph" });
    }
  });
});
