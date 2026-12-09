import { Fragment, useMemo } from "react";
import {
  type FileChangeKind,
  type StepFileEditDiff
} from "@thought-tour/shared";
import {
  overlayDiffTokens,
  prepareDiffHunks,
  type DiffFindMatch,
  type DiffLayout,
  type SplitDiffRow
} from "../lib/diffPresentation.js";
import type { FileFindMatch } from "../lib/stepPresentation.js";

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
  return (
    <div className="code-diff-mode code-diff-layout" role="group" aria-label="差异布局">
      {DIFF_LAYOUTS.map(([value, label]) => (
        <button key={value} type="button" aria-pressed={layout === value} onClick={() => onChange(value)}>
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

export function UnifiedDiff({
  file,
  targetLine,
  targetEndLine = targetLine,
  layout = "unified",
  matches,
  activeMatch,
  selectionBoxesByCell
}: {
  file: StepFileEditDiff;
  targetLine?: number;
  targetEndLine?: number;
  layout?: DiffLayout;
  matches?: readonly FileFindMatch[];
  activeMatch?: FileFindMatch | null;
  selectionBoxesByCell?: ReadonlyMap<string, readonly DiffSelectionBoxRect[]>;
}) {
  const hunks = useMemo(() => prepareDiffHunks(file), [file]);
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
      return <span className="code-diff-pane is-empty" role="cell" aria-colspan={3} />;
    }
    const { id, line, oldTokens, newTokens, words } = entry;
    const tokens = side === "old" ? oldTokens : newTokens ?? oldTokens;
    const targeted =
      (side !== "new" && isTarget(line.oldLine)) || (side !== "old" && isTarget(line.newLine));
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    const primaryMatch = side !== "old" || line.kind === "del";
    const cellKey = `${id}:${side ?? "unified"}`;
    const selBoxes = selectionBoxesByCell?.get(cellKey);
    return (
      <div
        key={id}
        role={side ? "presentation" : "row"}
        className={`${side ? "code-diff-pane" : "code-diff-row"} is-${line.kind}${targeted ? " is-diff-target" : ""}`}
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

  return (
    <div className={`code-diff-grid${split ? " is-split" : ""}`} role="table" aria-label={`${file.filePath} 的代码改动`}>
      <div className="code-diff-row is-column-head" role="row">
        {split ? (
          <>
            <span role="columnheader" aria-colspan={3}>旧版代码</span>
            <span role="columnheader" aria-colspan={3}>新版代码</span>
          </>
        ) : (
          <>
            <span role="columnheader" aria-label="旧行号">旧</span>
            <span role="columnheader" aria-label="新行号">新</span>
            <span role="columnheader" aria-label="变更标记" />
            <span role="columnheader">代码</span>
          </>
        )}
      </div>
      {hunks.map(({ hunk, lines, pairs }, hunkIndex) => (
        <Fragment key={hunkIndex}>
          <div className="code-diff-row is-hunk" role="row">
            <span role="cell" aria-colspan={split ? 6 : 4}>
              @@ 旧 {hunk.oldLines ? `L${hunk.oldStart}` : "—"} → 新 {hunk.newLines ? `L${hunk.newStart}` : "—"} @@{hunk.header ? ` ${hunk.header}` : ""}
            </span>
          </div>
          {split
            ? pairs.map(([oldLine, newLine]) => (
                <div key={oldLine?.id ?? newLine?.id} className="code-diff-row is-paired" role="row">
                  {renderLine(oldLine, "old")}
                  {renderLine(newLine, "new")}
                </div>
              ))
            : lines.map((line) => renderLine(line))}
        </Fragment>
      ))}
    </div>
  );
}
