import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, ArrowUpToLine, ChevronsUpDown, FoldVertical, LoaderCircle } from "lucide-react";
import {
  type FileChangeKind,
  type StepFileEditDiff
} from "@thought-tour/shared";
import {
  buildExpandedGapLines,
  computeDiffContextGaps,
  getDiffLanguage,
  overlayDiffTokens,
  prepareDiffHunks,
  type DiffContextGap,
  type DiffFindMatch,
  type DiffGapExpansion,
  type DiffLayout,
  type DiffLine,
  type SplitDiffRow
} from "../lib/diffPresentation.js";
import { useSharedPill } from "../lib/sharedTransitions.js";
import type { FileFindMatch } from "../lib/stepPresentation.js";
import { tokenizeDocumentCached, type SyntaxToken } from "../lib/syntaxHighlight.js";

const CHANGE_KIND_LABELS: Record<FileChangeKind, string> = {
  modify: "修改",
  create: "新建",
  delete: "删除",
  rename: "重命名"
};

export function ChangeKindTag({ kind }: { kind: FileChangeKind }) {
  return <span className={`change-kind-tag is-${kind}`}>{CHANGE_KIND_LABELS[kind]}</span>;
}

export function DiffCounts({
  additions,
  deletions,
  separator = false
}: { additions: number; deletions: number; separator?: boolean }) {
  return (
    <span className="diff-counts" aria-label={`新增 ${additions} 行，删除 ${deletions} 行`}>
      <span className="diff-count-add">+{additions}</span>
      {separator && <span className="diff-count-separator" aria-hidden="true">/</span>}
      <span className="diff-count-del">-{deletions}</span>
    </span>
  );
}

const DIFF_LAYOUTS = [["unified", "统一"], ["split", "分栏"]] as const;

