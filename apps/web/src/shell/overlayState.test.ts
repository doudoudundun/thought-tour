import { describe, expect, it } from "vitest";
import {
  openDrawerState,
  reconcileDrawerOnDock,
  resolveEscapeAction,
  toggleDrawerState
} from "./overlayState.js";

describe("Overlay state reducer", () => {
  it("opens and toggles single active drawer cleanly", () => {
    expect(openDrawerState("none", "intent")).toBe("intent");
    expect(openDrawerState("intent", "chat")).toBe("chat");

    expect(toggleDrawerState("none", "tool")).toBe("tool");
    expect(toggleDrawerState("tool", "tool")).toBe("none");
    expect(toggleDrawerState("tool", "chat")).toBe("chat");
  });

  it("closes matching floating drawer when docked into DockWorkspace", () => {
    expect(reconcileDrawerOnDock("chat", "chat")).toBe("none");
    expect(reconcileDrawerOnDock("intent", "chat")).toBe("intent");
    expect(reconcileDrawerOnDock("config", "tool")).toBe("config");
  });

  it("prioritizes active drawer over maximized pane on Escape", () => {
    expect(resolveEscapeAction({ activeDrawer: "intent", maximizedPane: "graph" })).toBe(
      "close-drawer"
    );
    expect(resolveEscapeAction({ activeDrawer: "none", maximizedPane: "graph" })).toBe(
      "unmaximize"
    );
    expect(resolveEscapeAction({ activeDrawer: "none", maximizedPane: null })).toBe("none");
  });
});
