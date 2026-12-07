import type { WorkbenchPaneId } from "../lib/workbenchLayout.js";

export type OverlayDrawerId = "none" | "intent" | "chat" | "tool" | "dsh" | "config" | "handoff";
export type DockableDrawerId = "intent" | "chat" | "tool";

export function isDockableDrawer(drawer: OverlayDrawerId): drawer is DockableDrawerId {
  return drawer === "intent" || drawer === "chat" || drawer === "tool";
}

export function openDrawerState(
  _current: OverlayDrawerId,
  target: Exclude<OverlayDrawerId, "none">
): OverlayDrawerId {
  return target;
}

export function toggleDrawerState(
  current: OverlayDrawerId,
  target: Exclude<OverlayDrawerId, "none">
): OverlayDrawerId {
  return current === target ? "none" : target;
}

export function reconcileDrawerOnDock(
  current: OverlayDrawerId,
  dockedPane: WorkbenchPaneId
): OverlayDrawerId {
  return current === dockedPane ? "none" : current;
}

export function resolveEscapeAction(state: {
  activeDrawer: OverlayDrawerId;
  maximizedPane: WorkbenchPaneId | null;
}): "close-drawer" | "unmaximize" | "none" {
  if (state.activeDrawer !== "none") return "close-drawer";
  if (state.maximizedPane !== null) return "unmaximize";
  return "none";
}