export function DiffLayoutToggle({
  layout,
  onChange
}: { layout: DiffLayout; onChange: (layout: DiffLayout) => void }) {
  const pill = useSharedPill<HTMLDivElement>(layout);
  return (
    <div
      ref={pill.containerRef}
      className="code-diff-mode code-diff-layout lg-shared-track"
      role="group"
      aria-label="差异布局"
    >
      <span className={pill.indicatorClassName} style={pill.indicatorStyle} aria-hidden="true" />
      {DIFF_LAYOUTS.map(([value, label]) => (
        <button
          key={value}
          type="button"
          aria-pressed={layout === value}
          data-shared-pill-active={layout === value ? "true" : undefined}
          onClick={() => onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export interface DiffSelectionBoxRect {
  left: number;
  width: number;
  top?: number;
  height?: number;
  active?: boolean;
}

const DEFAULT_EXPAND_STEP = 20;

export function UnifiedDiff({
  file,
  targetLine,
  targetEndLine = targetLine,
  layout = "unified",
  matches,
  activeMatch,
  selectionBoxesByCell,
  sourceLines,
  sourceTokens,
  onLoadSource,
  expandStep = DEFAULT_EXPAND_STEP
}: {
  file: StepFileEditDiff;
  targetLine?: number;
  targetEndLine?: number;
  layout?: DiffLayout;
  matches?: readonly FileFindMatch[];
  activeMatch?: FileFindMatch | null;
  selectionBoxesByCell?: ReadonlyMap<string, readonly DiffSelectionBoxRect[]>;
  sourceLines?: readonly string[] | null;
  sourceTokens?: readonly SyntaxToken[][] | null;
  onLoadSource?: () => Promise<readonly string[] | null>;
  expandStep?: number;
}) {
  const [loadedSourceLines, setLoadedSourceLines] = useState<readonly string[] | null>(null);
  const [loadingSource, setLoadingSource] = useState(false);
  const [sourceLoadFailed, setSourceLoadFailed] = useState(false);
  const [gapExpansions, setGapExpansions] = useState<Record<number, DiffGapExpansion>>({});

  useEffect(() => {
    setGapExpansions({});
    setLoadedSourceLines(null);
    setLoadingSource(false);
    setSourceLoadFailed(false);
  }, [file]);

  const effectiveSourceLines =
    sourceLines && sourceLines.length > 0 ? sourceLines : loadedSourceLines;
  const canLazyLoadSource =
    !effectiveSourceLines && Boolean(onLoadSource) && !sourceLoadFailed;

  const effectiveSourceTokens = useMemo(() => {
    if (sourceTokens && sourceLines && sourceTokens.length === sourceLines.length) {
      return sourceTokens;
    }
    if (!effectiveSourceLines || effectiveSourceLines.length === 0) return undefined;
    const hasAnyExpanded = Object.values(gapExpansions).some((g) => g.top > 0 || g.bottom > 0);
    if (!hasAnyExpanded) return undefined;
    return tokenizeDocumentCached(effectiveSourceLines.join("\n"), getDiffLanguage(file.filePath));
  }, [effectiveSourceLines, file.filePath, gapExpansions, sourceLines, sourceTokens]);

  const hunks = useMemo(() => prepareDiffHunks(file), [file]);
  const gaps = useMemo(
    () =>
      effectiveSourceLines
        ? computeDiffContextGaps(file, effectiveSourceLines)
        : canLazyLoadSource
          ? computeDiffContextGaps(file, null)
          : [],
    [canLazyLoadSource, effectiveSourceLines, file]
  );

  const hasAnyExpanded = useMemo(
    () => Object.values(gapExpansions).some((g) => g.top > 0 || g.bottom > 0),
    [gapExpansions]
  );

  const applyGapExpand = useCallback(
    async (gapIndex: number, direction: "up" | "down" | "all", totalLines: number) => {
      if (!effectiveSourceLines) {
        if (!onLoadSource || loadingSource) return;
        setLoadingSource(true);
        try {
          const lines = await onLoadSource();
          if (!lines || lines.length === 0) {
            setSourceLoadFailed(true);
            return;
          }
          setLoadedSourceLines(lines);
        } catch {
          setSourceLoadFailed(true);
          return;
        } finally {
          setLoadingSource(false);
        }
      }
      setGapExpansions((prev) => {
        const cur = prev[gapIndex] ?? { top: 0, bottom: 0 };
        if (direction === "all") {
          return { ...prev, [gapIndex]: { top: totalLines, bottom: 0 } };
        }
        const remaining = Math.max(0, totalLines - cur.top - cur.bottom);
        const delta = Math.min(expandStep, remaining);
        if (delta <= 0) return prev;
        return {
          ...prev,
          [gapIndex]:
            direction === "down"
              ? { top: cur.top + delta, bottom: cur.bottom }
              : { top: cur.top, bottom: cur.bottom + delta }
        };
      });
    },
    [effectiveSourceLines, expandStep, loadingSource, onLoadSource]
  );

  const collapseAllExpanded = useCallback(() => {
    setGapExpansions({});
  }, []);

  const matchesByLine = useMemo(() => {
    const byLine = new Map<number, DiffFindMatch[]>();
    for (const match of matches ?? []) {
      const marked = { ...match, active: match === activeMatch };
      const lineMatches = byLine.get(match.line);
      if (lineMatches) lineMatches.push(marked);
      else byLine.set(match.line, [marked]);
    }
    return byLine;
  }, [matches, activeMatch]);
  const isTarget = (line?: number) =>
    line !== undefined && targetLine !== undefined && targetEndLine !== undefined &&
    line >= targetLine && line <= targetEndLine;

  const renderLine = (entry: SplitDiffRow[number], side?: "old" | "new") => {
    if (!entry) {
      return (
        <span
          key={`${side ?? "pane"}-empty`}
          className="code-diff-pane is-empty"
          role="cell"
          aria-colspan={3}
        />
      );
    }
    const { id, line, oldTokens, newTokens, words, expanded } = entry;
    const tokens = side === "old" ? oldTokens : newTokens ?? oldTokens;
    const targeted =
      (side !== "new" && isTarget(line.oldLine)) || (side !== "old" && isTarget(line.newLine));
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    const primaryMatch = side !== "old" || line.kind === "del";
    const cellKey = `${id}:${side ?? "unified"}`;
    const selBoxes = selectionBoxesByCell?.get(cellKey);
    return (
      <div
        key={side ? `${side}-${id}` : `unified-${id}`}
        role={side ? "presentation" : "row"}
        className={`${side ? "code-diff-pane" : "code-diff-row"} is-${line.kind}${expanded ? " is-expanded-context" : ""}${targeted ? " is-diff-target" : ""}`}
        data-diff-line={id}
        data-diff-old-line={line.oldLine}
        data-diff-new-line={line.newLine}
        data-diff-sign={sign}
        data-diff-side={side}
      >
        {side !== "new" && <span className="code-diff-number" role="cell">{line.oldLine}</span>}
        {side !== "old" && <span className="code-diff-number" role="cell">{line.newLine}</span>}
        <span className="code-diff-sign" role="cell">{sign}</span>
        <code className="code-diff-text" role="cell">
          {overlayDiffTokens(tokens ?? [{ kind: "plain", text: line.text }], words, matchesByLine.get(id))
            .map(({ kind, text, changed, match }, index) => (
              <span
                key={index}
                className={[
                  `tok-${kind}`,
                  changed && `code-diff-word-${line.kind}`,
                  match && "code-diff-find-match",
                  match?.active && primaryMatch && "is-active"
                ].filter(Boolean).join(" ")}
              >
                {text}
              </span>
            ))}
        </code>
        {selBoxes?.map((box, boxIdx) => (
          <span
            key={`diff-sel-occ-${boxIdx}`}
            className={`code-sel-occ${box.active ? " is-active" : ""}`}
            aria-hidden="true"
            style={{
              left: box.left,
              width: box.width,
              ...(box.top !== undefined ? { top: box.top } : {}),
              ...(box.height !== undefined ? { height: box.height } : {})
            }}
          />
        ))}
      </div>
    );
  };

  if (!hunks.length) return <p className="code-diff-empty">没有可展示的代码行。</p>;

  const split = layout === "split";

  const renderContextRows = (contextLines: readonly DiffLine[], prefix: string) =>
    split
      ? contextLines.map((line) => (
          <div key={`${prefix}-split-${line.id}`} className="code-diff-row is-paired" role="row">
            {renderLine(line, "old")}
            {renderLine(line, "new")}
          </div>
        ))
      : contextLines.map((line) => renderLine(line));

  const renderGapBar = (
    gap: DiffContextGap | null | undefined,
    hunkMeta?: { oldStart: number; oldLines: number; newStart: number; newLines: number; header?: string }
  ) => {
    const exp = gap ? gapExpansions[gap.gapIndex] ?? { top: 0, bottom: 0 } : { top: 0, bottom: 0 };
    const remaining = gap ? Math.max(0, gap.totalLines - exp.top - exp.bottom) : 0;
    const canExpand = Boolean(gap && remaining > 0 && (effectiveSourceLines || canLazyLoadSource));

    // If a gap was fully expanded (remaining === 0) and it was expandable, omit the separator row
    // so the code reads as one continuous uninterrupted block!
    if (gap && remaining === 0 && (effectiveSourceLines || canLazyLoadSource)) {
      return null;
    }

    if (!canExpand && !hunkMeta) return null;

    const hunkLabel = hunkMeta
      ? `@@ 旧 ${hunkMeta.oldLines ? `L${hunkMeta.oldStart}` : "—"} → 新 ${hunkMeta.newLines ? `L${hunkMeta.newStart}` : "—"} @@${hunkMeta.header ? ` ${hunkMeta.header}` : ""}`
      : null;

    return (
      <div
        className={`code-diff-row is-hunk${canExpand ? " has-expand-controls" : ""}`}
        role="row"
      >
        <div className="code-diff-hunk-cell" role="cell" aria-colspan={split ? 6 : 4}>
          {canExpand && gap && (
            <div className="code-diff-expand-group" role="group" aria-label={`展开折叠的 ${remaining} 行上下文`}>
              {loadingSource ? (
                <span className="code-diff-expand-loading">
                  <LoaderCircle size={12} className="spin" aria-hidden="true" />
                  <span>正在读取上下文…</span>
                </span>
              ) : remaining <= expandStep ? (
                <button
                  type="button"
                  className="code-diff-expand-btn is-primary"
                  onClick={() => void applyGapExpand(gap.gapIndex, "all", gap.totalLines)}
                  title={`展开隐藏的 ${remaining} 行代码`}
                >
                  {gap.position === "leading" ? (
                    <ArrowUpToLine size={12} aria-hidden="true" />
                  ) : gap.position === "trailing" ? (
                    <ArrowDownToLine size={12} aria-hidden="true" />
                  ) : (
                    <ChevronsUpDown size={12} aria-hidden="true" />
                  )}
                  <span>
                    {gap.position === "leading"
                      ? `展开上方 ${remaining} 行`
                      : gap.position === "trailing"
                        ? `展开下方 ${remaining} 行`
                        : `展开隐藏的 ${remaining} 行`}
                  </span>
                </button>
              ) : (
                <>
                  {gap.position !== "leading" && (
                    <button
                      type="button"
                      className="code-diff-expand-btn"
                      onClick={() => void applyGapExpand(gap.gapIndex, "down", gap.totalLines)}
                      title={`向下展开 ${expandStep} 行`}
                    >
                      <ArrowDownToLine size={12} aria-hidden="true" />
                      <span>向下 {expandStep} 行</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="code-diff-expand-btn is-primary"
                    onClick={() => void applyGapExpand(gap.gapIndex, "all", gap.totalLines)}
                    title={`展开此处全部 ${remaining} 行未改动代码`}
                  >
                    <ChevronsUpDown size={12} aria-hidden="true" />
                    <span>展开全部 {remaining} 行</span>
                  </button>
                  {gap.position !== "trailing" && (
                    <button
                      type="button"
                      className="code-diff-expand-btn"
                      onClick={() => void applyGapExpand(gap.gapIndex, "up", gap.totalLines)}
                      title={`向上展开 ${expandStep} 行`}
                    >
                      <ArrowUpToLine size={12} aria-hidden="true" />
                      <span>向上 {expandStep} 行</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
          {hunkLabel ? (
            <span className="code-diff-hunk-label">{hunkLabel}</span>
          ) : (
            <span className="code-diff-hunk-label">文件末尾折叠了 {remaining} 行</span>
          )}
        </div>
      </div>
    );
  };

  const trailingGap = gaps[hunks.length];
  const trailingExp = trailingGap ? gapExpansions[trailingGap.gapIndex] ?? { top: 0, bottom: 0 } : { top: 0, bottom: 0 };
  const trailingExpandedLines =
    trailingGap && effectiveSourceLines && trailingExp.top > 0
      ? buildExpandedGapLines(trailingGap, 0, trailingExp.top, effectiveSourceLines, effectiveSourceTokens)
      : [];

  return (
    <div
      key={layout}
      className={`code-diff-grid${split ? " is-split" : ""}`}
      role="table"
      aria-label={`${file.filePath} 的代码改动`}
    >
      <div className="code-diff-row is-column-head" role="row">
        {split ? (
          <>
            <span key="head-old" role="columnheader" aria-colspan={3}>旧版代码</span>
            <span key="head-new" role="columnheader" aria-colspan={3} className="code-diff-head-with-action">
              <span>新版代码</span>
              {hasAnyExpanded && (
                <button
                  type="button"
                  className="code-diff-collapse-btn"
                  onClick={collapseAllExpanded}
                  title="收起所有已展开的折叠上下文"
                >
                  <FoldVertical size={12} aria-hidden="true" />
                  <span>收起展开</span>
                </button>
              )}
            </span>
          </>
        ) : (
          <>
            <span key="head-old-ln" role="columnheader" aria-label="旧行号">旧</span>
            <span key="head-new-ln" role="columnheader" aria-label="新行号">新</span>
            <span key="head-sign" role="columnheader" aria-label="变更标记" />
            <span key="head-code" role="columnheader" className="code-diff-head-with-action">
              <span>代码</span>
              {hasAnyExpanded && (
                <button
                  type="button"
                  className="code-diff-collapse-btn"
                  onClick={collapseAllExpanded}
                  title="收起所有已展开的折叠上下文"
                >
                  <FoldVertical size={12} aria-hidden="true" />
                  <span>收起展开</span>
                </button>
              )}
            </span>
          </>
        )}
      </div>
      {hunks.map(({ hunk, lines, pairs }, hunkIndex) => {
        const gap = gaps[hunkIndex];
        const exp = gap ? gapExpansions[gap.gapIndex] ?? { top: 0, bottom: 0 } : { top: 0, bottom: 0 };
        const topLines =
          gap && effectiveSourceLines && exp.top > 0
            ? buildExpandedGapLines(
                gap,
                0,
                Math.min(exp.top, gap.totalLines),
                effectiveSourceLines,
                effectiveSourceTokens
              )
            : [];
        const bottomStart = gap ? Math.max(exp.top, gap.totalLines - exp.bottom) : 0;
        const bottomLines =
          gap && effectiveSourceLines && exp.bottom > 0 && bottomStart < gap.totalLines
            ? buildExpandedGapLines(
                gap,
                bottomStart,
                gap.totalLines,
                effectiveSourceLines,
                effectiveSourceTokens
              )
            : [];

        return (
          <Fragment key={`hunk-${hunkIndex}`}>
            {topLines.length > 0 && renderContextRows(topLines, `gap-top-${hunkIndex}`)}
            {renderGapBar(gap, hunk)}
            {bottomLines.length > 0 && renderContextRows(bottomLines, `gap-bot-${hunkIndex}`)}
            {split
              ? pairs.map(([oldLine, newLine], pairIndex) => (
                  <div
                    key={`pair-${hunkIndex}-${pairIndex}-${oldLine?.id ?? "x"}-${newLine?.id ?? "x"}`}
                    className="code-diff-row is-paired"
                    role="row"
                  >
                    {renderLine(oldLine, "old")}
                    {renderLine(newLine, "new")}
                  </div>
                ))
              : lines.map((line) => renderLine(line))}
          </Fragment>
        );
      })}
      {trailingExpandedLines.length > 0 &&
        renderContextRows(trailingExpandedLines, "gap-trailing")}
      {renderGapBar(trailingGap)}
    </div>
  );
}
