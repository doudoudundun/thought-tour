import { memo, useMemo, useState } from "react";
import { ArrowDownRight, ArrowUpLeft, ChevronDown, ChevronRight, GitBranch, X } from "lucide-react";
import {
  computeCallHierarchy,
  type CodeGraph,
  type SymbolCallNode
} from "@thought-tour/shared";

interface CallHierarchyPanelProps {
  graph: CodeGraph | null;
  target: { file: string; symbol: string };
  onSelectLocation: (file: string, line?: number) => void;
  onFocusSymbol?: (file: string, symbol: string) => void;
  onClose: () => void;
}

function compactPath(file: string): string {
  const parts = file.split("/");
  return parts.length <= 2 ? file : `…/${parts.slice(-2).join("/")}`;
}

const EDGE_KIND_LABELS: Record<NonNullable<SymbolCallNode["edgeKind"]>, string> = {
  call: "调用",
  type: "类型",
  reference: "引用"
};

function CallTreeList({
  nodes,
  depth = 0,
  onSelectLocation,
  onFocusSymbol
}: {
  nodes: readonly SymbolCallNode[];
  depth?: number;
  onSelectLocation: (file: string, line?: number) => void;
  onFocusSymbol?: (file: string, symbol: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  return (
    <ul className={`call-hierarchy-list is-depth-${Math.min(depth, 3)}`}>
      {nodes.map((node, idx) => {
        const key = `${depth}:${node.file}:${node.symbol}:${node.line}:${idx}`;
        const hasChildren = Boolean(node.children?.length);
        const isClosed = collapsed[key] ?? depth >= 2;
        return (
          <li key={key} className="call-hierarchy-item">
            <div className="call-hierarchy-row">
              {hasChildren ? (
                <button
                  type="button"
                  className="call-hierarchy-toggle"
                  onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !isClosed }))}
                  aria-label={isClosed ? "展开下一层调用" : "折叠下一层调用"}
                >
                  {isClosed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                </button>
              ) : (
                <span className="call-hierarchy-spacer" aria-hidden="true" />
              )}
              <button
                type="button"
                className="call-hierarchy-jump"
                onClick={() => onSelectLocation(node.file, node.line)}
                title={`${node.file}:${node.line}${node.signature ? ` · ${node.signature}` : ""}`}
              >
                <span className="call-hierarchy-sym">{node.symbol}</span>
                {node.edgeKind && (
                  <span className={`call-hierarchy-kind is-${node.edgeKind}`}>
                    {EDGE_KIND_LABELS[node.edgeKind]}
                  </span>
                )}
                <span className="call-hierarchy-loc">
                  {compactPath(node.file)}:L{node.line}
                </span>
              </button>
              {onFocusSymbol && node.symbol !== "(top-level)" && (
                <button
                  type="button"
                  className="call-hierarchy-pivot"
                  title={`以 ${node.symbol} 为中心继续追踪调用链`}
                  onClick={() => onFocusSymbol(node.file, node.symbol)}
                >
                  追踪
                </button>
              )}
            </div>
            {hasChildren && !isClosed && node.children && (
              <CallTreeList
                nodes={node.children}
                depth={depth + 1}
                onSelectLocation={onSelectLocation}
                onFocusSymbol={onFocusSymbol}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export const CallHierarchyPanel = memo(function CallHierarchyPanel({
  graph,
  target,
  onSelectLocation,
  onFocusSymbol,
  onClose
}: CallHierarchyPanelProps) {
  const hierarchy = useMemo(
    () => computeCallHierarchy(graph, target.file, target.symbol, { maxDepth: 3 }),
    [graph, target.file, target.symbol]
  );

  const [tab, setTab] = useState<"incoming" | "outgoing">(() =>
    hierarchy.incoming.length > 0 || hierarchy.outgoing.length === 0 ? "incoming" : "outgoing"
  );

  const activeList = tab === "incoming" ? hierarchy.incoming : hierarchy.outgoing;

  return (
    <section className="call-hierarchy-panel" aria-label="函数调用链">
      <header className="call-hierarchy-head">
        <div className="call-hierarchy-title">
          <GitBranch size={13} />
          <strong>{hierarchy.target.symbol}</strong>
          <button
            type="button"
            className="call-hierarchy-target-loc"
            onClick={() => onSelectLocation(hierarchy.target.file, hierarchy.target.startLine)}
            title={`跳转到定义 ${hierarchy.target.file}${hierarchy.target.startLine ? `:${hierarchy.target.startLine}` : ""}`}
          >
            {compactPath(hierarchy.target.file)}
            {hierarchy.target.startLine ? `:L${hierarchy.target.startLine}` : ""}
          </button>
        </div>
        <div className="call-hierarchy-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "incoming"}
            className={`call-hierarchy-tab ${tab === "incoming" ? "is-active" : ""}`}
            onClick={() => setTab("incoming")}
          >
            <ArrowUpLeft size={12} />
            <span>被调用 ({hierarchy.totalIncoming})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "outgoing"}
            className={`call-hierarchy-tab ${tab === "outgoing" ? "is-active" : ""}`}
            onClick={() => setTab("outgoing")}
          >
            <ArrowDownRight size={12} />
            <span>向外调用 ({hierarchy.totalOutgoing})</span>
          </button>
          <button
            type="button"
            className="call-hierarchy-close"
            onClick={onClose}
            aria-label="关闭调用链面板"
          >
            <X size={13} />
          </button>
        </div>
      </header>
      <div className="call-hierarchy-body">
        {activeList.length > 0 ? (
          <CallTreeList
            nodes={activeList}
            onSelectLocation={onSelectLocation}
            onFocusSymbol={onFocusSymbol}
          />
        ) : (
          <div className="call-hierarchy-empty">
            {tab === "incoming"
              ? "静态跨文件图谱中暂未发现直接调用方（可能是入口函数、同文件私有调用或动态反射）。"
              : "静态跨文件图谱中暂未发现向外引用的跨文件符号。"}
          </div>
        )}
      </div>
    </section>
  );
});
