import { useCallback, useEffect, useState } from "react";
import type { WorkbenchPaneId } from "../lib/workbenchLayout.js";
import {
  openDrawerState,
  reconcileDrawerOnDock,
  resolveEscapeAction,
  toggleDrawerState,
  type OverlayDrawerId
} from "./overlayState.js";

export interface UseOverlayManagerOptions {
  maximizedPane: WorkbenchPaneId | null;
  onClearMaximized: () => void;
}

export interface OverlayManager {
  activeDrawer: OverlayDrawerId;
  openDrawer: (target: Exclude<OverlayDrawerId, "none">) => void;
  closeDrawer: () => void;
  toggleDrawer: (target: Exclude<OverlayDrawerId, "none">) => void;
  handlePaneDocked: (pane: WorkbenchPaneId) => void;
}

/**
 * Owns single-active floating overlay drawer state and coordinates global Escape priority.
 * Plain drawer open/close transitions rely on GPU-composited CSS animations instead of
 * full-viewport ViewTransition root snapshots to prevent backdrop-filter flashing on
 * both macOS (Safari/Chrome/WKWebView) and Windows (WebView2 Acrylic).
 */
export function useOverlayManager({
  maximizedPane,
  onClearMaximized
}: UseOverlayManagerOptions): OverlayManager {
  const [activeDrawer, setActiveDrawer] = useState<OverlayDrawerId>("none");

  const openDrawer = useCallback((target: Exclude<OverlayDrawerId, "none">) => {
    setActiveDrawer((cur) => openDrawerState(cur, target));
  }, []);

  const closeDrawer = useCallback(() => {
    setActiveDrawer("none");
  }, []);

  const toggleDrawer = useCallback((target: Exclude<OverlayDrawerId, "none">) => {
    setActiveDrawer((cur) => toggleDrawerState(cur, target));
  }, []);

  const handlePaneDocked = useCallback((pane: WorkbenchPaneId) => {
    setActiveDrawer((cur) => reconcileDrawerOnDock(cur, pane));
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      const action = resolveEscapeAction({ activeDrawer, maximizedPane });
      if (action === "close-drawer") {
        setActiveDrawer("none");
      } else if (action === "unmaximize") {
        onClearMaximized();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeDrawer, maximizedPane, onClearMaximized]);

  return {
    activeDrawer,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    handlePaneDocked
  };
}
