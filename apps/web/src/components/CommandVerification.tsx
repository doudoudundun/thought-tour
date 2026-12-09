import type { CommandVerificationKind, StepCommandVerification } from "@thought-tour/shared";

const KIND_LABELS: Record<CommandVerificationKind, string> = {
  test: "测试",
  build: "构建",
  typecheck: "类型检查",
  lint: "代码检查",
  git: "Git 命令",
  command: "命令"
};

export function VerificationBadge({ verification }: { verification: StepCommandVerification }) {
  const { kind, status } = verification;
  return (
    <span className={`verification-badge is-${status}`}>
      {status === "passed" ? "✓ " : status === "failed" ? "✕ " : ""}
      {KIND_LABELS[kind]}{status === "passed" ? "通过" : status === "failed" ? "失败" : "已执行"}
    </span>
  );
}

export function VerificationLocations({
  verification,
  onInspectFile
}: {
  verification: StepCommandVerification;
  onInspectFile: (file: string, line?: number) => void;
}) {
  if (verification.status !== "failed" || !verification.failureLocations?.length) return null;
  return (
    <div className="verification-locations" role="group" aria-label="失败位置">
      {verification.failureLocations.map((location) => {
        const label = location.line === undefined ? location.file : `${location.file}:${location.line}`;
        return (
          <button
            key={label}
            type="button"
            className="verification-location"
            title={location.message ? `${label} · ${location.message}` : label}
            onClick={() => onInspectFile(location.file, location.line)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
