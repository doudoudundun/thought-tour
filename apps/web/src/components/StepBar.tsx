import { useEffect, useRef } from "react";
import {
  Brain,
  ChevronLeft,
  ChevronRight,
  Eye,
  FileCode2,
  PencilLine,
  Radio,
  Search,
  Terminal
} from "lucide-react";
import type { StepActionKind, TourSession } from "@thought-tour/shared";

interface StepBarProps {
  session: TourSession | null;
  onPrev: () => void;
  onNext: () => void;
  onSelect: (index: number) => void;
  onToggleLiveFollow: (liveFollow: boolean) => void;
}

function ActionIcon({ kind }: { kind: StepActionKind }) {
  switch (kind) {
    case "grep":
    case "glob":
      return <Search size={12} />;
    case "read":
    case "deps":
      return <Eye size={12} />;
    case "edit":
    case "write":
      return <PencilLine size={12} />;
    case "bash":
      return <Terminal size={12} />;
    case "summary":
      return <FileCode2 size={12} />;
    default:
      return <Brain size={12} />;
  }
}

export function StepBar({
  session,
  onPrev,
  onNext,
  onSelect,
  onToggleLiveFollow
}: StepBarProps) {
  const activePillRef = useRef<HTMLButtonElement | null>(null);
  const steps = session?.steps ?? [];
  const activeIndex = session?.activeStepIndex ?? 0;

  useEffect(() => {
    activePillRef.current?.scrollIntoView({
      behavior: "smooth",
      inline: "center",
      block: "nearest"
    });
  }, [activeIndex, steps.length]);

  const hasSteps = steps.length > 0;
  const isRunning = session?.status === "running" || session?.status === "watching";

  return (
    <section className="panel stepbar" aria-label="步骤导航">
      <div className="step-nav-controls">
        <button
          type="button"
          className="btn btn-sm"
          disabled={!hasSteps || activeIndex <= 0}
          onClick={onPrev}
          title="上一步 (←)"
        >
          <ChevronLeft size={14} />
          上一步
        </button>

        <span className="step-counter">
          {hasSteps ? `${activeIndex + 1} / ${steps.length}` : "0 / 0"}
        </span>

        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={!hasSteps || activeIndex >= steps.length - 1}
          onClick={onNext}
          title="下一步 (→)"
        >
          下一步
          <ChevronRight size={14} />
        </button>
      </div>

      <div className="step-timeline">
        {!hasSteps ? (
          <span style={{ color: "var(--text-dim)", fontSize: 12 }}>
            在上方输入任务开始导读，或导入一条本机 DSH 会话；生成步骤后可按时间轴与 ← / → 键逐步回看。
          </span>
        ) : (
          steps.map((step, idx) => {
            const isActive = idx === activeIndex;
            const isVisited = idx < activeIndex;
            const shortTitle = step.narrator?.title
              ? step.narrator.title.replace(/^步骤\s*\d+\s*[:：]\s*/, "")
              : step.toolSummary;
            const clipped =
              shortTitle.length > 20 ? `${shortTitle.slice(0, 19)}…` : shortTitle;
            return (
              <button
                key={step.id}
                ref={isActive ? activePillRef : undefined}
                type="button"
                className={`step-pill ${isActive ? "active" : isVisited ? "visited" : ""}`}
                onClick={() => onSelect(idx)}
                title={step.narrator?.title || step.toolSummary}
              >
                <span className="step-pill-num">#{idx + 1}</span>
                <ActionIcon kind={step.actionKind} />
                <span>{clipped}</span>
              </button>
            );
          })
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        {isRunning && <span className="badge badge-accent">思考推进中…</span>}
        <button
          type="button"
          className={`btn btn-sm ${session?.liveFollow ? "btn-primary" : ""}`}
          onClick={() => onToggleLiveFollow(!(session?.liveFollow ?? true))}
          disabled={!session}
          title="新步骤到达时自动跳转到最新一步"
        >
          <Radio size={13} />
          Live 跟随
        </button>
      </div>
    </section>
  );
}
