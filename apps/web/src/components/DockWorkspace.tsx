import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { GripVertical, Maximize2, Minimize2, X } from "lucide-react";
import { useSharedPill } from "../lib/sharedTransitions.js";
import {
  getLeafPanes,
  leaf,
  listVisiblePanes,
  WORKBENCH_PANE_LABELS,
  type DockDropZone,
  type LayoutLeafNode,
  type LayoutNode,
  type WorkbenchPaneId
} from "../lib/workbenchLayout.js";

export interface DockPaneDescriptor {
  title?: string;
  meta?: string;
  headerExtra?: ReactNode;
  content: ReactNode;
}

export interface DockWorkspaceProps {
  layout: LayoutNode;
  maximizedPane: WorkbenchPaneId | null;
  renderPane: (pane: WorkbenchPaneId) => DockPaneDescriptor;
  onResizeSplit: (splitId: string, ratio: number) => void;
  onMovePane: (source: WorkbenchPaneId, target: WorkbenchPaneId, zone: DockDropZone) => void;
  onRemovePane: (pane: WorkbenchPaneId) => void;
  onToggleMaximize: (pane: WorkbenchPaneId) => void;
  onActivateTab: (pane: WorkbenchPaneId) => void;
}

interface DragSessionState {
  source: WorkbenchPaneId;
  sourceGroupPanes: WorkbenchPaneId[];
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  dropTarget: { target: WorkbenchPaneId; zone: DockDropZone } | null;
}

const DROP_ZONE_LABELS: Record<DockDropZone, string> = {
  left: "停靠到左侧",
  right: "停靠到右侧",
  top: "停靠到上方",
  bottom: "停靠到下方",
  tab: "合并为标签页",
  swap: "交换位置"
};

function computeDropZone(rect: DOMRect, clientX: number, clientY: number): DockDropZone {
  const relX = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
  const relY = Math.min(1, Math.max(0, (clientY - rect.top) / Math.max(1, rect.height)));
  if (relX >= 0.27 && relX <= 0.73 && relY >= 0.27 && relY <= 0.73) {
    return "tab";
  }
  const dLeft = relX;
  const dRight = 1 - relX;
  const dTop = relY;
  const dBottom = 1 - relY;
  const closest = Math.min(dLeft, dRight, dTop, dBottom);
  if (closest === dLeft) return "left";
  if (closest === dRight) return "right";
  if (closest === dTop) return "top";
  return "bottom";
}

function hitTestDockPane(
  source: WorkbenchPaneId,
  sourceGroupPanes: WorkbenchPaneId[],
  clientX: number,
  clientY: number
): { target: WorkbenchPaneId; zone: DockDropZone } | null {
  const elements = document.elementsFromPoint(clientX, clientY);
  for (const el of elements) {
    const paneEl = el instanceof HTMLElement ? el.closest<HTMLElement>("[data-dock-pane]") : null;
    if (!paneEl) continue;
    const target = paneEl.dataset.dockPane as WorkbenchPaneId | undefined;
    if (!target) continue;
    const rect = paneEl.getBoundingClientRect();
    const zone = computeDropZone(rect, clientX, clientY);
    if (sourceGroupPanes.includes(target)) {
      if (sourceGroupPanes.length > 1 && zone !== "tab") {
        return { target: source, zone };
      }
      continue;
    }
    return { target, zone };
  }
  return null;
}

