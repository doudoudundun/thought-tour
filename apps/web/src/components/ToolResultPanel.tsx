import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Brain,
  ChevronDown,
  ChevronRight,
  Compass,
  Columns2,
  Eye,
  FileCode2,
  FolderTree,
  GitBranch,
  Maximize2,
  PencilLine,
  Search,
  Sparkles,
  Terminal,
  X
} from "lucide-react";
import { extractStepEditDiff, type CodeGraph, type StepActionKind, type TourSession, type TourStep } from "@thought-tour/shared";
import {
  computeImportantFileMap,
  formatStepAction,
  getHighlightedStepFiles,
  getNextStepDirection,
  highlightQuerySegments,
  parseDependencyResult,
  parseGlobFileGroups,
  parseSearchResultGroups,
  type FileImportanceTier,
  type GlobFileGroup,
  type NextStepDirection,
  type ToolPaneLayout
} from "../lib/stepPresentation.js";
import { VerificationBadge, VerificationLocations } from "./CommandVerification.js";
import { ChangeKindTag, DiffCounts, UnifiedDiff } from "./UnifiedDiff.js";

const INITIAL_HITS_PER_FILE = 8;

function ToolIcon({ kind }: { kind: StepActionKind }) {
  switch (kind) {
    case "glob":
      return <FolderTree size={14} />;
    case "grep":
      return <Search size={14} />;
    case "deps":
      return <GitBranch size={14} />;
    case "read":
      return <Eye size={14} />;
    case "edit":
    case "write":
      return <PencilLine size={14} />;
    case "bash":
      return <Terminal size={14} />;
    case "summary":
      return <FileCode2 size={14} />;
    default:
      return <Brain size={14} />;
  }
}

function fileBasename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export interface NextStepDirectionBarProps {
  session: TourSession | null;
  activeStep: TourStep;
  nextDirection: NextStepDirection | null;
  usedSymbols?: string[];
  isStreaming?: boolean;
  onSelectStep: (stepIndex: number) => void;
}

/** Compact bottom bar bridging the current tool's output to the next exploration step. */
export function NextStepDirectionBar({
  activeStep,
  nextDirection,
  usedSymbols,
  isStreaming,
  onSelectStep
}: NextStepDirectionBarProps) {
  if (!nextDirection) {
    if (isStreaming) {
      return (
        <div className="tool-next-bar is-waiting" aria-live="polite">
          <span className="live-dot" aria-hidden="true" />
          <span className="tool-next-hint">模型正在基于以上工具结果规划下一步…</span>
        </div>
      );
    }
    if (activeStep.narrator.focusHint) {
      return (
        <div className="tool-next-bar is-terminal">
          <span className="tool-next-badge">
            <Compass size={11} />
            <span>建议方向</span>
          </span>
          <span className="tool-next-hint" title={activeStep.narrator.focusHint}>
            {activeStep.narrator.focusHint}
          </span>
        </div>
      );
    }
    return (
      <div className="tool-next-bar is-terminal">
        <span className="tool-next-badge">
          <Compass size={11} />
          <span>探索收尾</span>
        </span>
        <span className="tool-next-hint">当前步骤已是最后一步</span>
      </div>
    );
  }

  return (
    <div className="tool-next-bar" aria-label="下一步探索方向">
      <span className="tool-next-badge">
        <Compass size={11} />
        <span>下一步</span>
      </span>

      <div className="tool-next-summary">
        <span className="tool-next-target" title={nextDirection.reason}>
          <strong>#{nextDirection.stepIndex + 1}</strong>
          <code className="tool-next-fn">{nextDirection.toolLabel}</code>
          {nextDirection.targetLabel && (
            <span className="tool-next-path" title={nextDirection.targetLabel}>
              {nextDirection.targetLabel}
            </span>
          )}
          {nextDirection.rangeLabel && (
            <span className="tool-next-range">{nextDirection.rangeLabel}</span>
          )}
          {usedSymbols?.slice(0, 2).map((sym) => (
            <span key={sym} className="tool-next-symbol-pill" title={`下一步实际用到契约 ${sym}`}>
              用到 {sym}
            </span>
          ))}
        </span>
      </div>

      <button
        type="button"
        className="btn btn-sm btn-primary tool-next-cta"
        onClick={() => onSelectStep(nextDirection.stepIndex)}
        title={`跳转到第 #${nextDirection.stepIndex + 1} 步：${nextDirection.title}`}
      >
        <span>前往 #{nextDirection.stepIndex + 1}</span>
        <ArrowRight size={12} />
      </button>
    </div>
  );
}

