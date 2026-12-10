import { memo, useCallback, useRef } from "react";
import type { OverviewRulerMarker } from "./codeNavigation.js";

interface CodeOverviewRulerProps {
  totalLines: number;
  markers: readonly OverviewRulerMarker[];
  viewportTopPct: number;
  viewportHeightPct: number;
  onJumpToLine: (line: number) => void;
  onSelectStep?: (stepIndex: number) => void;
}

export const CodeOverviewRuler = memo(function CodeOverviewRuler({
  totalLines,
  markers,
  viewportTopPct,
  viewportHeightPct,
  onJumpToLine,
  onSelectStep
}: CodeOverviewRulerProps) {
  const trackRef = useRef<HTMLDivElement>(null);

  const jumpFromClientY = useCallback(
    (clientY: number) => {
      const el = trackRef.current;
      if (!el || totalLines <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const line = Math.max(1, Math.min(totalLines, Math.round(ratio * (totalLines - 1)) + 1));
      onJumpToLine(line);
    },
    [onJumpToLine, totalLines]
  );

  if (totalLines <= 0) return null;

  return (
    <div
      ref={trackRef}
      className="code-overview-ruler"
      role="region"
      aria-label="文件聚焦与命中全局标尺"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest(".code-overview-marker")) return;
        jumpFromClientY(e.clientY);
      }}
    >
      <div
        className="code-overview-viewport"
        style={{
          top: `${viewportTopPct}%`,
          height: `${Math.max(2.5, viewportHeightPct)}%`
        }}
        aria-hidden="true"
      />
      {markers.map((marker) => (
        <button
          key={marker.id}
          type="button"
          className={`code-overview-marker is-${marker.kind}`}
          style={{
            top: `${marker.topPct}%`,
            height: `${Math.max(marker.kind === "active-focus" || marker.kind === "other-step" ? 0.9 : 0.45, marker.heightPct)}%`
          }}
          title={marker.label}
          aria-label={marker.label}
          onClick={(e) => {
            e.stopPropagation();
            if (marker.kind === "other-step" && marker.stepIndex !== undefined && onSelectStep) {
              onSelectStep(marker.stepIndex);
            } else {
              onJumpToLine(marker.startLine);
            }
          }}
        />
      ))}
    </div>
  );
});