function DockTabStrip({
  panes,
  activePane,
  visibleCount,
  draggingSource,
  onStartDrag,
  onActivateTab,
  onRemovePane
}: {
  panes: WorkbenchPaneId[];
  activePane: WorkbenchPaneId;
  visibleCount: number;
  draggingSource: WorkbenchPaneId | null;
  onStartDrag: (event: React.PointerEvent, source: WorkbenchPaneId, group: WorkbenchPaneId[]) => void;
  onActivateTab: (pane: WorkbenchPaneId) => void;
  onRemovePane: (pane: WorkbenchPaneId) => void;
}) {
  const tabPill = useSharedPill<HTMLDivElement>(activePane, [panes.join(",")]);

  return (
    <div
      className="dock-tab-strip lg-shared-track"
      role="tablist"
      aria-label="停靠模块标签"
      ref={tabPill.containerRef}
    >
      <span
        className={`${tabPill.indicatorClassName} lg-shared-pill-dock`}
        style={tabPill.indicatorStyle}
        aria-hidden="true"
      />
      {panes.map((tabPane) => {
        const selected = tabPane === activePane;
        const tabTitle = WORKBENCH_PANE_LABELS[tabPane];
        const isTabDragging = draggingSource === tabPane;
        return (
          <div
            key={tabPane}
            role="tab"
            tabIndex={selected ? 0 : -1}
            aria-selected={selected}
            data-dock-tab={tabPane}
            data-shared-pill-active={selected ? "true" : undefined}
            className={`dock-tab${selected ? " is-active" : ""}${
              isTabDragging ? " is-drag-source" : ""
            }`}
            title="点击切换标签，按住拖拽至其他区域可拆分为独立分屏"
            onPointerDown={(event) => onStartDrag(event, tabPane, panes)}
            onClick={() => onActivateTab(tabPane)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onActivateTab(tabPane);
              }
            }}
          >
            <GripVertical size={10} className="dock-grip-icon" aria-hidden="true" />
            <span className="dock-tab-label">{tabTitle}</span>
            {visibleCount > 1 && (
              <button
                type="button"
                className="dock-tab-close"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onRemovePane(tabPane);
                }}
                title={`隐藏 ${tabTitle}`}
                aria-label={`关闭 ${tabTitle}`}
              >
                <X size={10} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function DockWorkspace({
  layout,
  maximizedPane,
  renderPane,
  onResizeSplit,
  onMovePane,
  onRemovePane,
  onToggleMaximize,
  onActivateTab
}: DockWorkspaceProps) {
  const [dragState, setDragState] = useState<DragSessionState | null>(null);
  const dragRef = useRef<DragSessionState | null>(null);
  const onMovePaneRef = useRef(onMovePane);
  onMovePaneRef.current = onMovePane;

  const visibleCount = listVisiblePanes(layout).length;

  useEffect(() => {
    return () => {
      document.body.classList.remove("is-dock-dragging");
    };
  }, []);

  useEffect(() => {
    if (!dragState) return;

    function handleMove(event: PointerEvent) {
      const current = dragRef.current;
      if (!current) return;
      const dist = Math.hypot(event.clientX - current.startX, event.clientY - current.startY);
      const active = current.active || dist >= 6;
      if (!active) return;

      if (!current.active) {
        document.body.classList.add("is-dock-dragging");
      }
      const dropTarget = hitTestDockPane(
        current.source,
        current.sourceGroupPanes,
        event.clientX,
        event.clientY
      );
      const next: DragSessionState = {
        ...current,
        active: true,
        x: event.clientX,
        y: event.clientY,
        dropTarget
      };
      dragRef.current = next;
      setDragState(next);
    }

    function finishDrag(commit: boolean) {
      const current = dragRef.current;
      dragRef.current = null;
      setDragState(null);
      document.body.classList.remove("is-dock-dragging");
      if (commit && current?.active && current.dropTarget) {
        onMovePaneRef.current(
          current.source,
          current.dropTarget.target,
          current.dropTarget.zone
        );
      }
    }

    function handleUp() {
      finishDrag(true);
    }

    function handleCancel() {
      finishDrag(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        finishDrag(false);
      }
    }

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [Boolean(dragState)]);

  const startPaneDrag = (
    event: React.PointerEvent,
    source: WorkbenchPaneId,
    sourceGroupPanes: WorkbenchPaneId[]
  ) => {
    if (event.button !== 0 || maximizedPane) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    const initial: DragSessionState = {
      source,
      sourceGroupPanes,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
      dropTarget: null
    };
    dragRef.current = initial;
    setDragState(initial);
  };

  const renderLeaf = (node: LayoutLeafNode, isMaximized: boolean) => {
    const panes = getLeafPanes(node);
    const activePane = node.pane;
    const isTabbed = !isMaximized && panes.length > 1;
    const desc = renderPane(activePane);
    const title = desc.title ?? WORKBENCH_PANE_LABELS[activePane];
    const isSource = Boolean(dragState?.active && dragState.source === activePane);
    const targetPane = dragState?.dropTarget?.target;
    const previewZone =
      dragState?.active && targetPane && panes.includes(targetPane)
        ? dragState.dropTarget!.zone
        : null;

    return (
      <section
        className={`dock-pane${isSource ? " is-drag-source" : ""}${
          previewZone ? " is-drop-target" : ""
        }${isMaximized ? " is-maximized" : ""}`}
        style={isSource ? undefined : ({ viewTransitionName: `tt-pane-${activePane}` } as CSSProperties)}
        data-dock-pane={activePane}
        data-dock-leaf-id={node.id}
        aria-label={title}
      >
        <header className="dock-pane-bar">
          {isTabbed ? (
            <DockTabStrip
              panes={panes}
              activePane={activePane}
              visibleCount={visibleCount}
              draggingSource={dragState?.active ? dragState.source : null}
              onStartDrag={startPaneDrag}
              onActivateTab={onActivateTab}
              onRemovePane={onRemovePane}
            />
          ) : (
            <div
              className="dock-pane-drag"
              onPointerDown={(event) => startPaneDrag(event, activePane, panes)}
              title={
                maximizedPane
                  ? "还原分屏后可拖拽调整模块位置"
                  : "按住拖拽到其他模块边缘或中心可分屏停靠 / 合并为标签页"
              }
            >
              {!maximizedPane && (
                <GripVertical size={12} className="dock-grip-icon" aria-hidden="true" />
              )}
              <span className="dock-pane-title">{title}</span>
              {desc.meta && (
                <span className="dock-pane-meta" title={desc.meta}>
                  {desc.meta}
                </span>
              )}
            </div>
          )}
          <div className="dock-pane-actions">
            {desc.headerExtra}
            <button
              type="button"
              className="dock-bar-btn"
              onClick={() => onToggleMaximize(activePane)}
              title={isMaximized ? "还原模块布局" : `全屏展开 ${title}`}
              aria-label={isMaximized ? `还原 ${title}` : `最大化 ${title}`}
              aria-pressed={isMaximized}
            >
              {isMaximized ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
            </button>
            <button
              type="button"
              className="dock-bar-btn"
              disabled={visibleCount <= 1}
              onClick={() => onRemovePane(activePane)}
              title={visibleCount <= 1 ? "至少保留一个模块" : `收起 ${title}`}
              aria-label={`隐藏 ${title}`}
            >
              <X size={11} />
            </button>
          </div>
        </header>

        <div className="dock-pane-body">{desc.content}</div>

        {previewZone && (
          <div className={`dock-drop-preview is-${previewZone}`} aria-hidden="true">
            <span>{DROP_ZONE_LABELS[previewZone]}</span>
          </div>
        )}
      </section>
    );
  };

  const renderNode = (node: LayoutNode): ReactNode => {
    if (node.kind === "leaf") {
      return renderLeaf(node, false);
    }
    const isRow = node.direction === "row";
    const pct = (node.ratio * 100).toFixed(3);
    const gridStyle: CSSProperties = isRow
      ? { gridTemplateColumns: `minmax(0, calc(${pct}% - 3px)) 6px minmax(0, 1fr)` }
      : { gridTemplateRows: `minmax(0, calc(${pct}% - 3px)) 6px minmax(0, 1fr)` };

    return (
      <div className={`dock-split is-${node.direction}`} style={gridStyle}>
        {renderNode(node.a)}
        <div
          className={`dock-splitter is-${node.direction}`}
          role="separator"
          aria-orientation={isRow ? "vertical" : "horizontal"}
          aria-label={isRow ? "调整左右分栏比例" : "调整上下分栏比例"}
          aria-valuemin={15}
          aria-valuemax={85}
          aria-valuenow={Math.round(node.ratio * 100)}
          tabIndex={0}
          title="拖拽调整分栏尺寸，双击均分"
          onPointerDown={(event) => {
            if (event.button === 0) {
              event.currentTarget.setPointerCapture(event.pointerId);
            }
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
            if (!bounds) return;
            const nextRatio = isRow
              ? (event.clientX - bounds.left) / Math.max(1, bounds.width)
              : (event.clientY - bounds.top) / Math.max(1, bounds.height);
            onResizeSplit(node.id, nextRatio);
          }}
          onKeyDown={(event) => {
            const decKey = isRow ? "ArrowLeft" : "ArrowUp";
            const incKey = isRow ? "ArrowRight" : "ArrowDown";
            if (event.key !== decKey && event.key !== incKey) return;
            event.preventDefault();
            onResizeSplit(node.id, node.ratio + (event.key === incKey ? 0.04 : -0.04));
          }}
          onDoubleClick={() => onResizeSplit(node.id, 0.5)}
        />
        {renderNode(node.b)}
      </div>
    );
  };

  return (
    <div className="dock-workspace">
      {maximizedPane ? renderLeaf(leaf(maximizedPane), true) : renderNode(layout)}

      {dragState?.active && (
        <div
          className="dock-drag-ghost"
          style={{
            transform: `translate3d(${Math.round(dragState.x + 12)}px, ${Math.round(dragState.y + 12)}px, 0)`
          }}
          aria-hidden="true"
        >
          <GripVertical size={11} />
          <span>{WORKBENCH_PANE_LABELS[dragState.source]}</span>
          {dragState.dropTarget && (
            <small>{DROP_ZONE_LABELS[dragState.dropTarget.zone]}</small>
          )}
        </div>
      )}
    </div>
  );
}
