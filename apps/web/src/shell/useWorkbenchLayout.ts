import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runSharedTransition } from "../lib/sharedTransitions.js";
import {
  activateTab,
  dockPane,
  getDefaultLayout,
  getLayoutPresets,
  hasPane,
  listAvailablePaneIds,
  listVisiblePanes,
  loadCustomPresets,
  loadSavedLayout,
  moveOrDockPane,
  removePane,
  saveCustomPresets,
  saveLayout,
  updateSplitRatio,
  type CustomLayoutPreset,
  type DockDropZone,
  type LayoutNode,
  type WorkbenchLayoutPreset,
  type WorkbenchPaneId
} from "../lib/workbenchLayout.js";

const MAX_LAYOUT_HISTORY = 15;

export interface UseWorkbenchLayoutOptions {
  isVsCodeEmbed: boolean;
  onPaneDocked?: (pane: WorkbenchPaneId) => void;
}

/**
 * Encapsulates DockWorkspace split-tree state, 15-step undo history, custom presets,
 * pane maximize/restore, docking coordinates, and Alt+Shift+1-5/Z/M keyboard shortcuts.
 */
export function useWorkbenchLayout({
  isVsCodeEmbed,
  onPaneDocked
}: UseWorkbenchLayoutOptions) {
  const [layout, setLayout] = useState<LayoutNode>(() => loadSavedLayout(isVsCodeEmbed));
  const [layoutHistory, setLayoutHistory] = useState<LayoutNode[]>([]);
  const [customPresets, setCustomPresets] = useState<CustomLayoutPreset[]>(() =>
    loadCustomPresets(isVsCodeEmbed)
  );
  const [maximizedPane, setMaximizedPane] = useState<WorkbenchPaneId | null>(null);

  const onPaneDockedRef = useRef(onPaneDocked);
  onPaneDockedRef.current = onPaneDocked;

  const presets = useMemo(() => getLayoutPresets(isVsCodeEmbed), [isVsCodeEmbed]);
  const availablePanes = useMemo(() => listAvailablePaneIds(isVsCodeEmbed), [isVsCodeEmbed]);
  const visiblePanes = useMemo(() => listVisiblePanes(layout), [layout]);

  useEffect(() => {
    saveLayout(layout, isVsCodeEmbed);
  }, [isVsCodeEmbed, layout]);

  useEffect(() => {
    saveCustomPresets(customPresets, isVsCodeEmbed);
  }, [customPresets, isVsCodeEmbed]);

  useEffect(() => {
    if (maximizedPane && !hasPane(layout, maximizedPane)) {
      setMaximizedPane(null);
    }
  }, [layout, maximizedPane]);

  const commitLayout = useCallback((updater: (prev: LayoutNode) => LayoutNode) => {
    setLayout((prev) => {
      const next = updater(prev);
      if (next === prev) return prev;
      setLayoutHistory((hist) => [...hist.slice(-(MAX_LAYOUT_HISTORY - 1)), prev]);
      return next;
    });
  }, []);

  const handleUndoLayout = useCallback(() => {
    runSharedTransition(
      () => {
        setLayoutHistory((hist) => {
          if (!hist.length) return hist;
          const previous = hist[hist.length - 1];
          setMaximizedPane(null);
          setLayout(previous);
          return hist.slice(0, -1);
        });
      },
      { kind: "layout" }
    );
  }, []);

  const handleSaveCustomPreset = useCallback(
    (rawLabel: string) => {
      const label = rawLabel.trim().slice(0, 20);
      if (!label) return;
      const entry: CustomLayoutPreset = {
        id: `custom-${Date.now()}`,
        label,
        layout,
        createdAt: new Date().toISOString()
      };
      setCustomPresets((prev) => [entry, ...prev.filter((p) => p.label !== label)].slice(0, 6));
    },
    [layout]
  );

  const handleDeleteCustomPreset = useCallback((id: string) => {
    setCustomPresets((prev) => prev.filter((p) => p.id !== id));
  }, []);

  const ensurePaneDocked = useCallback(
    (pane: WorkbenchPaneId) => {
      runSharedTransition(
        () => {
          commitLayout((prev) => {
            if (hasPane(prev, pane)) return activateTab(prev, pane);
            if (pane === "chat") {
              const dockSide =
                typeof window !== "undefined" &&
                (isVsCodeEmbed ? window.innerWidth >= 860 : window.innerWidth >= 780);
              return dockPane(
                prev,
                "chat",
                undefined,
                dockSide ? "right" : "bottom",
                dockSide ? 0.34 : 0.42
              );
            }
            if (pane === "tool") {
              const anchor = hasPane(prev, "code")
                ? "code"
                : hasPane(prev, "graph")
                  ? "graph"
                  : undefined;
              return dockPane(prev, "tool", anchor, "bottom", 0.36);
            }
            if (pane === "intent") {
              const anchor = hasPane(prev, "guide") ? "guide" : undefined;
              const dockLeft =
                !isVsCodeEmbed && typeof window !== "undefined" && window.innerWidth >= 1024;
              return dockPane(prev, "intent", anchor, dockLeft ? "left" : "top", dockLeft ? 0.34 : 0.3);
            }
            if (pane === "code") {
              return dockPane(prev, "code", undefined, "left", 0.45);
            }
            if (pane === "guide") {
              const anchor = hasPane(prev, "graph") ? "graph" : undefined;
              return dockPane(prev, "guide", anchor, "top", 0.36);
            }
            const anchor = hasPane(prev, "guide") ? "guide" : undefined;
            return dockPane(prev, "graph", anchor, "bottom", 0.62);
          });
          onPaneDockedRef.current?.(pane);
        },
        { kind: "layout" }
      );
    },
    [commitLayout, isVsCodeEmbed]
  );

  const removeDockedPane = useCallback(
    (pane: WorkbenchPaneId) => {
      if (visiblePanes.length <= 1) return;
      runSharedTransition(
        () => {
          if (maximizedPane === pane) setMaximizedPane(null);
          commitLayout((prev) => removePane(prev, pane));
        },
        { kind: "layout" }
      );
    },
    [commitLayout, maximizedPane, visiblePanes.length]
  );

  const togglePane = useCallback(
    (pane: WorkbenchPaneId) => {
      if (hasPane(layout, pane)) {
        removeDockedPane(pane);
        return;
      }
      ensurePaneDocked(pane);
    },
    [ensurePaneDocked, layout, removeDockedPane]
  );

  const handleActivateTab = useCallback((pane: WorkbenchPaneId) => {
    setLayout((prev) => activateTab(prev, pane));
  }, []);

  const handleResizeSplit = useCallback((splitId: string, ratio: number) => {
    setLayout((prev) => updateSplitRatio(prev, splitId, ratio));
  }, []);

  const handleMovePane = useCallback(
    (source: WorkbenchPaneId, target: WorkbenchPaneId, zone: DockDropZone) => {
      runSharedTransition(
        () => {
          commitLayout((prev) => moveOrDockPane(prev, source, target, zone));
        },
        { kind: "layout" }
      );
    },
    [commitLayout]
  );

  const handleApplyPreset = useCallback(
    (preset: WorkbenchLayoutPreset) => {
      runSharedTransition(
        () => {
          setMaximizedPane(null);
          commitLayout(() => preset.layout);
          for (const p of listVisiblePanes(preset.layout)) {
            onPaneDockedRef.current?.(p);
          }
        },
        { kind: "layout" }
      );
    },
    [commitLayout]
  );

  const handleApplyCustomPreset = useCallback(
    (preset: CustomLayoutPreset) => {
      runSharedTransition(
        () => {
          setMaximizedPane(null);
          commitLayout(() => preset.layout);
          for (const p of listVisiblePanes(preset.layout)) {
            onPaneDockedRef.current?.(p);
          }
        },
        { kind: "layout" }
      );
    },
    [commitLayout]
  );

  const handleResetLayout = useCallback(() => {
    const def = getDefaultLayout(isVsCodeEmbed);
    runSharedTransition(
      () => {
        setMaximizedPane(null);
        commitLayout(() => def);
        for (const p of listVisiblePanes(def)) {
          onPaneDockedRef.current?.(p);
        }
      },
      { kind: "layout" }
    );
  }, [commitLayout, isVsCodeEmbed]);

  const clearMaximized = useCallback(() => {
    runSharedTransition(() => setMaximizedPane(null), { kind: "layout" });
  }, []);

  const toggleMaximize = useCallback((pane: WorkbenchPaneId) => {
    runSharedTransition(
      () => {
        setMaximizedPane((cur) => (cur === pane ? null : pane));
      },
      { kind: "layout" }
    );
  }, []);

  useEffect(() => {
    function onLayoutShortcut(event: KeyboardEvent) {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const presetMatch = /^Digit([1-5])$/.exec(event.code);
      if (presetMatch) {
        const idx = Number(presetMatch[1]) - 1;
        const targetPreset = presets[idx];
        if (targetPreset) {
          event.preventDefault();
          handleApplyPreset(targetPreset);
        }
        return;
      }
      if (event.code === "KeyZ") {
        event.preventDefault();
        handleUndoLayout();
        return;
      }
      if (event.code === "KeyM") {
        event.preventDefault();
        runSharedTransition(
          () => {
            setMaximizedPane((cur) =>
              cur ? null : hasPane(layout, "graph") ? "graph" : (visiblePanes[0] ?? null)
            );
          },
          { kind: "layout" }
        );
      }
    }
    window.addEventListener("keydown", onLayoutShortcut);
    return () => window.removeEventListener("keydown", onLayoutShortcut);
  }, [handleApplyPreset, handleUndoLayout, layout, presets, visiblePanes]);

  return {
    layout,
    presets,
    availablePanes,
    visiblePanes,
    maximizedPane,
    setMaximizedPane,
    clearMaximized,
    toggleMaximize,
    canUndoLayout: layoutHistory.length > 0,
    customPresets,
    ensurePaneDocked,
    removeDockedPane,
    togglePane,
    handleActivateTab,
    handleResizeSplit,
    handleMovePane,
    handleApplyPreset,
    handleApplyCustomPreset,
    handleSaveCustomPreset,
    handleDeleteCustomPreset,
    handleResetLayout,
    handleUndoLayout
  };
}