function fileFolderHint(path: string): string | undefined {
  const idx = path.lastIndexOf("/");
  if (idx <= 0) return undefined;
  const dir = path.slice(0, idx);
  const parts = dir.split("/");
  return parts.length <= 2 ? dir : parts.slice(-2).join("/");
}

function tierClassFor(tier?: FileImportanceTier): string {
  return tier ? ` is-tier-${tier}` : "";
}

interface ToolResultPanelProps {
  graph: CodeGraph | null;
  session: TourSession | null;
  activeStep: TourStep;
  displayedFile: string | null;
  inspectedLine: number | null;
  layout: Exclude<ToolPaneLayout, "collapsed">;
  compact?: boolean;
  hideNextBar?: boolean;
  isStreaming?: boolean;
  onInspectFile: (relPath: string, line?: number) => void;
  onSelectStep: (stepIndex: number) => void;
  onChangeLayout: (next: ToolPaneLayout) => void;
}

export function ToolResultPanel({
  graph,
  session,
  activeStep,
  displayedFile,
  inspectedLine,
  layout,
  compact = false,
  hideNextBar = false,
  isStreaming = false,
  onInspectFile,
  onSelectStep,
  onChangeLayout
}: ToolResultPanelProps) {
  const [filter, setFilter] = useState("");
  const [focusImportantOnly, setFocusImportantOnly] = useState(false);
  const [expandedHitFiles, setExpandedHitFiles] = useState<Set<string>>(() => new Set());
  const [toggledGlobGroups, setToggledGlobGroups] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setFilter("");
    setFocusImportantOnly(false);
    setExpandedHitFiles(new Set());
    setToggledGlobGroups(new Set());
  }, [activeStep.id]);

  const activeIndex = session?.activeStepIndex ?? activeStep.index;
  const action = useMemo(() => formatStepAction(activeStep), [activeStep]);
  const nextDirection = useMemo(
    () => getNextStepDirection(session, activeIndex),
    [session, activeIndex]
  );

  const globGroups = useMemo(
    () => (activeStep.actionKind === "glob" ? parseGlobFileGroups(activeStep, graph) : []),
    [activeStep, graph]
  );
  const searchResult = useMemo(
    () => (activeStep.actionKind === "grep" ? parseSearchResultGroups(activeStep) : null),
    [activeStep]
  );
  const depResult = useMemo(
    () => (activeStep.actionKind === "deps" ? parseDependencyResult(activeStep) : null),
    [activeStep]
  );
  const stepEditDiff = useMemo(() => extractStepEditDiff(activeStep), [activeStep]);
  const commandVerification = action.verification;

  const candidateFiles = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (path?: string) => {
      if (!path || seen.has(path)) return;
      seen.add(path);
      out.push(path);
    };
    for (const g of globGroups) {
      for (const f of g.files) add(f.path);
    }
    for (const g of searchResult?.groups ?? []) add(g.file);
    if (depResult) {
      for (const f of depResult.upstream) add(f);
      for (const f of depResult.directImporters) add(f);
      for (const f of depResult.affectedImporters) add(f);
    }
    for (const file of stepEditDiff?.files ?? []) add(file.filePath);
    add(activeStep.primaryFile);
    for (const f of activeStep.targetFiles) add(f);
    for (const sig of activeStep.discoveredFiles ?? []) add(sig.file);
    for (const node of graph?.nodes ?? []) add(node.id);
    return out;
  }, [
    activeStep.discoveredFiles,
    activeStep.primaryFile,
    activeStep.targetFiles,
    depResult,
    globGroups,
    graph?.nodes,
    searchResult,
    stepEditDiff
  ]);

  const importantMap = useMemo(
    () => computeImportantFileMap(session, activeStep, graph, candidateFiles),
    [activeStep, candidateFiles, graph, session]
  );

  const highlightFiles = useMemo(
    () => getHighlightedStepFiles(session, activeStep, graph, candidateFiles, 8),
    [activeStep, candidateFiles, graph, session]
  );

  const needle = filter.trim().toLowerCase();
  const totalGlobFiles = useMemo(
    () => globGroups.reduce((acc, g) => acc + g.files.length, 0),
    [globGroups]
  );
  const globImportantFilesCount = useMemo(
    () =>
      globGroups.reduce(
        (acc, g) => acc + g.files.filter((f) => importantMap.has(f.path)).length,
        0
      ),
    [globGroups, importantMap]
  );

  const filteredGlobGroups = useMemo(() => {
    const groupPriority = (group: GlobFileGroup): number => {
      let best = 0;
      for (const f of group.files) {
        const tier = importantMap.get(f.path)?.tier;
        if (tier === "next") return 3;
        if (tier === "key") best = Math.max(best, 2);
        else if (tier === "upcoming") best = Math.max(best, 1);
      }
      return best;
    };

    const mapped = globGroups
      .map((group) => {
        const files = group.files
          .filter((item) => {
            if (focusImportantOnly && !needle && !importantMap.has(item.path)) {
              return false;
            }
            if (!needle) return true;
            return (
              item.path.toLowerCase().includes(needle) ||
              group.group.toLowerCase().includes(needle)
            );
          })
          .sort((a, b) => {
            const scoreDiff =
              (importantMap.get(b.path)?.score ?? 0) -
              (importantMap.get(a.path)?.score ?? 0);
            if (scoreDiff !== 0) return scoreDiff;
            return Number(b.isEntry) - Number(a.isEntry) || a.path.localeCompare(b.path);
          });
        return { group: group.group, files };
      })
      .filter((group) => group.files.length > 0);

    return mapped.sort(
      (a, b) =>
        groupPriority(b) - groupPriority(a) ||
        b.files.length - a.files.length ||
        a.group.localeCompare(b.group)
    );
  }, [focusImportantOnly, globGroups, importantMap, needle]);

  const filteredSearchGroups = useMemo(() => {
    if (!searchResult) return [];
    const base = !needle
      ? searchResult.groups
      : searchResult.groups
          .map((group) => {
            const fileMatch = group.file.toLowerCase().includes(needle);
            const hits = fileMatch
              ? group.hits
              : group.hits.filter((hit) => hit.preview.toLowerCase().includes(needle));
            return { file: group.file, hits };
          })
          .filter((group) => group.hits.length > 0);

    return [...base].sort((a, b) => {
      const scoreDiff =
        (importantMap.get(b.file)?.score ?? 0) - (importantMap.get(a.file)?.score ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      return b.hits.length - a.hits.length;
    });
  }, [importantMap, needle, searchResult]);

  const showFilterInput =
    (activeStep.actionKind === "glob" && totalGlobFiles > 6) ||
    (activeStep.actionKind === "grep" && (searchResult?.totalHits ?? 0) > 4);

  const renderTierBadge = (file: string, suppressEntry = false) => {
    const imp = importantMap.get(file);
    if (!imp) return null;
    if (suppressEntry && imp.tier === "entry") return null;
    if (imp.stepIndex !== undefined) {
      return (
        <button
          type="button"
          className={`tool-upcoming-badge${tierClassFor(imp.tier)}`}
          onClick={(e) => {
            e.stopPropagation();
            onSelectStep(imp.stepIndex!);
          }}
          title={`模型将在第 #${imp.stepIndex + 1} 步查看该文件（点击跳转）`}
        >
          {imp.badge}
        </button>
      );
    }
    return (
      <span
        className={`tool-upcoming-badge${tierClassFor(imp.tier)} is-static`}
        title={imp.tier === "key" ? "当前步骤重点识别文件" : "仓库入口文件"}
      >
        {imp.badge}
      </span>
    );
  };

  const renderDepSection = (
    title: string,
    files: string[],
    emptyLabel: string,
    toneClass: string
  ) => (
    <div className="tool-deps-section">
      <div className="tool-deps-section-head">
        <span>{title}</span>
        <span className="tool-count-pill">{files.length}</span>
      </div>
      {files.length === 0 ? (
        <div className="tool-deps-empty">{emptyLabel}</div>
      ) : (
        <div className="tool-deps-list">
          {files.map((file) => {
            const imp = importantMap.get(file);
            return (
              <div
                key={file}
                className={`tool-deps-row${displayedFile === file ? " is-active" : ""}${
                  imp && imp.tier !== "entry" ? tierClassFor(imp.tier) : ""
                }`}
              >
                <button
                  type="button"
                  className={`tool-deps-file ${toneClass}`}
                  onClick={() => onInspectFile(file)}
                  title={`在代码窗口查看 ${file}`}
                >
                  <span>{file}</span>
                </button>
                {renderTierBadge(file, true)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <section
      className={`tool-result-panel${compact ? " is-compact" : ""}`}
      aria-label="工具执行结果区"
    >
      <header className="pane-header tool-panel-header">
        <div className="tool-panel-title-wrap">
          <span className="tool-panel-badge">
            <ToolIcon kind={activeStep.actionKind} />
            <span>工具结果</span>
          </span>
          <code className="tool-panel-fn">{action.toolLabel}</code>
          {action.targetLabel && (
            <span className="tool-panel-target" title={action.targetLabel}>
              {action.targetLabel}
            </span>
          )}
          {(action.scopeMetric ?? action.statLabel) && (
            <span className="tool-count-pill">{action.scopeMetric ?? action.statLabel}</span>
          )}
        </div>

        <div className="tool-panel-actions">
          {showFilterInput && (
            <input
              type="search"
              className="input input-mono tool-panel-filter"
              placeholder="筛选文件或命中…"
              aria-label="筛选工具结果"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) {
                  e.stopPropagation();
                  setFilter("");
                }
              }}
            />
          )}

          {!compact &&
            (layout === "expanded" ? (
              <button
                type="button"
                className="code-tool-toggle"
                onClick={() => onChangeLayout("split")}
                title="恢复上方源码 + 下方工具结果分屏"
              >
                <Columns2 size={12} />
                <span>分屏源码</span>
              </button>
            ) : (
              <button
                type="button"
                className="code-tool-toggle"
                onClick={() => onChangeLayout("expanded")}
                title="最大化展开工具结果区"
              >
                <Maximize2 size={12} />
                <span>展开全屏</span>
              </button>
            ))}

          <button
            type="button"
            className="btn-icon"
            onClick={() => onChangeLayout("collapsed")}
            title="收起工具结果区域"
            aria-label="收起工具结果区域"
          >
            <X size={13} />
          </button>
        </div>
      </header>

      <div className="tool-panel-body">
        {commandVerification && (
          <div className={`tool-verification is-${commandVerification.status}`}>
            <div className="tool-verification-meta">
              <VerificationBadge verification={commandVerification} />
              {commandVerification.passedCount !== undefined && <span>{commandVerification.passedCount} 项通过</span>}
              {commandVerification.failedCount !== undefined && <span>{commandVerification.failedCount} 项失败</span>}
              {commandVerification.exitCode !== undefined && <span>退出码 {commandVerification.exitCode}</span>}
            </div>
            <VerificationLocations verification={commandVerification} onInspectFile={onInspectFile} />
          </div>
        )}
        {activeStep.actionKind === "glob" && (
          <div className="tool-glob-view">
            {highlightFiles.length > 0 && totalGlobFiles > 6 && !needle && (
              <div className="tool-spotlight" aria-label="重点高亮文件">
                <div className="tool-spotlight-head">
                  <span className="tool-spotlight-title">
                    <Sparkles size={13} />
                    <span>重点文件 ({highlightFiles.length})</span>
                  </span>
                  {globImportantFilesCount > 0 && (
                    <div className="tool-spotlight-switch" role="group" aria-label="目录筛选模式">
                      <button
                        type="button"
                        aria-pressed={!focusImportantOnly}
                        onClick={() => setFocusImportantOnly(false)}
                      >
                        全部模块 ({totalGlobFiles})
                      </button>
                      <button
                        type="button"
                        aria-pressed={focusImportantOnly}
                        onClick={() => setFocusImportantOnly(true)}
                      >
                        仅看重点 ({globImportantFilesCount})
                      </button>
                    </div>
                  )}
                </div>

                <div className="tool-spotlight-list">
                  {highlightFiles.map((item) => {
                    const folder = fileFolderHint(item.file);
                    const isOpen = displayedFile === item.file;
                    return (
                      <div
                        key={item.file}
                        className={`tool-spotlight-item${tierClassFor(item.tier)}${
                          isOpen ? " is-active" : ""
                        }`}
                      >
                        <button
                          type="button"
                          className="tool-spotlight-file"
                          onClick={() => onInspectFile(item.file)}
                          title={`在上方源码区打开 ${item.file}`}
                        >
                          <FileCode2 size={13} />
                          <span className="tool-spotlight-name">{fileBasename(item.file)}</span>
                          {folder && <span className="tool-spotlight-dir">{folder}</span>}
                        </button>
                        {item.stepIndex !== undefined ? (
                          <button
                            type="button"
                            className={`tool-upcoming-badge${tierClassFor(item.tier)}`}
                            onClick={() => onSelectStep(item.stepIndex!)}
                            title={`点击跳转到第 #${item.stepIndex + 1} 步`}
                          >
                            {item.badge}
                          </button>
                        ) : (
                          <span className={`tool-upcoming-badge${tierClassFor(item.tier)} is-static`}>
                            {item.badge}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {filteredGlobGroups.length === 0 ? (
              <div className="tool-empty-state">
                {needle ? "没有匹配筛选条件的文件。" : "本次目录扫描未返回文件列表。"}
              </div>
            ) : (
              filteredGlobGroups.map((group) => {
                const hasImportant = group.files.some((f) => importantMap.has(f.path));
                const defaultCollapsed =
                  totalGlobFiles > 20 && importantMap.size > 0 && !hasImportant;
                const isCollapsed =
                  needle || focusImportantOnly
                    ? false
                    : toggledGlobGroups.has(group.group)
                      ? !defaultCollapsed
                      : defaultCollapsed;
                const immediateNextFile = group.files.find(
                  (f) => importantMap.get(f.path)?.tier === "next"
                );
                const immediateImp = immediateNextFile
                  ? importantMap.get(immediateNextFile.path)
                  : undefined;

                return (
                  <div key={group.group} className="tool-glob-group">
                    <button
                      type="button"
                      className="tool-glob-group-head"
                      aria-expanded={!isCollapsed}
                      onClick={() => {
                        setToggledGlobGroups((prev) => {
                          const next = new Set(prev);
                          if (next.has(group.group)) next.delete(group.group);
                          else next.add(group.group);
                          return next;
                        });
                      }}
                    >
                      <span className="tool-glob-group-left">
                        {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        <span className="tool-glob-group-name">{group.group}</span>
                        <span className="tool-count-pill">{group.files.length}</span>
                      </span>
                      {immediateImp && (
                        <span className="tool-upcoming-badge is-tier-next">
                          含{immediateImp.badge}
                        </span>
                      )}
                    </button>

                    {!isCollapsed && (
                      <div className="tool-glob-files">
                        {group.files.map((file) => {
                          const imp = importantMap.get(file.path);
                          const isOpen = displayedFile === file.path;
                          return (
                            <div
                              key={file.path}
                              className={`tool-glob-file-row${tierClassFor(imp?.tier)}${
                                isOpen ? " is-active" : ""
                              }`}
                            >
                              <button
                                type="button"
                                className="tool-glob-file"
                                onClick={() => onInspectFile(file.path)}
                                title={`点击查看 ${file.path}${
                                  file.lineCount ? ` (${file.lineCount} 行)` : ""
                                }`}
                              >
                                <FileCode2 size={13} />
                                <span className="tool-glob-filename">{file.name}</span>
                                {file.isEntry && imp?.tier !== "entry" && (
                                  <span className="tool-entry-tag">入口</span>
                                )}
                                {file.lineCount !== undefined && (
                                  <span className="tool-line-meta">{file.lineCount}L</span>
                                )}
                              </button>
                              {renderTierBadge(file.path)}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {activeStep.actionKind === "grep" && (
          <div className="tool-grep-view">
            {filteredSearchGroups.length === 0 ? (
              <div className="tool-empty-state">
                {needle
                  ? "没有匹配当前筛选条件的检索结果。"
                  : activeStep.toolOutputPreview?.trim() || "本次检索未命中任何代码片段。"}
              </div>
            ) : (
              filteredSearchGroups.map((group) => {
                const imp = importantMap.get(group.file);
                const isExpanded = expandedHitFiles.has(group.file) || Boolean(needle);
                const visibleHits = isExpanded
                  ? group.hits
                  : group.hits.slice(0, INITIAL_HITS_PER_FILE);
                const hiddenCount = group.hits.length - visibleHits.length;
                const highlightTerm = searchResult?.query || filter.trim() || undefined;
                const allowPatternTokens =
                  Boolean(searchResult?.query) &&
                  !activeStep.toolArgs?.query &&
                  !activeStep.toolArgs?.name &&
                  Boolean(activeStep.toolArgs?.pattern);
                const activeHighlightLine =
                  inspectedLine ??
                  (displayedFile === activeStep.primaryFile
                    ? activeStep.focusRange?.startLine
                    : undefined);

                return (
                  <div
                    key={group.file}
                    className={`tool-search-group${
                      imp && imp.tier !== "entry" ? tierClassFor(imp.tier) : ""
                    }`}
                  >
                    <div className="tool-search-group-head">
                      <button
                        type="button"
                        className={`tool-search-file${
                          displayedFile === group.file ? " is-active" : ""
                        }`}
                        onClick={() => onInspectFile(group.file, group.hits[0]?.line)}
                        title={`打开 ${group.file}`}
                      >
                        <FileCode2 size={13} />
                        <span>{group.file}</span>
                      </button>
                      <div className="tool-search-group-meta">
                        <span className="tool-count-pill">{group.hits.length} 处</span>
                        {renderTierBadge(group.file, true)}
                      </div>
                    </div>

                    <div className="tool-search-hits">
                      {visibleHits.map((hit, idx) => {
                        const isActiveHit =
                          group.file === displayedFile &&
                          hit.line !== undefined &&
                          hit.line === activeHighlightLine;
                        const segments = highlightQuerySegments(
                          hit.preview,
                          highlightTerm,
                          allowPatternTokens
                        );

                        return (
                          <button
                            key={`${group.file}:${hit.line ?? idx}:${idx}`}
                            type="button"
                            className={`tool-search-hit${isActiveHit ? " is-active" : ""}`}
                            onClick={() => onInspectFile(group.file, hit.line)}
                            title={`跳转到 ${group.file}${hit.line ? `:${hit.line}` : ""}`}
                          >
                            <span className="tool-hit-ln">
                              {hit.line !== undefined ? `L${hit.line}` : "·"}
                            </span>
                            <code className="tool-hit-code">
                              {segments.map((seg, segIdx) =>
                                seg.match ? (
                                  <mark key={segIdx} className="tool-match-mark">
                                    {seg.text}
                                  </mark>
                                ) : (
                                  <span key={segIdx}>{seg.text}</span>
                                )
                              )}
                            </code>
                          </button>
                        );
                      })}
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          className="tool-expand-hits-btn"
                          onClick={() => {
                            setExpandedHitFiles((prev) => {
                              const next = new Set(prev);
                              next.add(group.file);
                              return next;
                            });
                          }}
                        >
                          展开剩余 {hiddenCount} 条命中…
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {activeStep.actionKind === "deps" && depResult && (
          <div className="tool-deps-view">
            {activeStep.primaryFile && (
              <div className="tool-deps-subject">
                <span>分析目标：</span>
                <button
                  type="button"
                  className="guide-action-target is-link"
                  onClick={() => onInspectFile(activeStep.primaryFile!)}
                >
                  {activeStep.primaryFile}
                </button>
              </div>
            )}
            <div className="tool-deps-grid">
              {renderDepSection("上游依赖 · Imports", depResult.upstream, "无内部上游依赖", "is-upstream")}
              {renderDepSection("直接调用方 · Importers", depResult.directImporters, "无直接调用方", "is-direct")}
              {renderDepSection("下游波及 · Blast Radius", depResult.affectedImporters, "无下游波及文件", "is-blast")}
            </div>
          </div>
        )}

        {stepEditDiff && (
          <div className="tool-diff-files">
            {stepEditDiff.files.map((file) => (
              <section key={file.filePath} className="tool-diff-view">
                <div className="tool-diff-file-header">
                  <button
                    type="button"
                    className="tool-diff-file-link"
                    onClick={() => onInspectFile(file.filePath)}
                    title={file.filePath}
                  >
                    <FileCode2 size={13} />
                    <span>{file.filePath}</span>
                  </button>
                  <ChangeKindTag kind={file.changeKind} />
                  <DiffCounts additions={file.additions} deletions={file.deletions} />
                </div>
                <div className="tool-diff-scroll" tabIndex={0} aria-label={`${file.filePath} 的差异内容`}>
                  <UnifiedDiff file={file} />
                </div>
                {file.truncated && <p className="code-diff-empty">仅展示部分改动</p>}
              </section>
            ))}
          </div>
        )}

        {activeStep.actionKind !== "glob" &&
          activeStep.actionKind !== "grep" &&
          activeStep.actionKind !== "deps" &&
          !stepEditDiff && (
            <div className="tool-generic-view">
              {(activeStep.narrator.whatFound || activeStep.assistantText) && (
                <div className="tool-generic-summary">
                  {activeStep.narrator.whatFound || activeStep.assistantText}
                </div>
              )}
              {activeStep.targetFiles.length > 0 && (
                <div className="tool-generic-files">
                  {activeStep.targetFiles.map((file) => (
                    <div key={file} className="tool-generic-file-item">
                      <button
                        type="button"
                        className={`file-chip${displayedFile === file ? " file-chip-teal" : ""}`}
                        onClick={() => onInspectFile(file)}
                      >
                        {fileBasename(file)} · {file}
                      </button>
                      {renderTierBadge(file, true)}
                    </div>
                  ))}
                </div>
              )}
              {activeStep.toolOutputPreview?.trim() && (
                <pre className="tool-raw-output">{activeStep.toolOutputPreview.trim()}</pre>
              )}
            </div>
          )}
      </div>

      {!hideNextBar && (
        <NextStepDirectionBar
          session={session}
          activeStep={activeStep}
          nextDirection={nextDirection}
          isStreaming={isStreaming}
          onSelectStep={onSelectStep}
        />
      )}
    </section>
  );
}
