import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Bot,
  Check,
  FileText,
  FileUp,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
  Wand2,
  X
} from "lucide-react";
import type {
  AcpAgentPreset,
  AcpPermissionMode,
  ActorExecutionOverride,
  ConversationFileFormat,
  ConversationTaskPlan,
  DistilledTaskItem,
  DshModelOption,
  DualModelConfigSummary,
  ImportedConversationMessage,
  RemoteModelListResponse
} from "@thought-tour/shared";
import type { ActorRunMode, FetchProviderModelsPayload } from "../hooks/useWorkbench.js";

interface ConversationHandoffDrawerProps {
  open: boolean;
  hasGraph: boolean;
  hasActiveRepoSession?: boolean;
  repoRoot?: string;
  config: DualModelConfigSummary | null;
  acpAgents: readonly AcpAgentPreset[];
  actorMaxSteps: number;
  distilling: boolean;
  handingOff: boolean;
  onClose: () => void;
  onDistill: (payload: {
    fileName: string;
    content: string;
    extraInstruction?: string;
    useLlm?: boolean;
  }) => Promise<ConversationTaskPlan>;
  onHandoff: (payload: {
    title: string;
    summary?: string;
    prompt: string;
    recentMessages?: ImportedConversationMessage[];
    mode?: ActorRunMode;
    maxSteps?: number;
    actorOverride?: ActorExecutionOverride;
    persistAsDefault?: boolean;
    continueCurrentSession?: boolean;
  }) => Promise<void>;
  onFetchProviderModels: (payload: FetchProviderModelsPayload) => Promise<RemoteModelListResponse>;
  onAfterHandoff: () => void;
}

const FORMAT_LABELS: Record<ConversationFileFormat, string> = {
  markdown: "Markdown 对话",
  "jsonl-claude": "Claude JSONL",
  "jsonl-codex": "Codex JSONL",
  "jsonl-dsh": "DSH JSONL",
  "json-chat": "JSON 对话",
  "plain-text": "纯文本记录"
};

function rebuildHandoffPrompt(
  plan: ConversationTaskPlan,
  tasks: readonly DistilledTaskItem[],
  extraInstruction?: string
): string {
  const lines: string[] = [
    `# 交接任务：${plan.title}`,
    "",
    "你正在接手一份外部历史对话整理后的开发/分析任务，请直接基于当前工作区真实代码推进未完成事项。"
  ];
  if (plan.summary.trim()) {
    lines.push("", "## 背景摘要", plan.summary.trim());
  }
  if (plan.completedItems.length) {
    lines.push("", "## 历史对话中已完成部分（无需重复做）");
    for (const item of plan.completedItems) lines.push(`- ${item}`);
  }
  const active = tasks.filter((t) => t.selected);
  lines.push("", "## 待完成任务清单");
  if (!active.length) {
    lines.push("1. 结合上述背景核对当前仓库代码状态，补齐并验证对话中提出的未完成目标。");
  } else {
    active.forEach((task, idx) => {
      const pri = task.priority === "high" ? "高" : task.priority === "low" ? "低" : "中";
      lines.push(`${idx + 1}. **[${pri}] ${task.title}**`);
      if (task.description && task.description !== task.title) {
        lines.push(`   - 详情：${task.description}`);
      }
      if (task.targetFiles.length) {
        lines.push(`   - 涉及文件：${task.targetFiles.map((f) => `\`${f}\``).join("、")}`);
      }
      if (task.acceptanceCriteria) {
        lines.push(`   - 验收标准：${task.acceptanceCriteria}`);
      }
    });
  }
  if (plan.constraints.length) {
    lines.push("", "## 约束与注意事项");
    for (const c of plan.constraints) lines.push(`- ${c}`);
  }
  if (plan.referencedFiles.length) {
    lines.push("", "## 对话提及的相关文件", plan.referencedFiles.map((f) => `\`${f}\``).join("、"));
  }
  if (extraInstruction?.trim()) {
    lines.push("", "## 额外补充指令", extraInstruction.trim());
  }
  lines.push(
    "",
    "## 执行要求",
    "- 先用只读工具核对上述文件及实际符号契约，不要凭空臆断；",
    "- 按顺序完成待办任务（若当前权限允许写文件，请直接落地改动并运行相关构建/测试核验）；",
    "- 最终简要汇报每项任务的完成结果、改动文件与验证情况。"
  );
  return lines.join("\n");
}

function pickInitialAgentId(
  acpAgents: readonly AcpAgentPreset[],
  config: DualModelConfigSummary | null
): string {
  const kimi = acpAgents.find((a) => a.id === "kimi" && a.available);
  if (kimi) return "kimi";
  if (config?.actor.source === "acp" && config.actor.acpAgentId) {
    return config.actor.acpAgentId;
  }
  const firstInstalled = acpAgents.find((a) => a.id !== "custom" && a.available);
  return firstInstalled?.id ?? "__default__";
}

export function ConversationHandoffDrawer({
  open,
  hasGraph,
  hasActiveRepoSession = false,
  repoRoot,
  config,
  acpAgents,
  actorMaxSteps,
  distilling,
  handingOff,
  onClose,
  onDistill,
  onHandoff,
  onFetchProviderModels,
  onAfterHandoff
}: ConversationHandoffDrawerProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [fileName, setFileName] = useState("");
  const [rawContent, setRawContent] = useState("");
  const [pasteMode, setPasteMode] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [extraInstruction, setExtraInstruction] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const [plan, setPlan] = useState<ConversationTaskPlan | null>(null);
  const [tasks, setTasks] = useState<DistilledTaskItem[]>([]);
  const [promptText, setPromptText] = useState("");
  const [promptDirty, setPromptDirty] = useState(false);

  const [selectedAgentId, setSelectedAgentId] = useState<string>("kimi");
  const [permissionMode, setPermissionMode] = useState<AcpPermissionMode>("yolo");
  const [modelOverride, setModelOverride] = useState("");
  const [probingModels, setProbingModels] = useState(false);
  const [probedModels, setProbedModels] = useState<DshModelOption[]>([]);
  const [probeMsg, setProbeMsg] = useState<string | null>(null);
  const [persistAsDefault, setPersistAsDefault] = useState(false);
  const [continueCurrentSession, setContinueCurrentSession] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelectedAgentId(pickInitialAgentId(acpAgents, config));
    setLocalError(null);
    setProbeMsg(null);
  }, [open, acpAgents, config]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const installedAcpAgents = useMemo(
    () =>
      [...acpAgents]
        .filter((a) => a.id !== "custom" && a.available)
        .sort((a, b) => Number(b.id === "kimi") - Number(a.id === "kimi")),
    [acpAgents]
  );

  const selectedAgent = useMemo(
    () => acpAgents.find((a) => a.id === selectedAgentId),
    [acpAgents, selectedAgentId]
  );

  if (!open) return null;

  const updateTasksAndPrompt = (nextTasks: DistilledTaskItem[]) => {
    setTasks(nextTasks);
    if (plan && !promptDirty) {
      setPromptText(rebuildHandoffPrompt(plan, nextTasks, extraInstruction));
    }
  };

  const handleLoadFile = async (file: File) => {
    setLocalError(null);
    if (file.size > 6 * 1024 * 1024) {
      setLocalError("文件大小超过 6 MB 限制");
      return;
    }
    const text = await file.text();
    setFileName(file.name);
    setRawContent(text);
    setPasteMode(false);
    setPlan(null);
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      await handleLoadFile(file);
    }
  };

  const handleDistill = async () => {
    if (!rawContent.trim()) {
      setLocalError("请先选择或粘贴外部历史对话文件内容");
      return;
    }
    setLocalError(null);
    try {
      const result = await onDistill({
        fileName: fileName.trim() || "pasted-conversation.md",
        content: rawContent,
        extraInstruction: extraInstruction.trim() || undefined,
        useLlm: true
      });
      setPlan(result);
      setTasks(result.tasks);
      setPromptText(result.handoffPrompt);
      setPromptDirty(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "整理任务失败");
    }
  };

  const handleProbeAgentModels = async () => {
    if (!selectedAgent || selectedAgentId === "__default__") return;
    setProbingModels(true);
    setProbeMsg(null);
    try {
      const res = await onFetchProviderModels({
        source: "acp",
        acpAgentId: selectedAgent.id,
        acpCommand: selectedAgent.command,
        acpArgs: selectedAgent.args
      });
      if (res.ok) {
        setProbedModels(res.models);
        setProbeMsg(
          res.models.length
            ? `已探测到 ${res.models.length} 个可用模型`
            : `${selectedAgent.name} 就绪，留空将使用 CLI 默认模型`
        );
      } else {
        setProbeMsg(res.error || "探测失败");
      }
    } catch (err) {
      setProbeMsg(err instanceof Error ? err.message : "探测模型失败");
    } finally {
      setProbingModels(false);
    }
  };

  const handleSelectAgent = (id: string) => {
    setSelectedAgentId(id);
    setModelOverride("");
    setProbedModels([]);
    setProbeMsg(null);
  };

  const handleStartExecution = async () => {
    if (!hasGraph) {
      setLocalError("请先在左上角扫描/选择一个代码仓库");
      return;
    }
    if (!promptText.trim()) {
      setLocalError("请先整理或填写派发给 Agent 的任务提示词");
      return;
    }
    setLocalError(null);
    const useOverride = selectedAgentId !== "__default__" && selectedAgent;
    const actorOverride: ActorExecutionOverride | undefined = useOverride
      ? {
          source: "acp",
          acpAgentId: selectedAgent.id,
          acpCommand: selectedAgent.command,
          acpArgs: selectedAgent.args,
          acpPermissionMode: permissionMode,
          ...(modelOverride.trim() ? { model: modelOverride.trim() } : {})
        }
      : undefined;

    await onHandoff({
      title: plan?.title || fileName || "外部对话任务接续",
      summary: plan?.summary,
      prompt: promptText.trim(),
      recentMessages: plan?.recentMessages,
      mode: actorOverride ? "acp-agent" : "auto",
      maxSteps: actorMaxSteps,
      actorOverride,
      persistAsDefault,
      continueCurrentSession: hasActiveRepoSession && continueCurrentSession
    });
    onClose();
    onAfterHandoff();
  };

  const executorLabel =
    selectedAgentId === "__default__"
      ? config?.actor.acpAgentName || config?.actor.effectiveModel || "默认干活模型"
      : selectedAgent?.name || selectedAgentId;

  const selectedCount = tasks.filter((t) => t.selected).length;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="drawer-panel is-config-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="handoff-drawer-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-header">
          <div className="drawer-header-text">
            <h2 id="handoff-drawer-title" className="drawer-title">
              外部对话导入 → 整理任务并交给 Agent 继续完成
            </h2>
            <p className="drawer-subtitle">
              上传任意历史对话文件（.md / .jsonl / .json / .txt），自动提炼已完成项与待办清单，一键交接给 Kimi 等本地 Agent 接着做
            </p>
          </div>
          <div className="drawer-header-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost drawer-close-btn"
              onClick={onClose}
              aria-label="关闭对话交接抽屉"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="drawer-body hf-body">
          {!hasGraph && (
            <div className="hf-warn-banner">
              当前尚未选择工作区，请先在左上角扫描仓库后再派发执行（仍可先预览整理结果）。
            </div>
          )}

          {localError && <div className="hf-error-banner">{localError}</div>}

          {/* STEP 1: Import file or paste */}
          <section className="drawer-section hf-card">
            <div className="drawer-section-head">
              <h3 className="drawer-section-title">1. 导入外部历史对话文件</h3>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setPasteMode((v) => !v)}
              >
                {pasteMode ? "切回文件上传" : "直接粘贴文本"}
              </button>
            </div>

            {!pasteMode ? (
              <div
                className={`hf-dropzone${dragging ? " is-dragging" : ""}${rawContent ? " has-file" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => void handleDrop(e)}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".md,.markdown,.txt,.log,.json,.jsonl,text/plain,application/json"
                  className="hf-file-input"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleLoadFile(f);
                  }}
                />
                {rawContent ? (
                  <div className="hf-file-loaded">
                    <FileText size={18} aria-hidden="true" />
                    <div className="hf-file-meta">
                      <strong>{fileName || "未命名文件"}</strong>
                      <span className="input-mono">
                        {(rawContent.length / 1024).toFixed(1)} KB · {rawContent.split(/\r?\n/).length} 行 · 点击重新选择
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="hf-drop-placeholder">
                    <FileUp size={20} aria-hidden="true" />
                    <span>点击或拖拽外部对话文件到此处</span>
                    <small>支持 ChatGPT / Claude / Codex / DSH 导出的 .md、.jsonl、.json、.txt（最大 6 MB）</small>
                  </div>
                )}
              </div>
            ) : (
              <div className="field-group">
                <input
                  type="text"
                  className="input"
                  value={fileName}
                  onChange={(e) => setFileName(e.target.value)}
                  placeholder="可选：备注来源文件名（如 kimi-chat.md）"
                />
                <textarea
                  className="input hf-paste-area"
                  rows={6}
                  value={rawContent}
                  onChange={(e) => {
                    setRawContent(e.target.value);
                    setPlan(null);
                  }}
                  placeholder="在此粘贴外部导出的历史对话内容（Markdown / JSON / JSONL / 纯文本均可）…"
                />
              </div>
            )}

            <div className="hf-distill-bar">
              <input
                type="text"
                className="input"
                value={extraInstruction}
                onChange={(e) => setExtraInstruction(e.target.value)}
                placeholder="补充侧重点（可选，例如：只整理后端接口改造并补齐单测）"
              />
              <button
                type="button"
                className="btn btn-primary hf-distill-btn"
                disabled={distilling || !rawContent.trim()}
                onClick={() => void handleDistill()}
              >
                <Wand2 size={13} className={distilling ? "spin" : undefined} aria-hidden="true" />
                <span>{distilling ? "整理中…" : plan ? "重新整理任务" : "解析并整理任务"}</span>
              </button>
            </div>
          </section>

          {/* STEP 2: Distilled tasks & prompt */}
          {plan && (
            <section className="drawer-section hf-card">
              <div className="drawer-section-head">
                <h3 className="drawer-section-title">
                  2. 已整理任务清单（已选 {selectedCount}/{tasks.length} 项）
                </h3>
                <div className="hf-plan-badges">
                  <span className="mp-badge">{FORMAT_LABELS[plan.format]}</span>
                  <span className="mp-badge">{plan.messageCount} 轮消息</span>
                  <span className={`mp-badge${plan.source === "llm" ? " is-accent" : ""}`}>
                    {plan.source === "llm" ? "LLM 提炼" : "本地规则提炼"}
                  </span>
                </div>
              </div>

              <div className="hf-summary-box">
                <div className="hf-summary-title">{plan.title}</div>
                <p className="hf-summary-text">{plan.summary}</p>
                {plan.completedItems.length > 0 && (
                  <details className="hf-sub-details">
                    <summary>已完成上下文 ({plan.completedItems.length} 项，已避免重复做)</summary>
                    <ul>
                      {plan.completedItems.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {plan.referencedFiles.length > 0 && (
                  <div className="hf-ref-files">
                    <span>提及文件：</span>
                    {plan.referencedFiles.slice(0, 8).map((f) => (
                      <code key={f} className="mp-tag input-mono">
                        {f}
                      </code>
                    ))}
                  </div>
                )}
              </div>

              <div className="hf-task-list">
                {tasks.map((task, idx) => (
                  <div key={task.id} className={`hf-task-row${task.selected ? "" : " is-dimmed"}`}>
                    <button
                      type="button"
                      className={`hf-check-btn${task.selected ? " checked" : ""}`}
                      aria-label={task.selected ? "取消勾选任务" : "勾选任务"}
                      onClick={() => {
                        const next = tasks.map((t, i) =>
                          i === idx ? { ...t, selected: !t.selected } : t
                        );
                        updateTasksAndPrompt(next);
                      }}
                    >
                      {task.selected && <Check size={12} />}
                    </button>
                    <div className="hf-task-main">
                      <div className="hf-task-top">
                        <input
                          type="text"
                          className="input hf-task-title-input"
                          value={task.title}
                          onChange={(e) => {
                            const next = tasks.map((t, i) =>
                              i === idx ? { ...t, title: e.target.value } : t
                            );
                            updateTasksAndPrompt(next);
                          }}
                        />
                        <select
                          className="select hf-priority-select"
                          value={task.priority}
                          onChange={(e) => {
                            const pri = e.target.value as DistilledTaskItem["priority"];
                            const next = tasks.map((t, i) =>
                              i === idx ? { ...t, priority: pri } : t
                            );
                            updateTasksAndPrompt(next);
                          }}
                        >
                          <option value="high">高</option>
                          <option value="medium">中</option>
                          <option value="low">低</option>
                        </select>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          aria-label="删除任务"
                          onClick={() => {
                            const next = tasks.filter((_, i) => i !== idx);
                            updateTasksAndPrompt(next);
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <input
                        type="text"
                        className="input hf-task-desc-input"
                        value={task.description}
                        onChange={(e) => {
                          const next = tasks.map((t, i) =>
                            i === idx ? { ...t, description: e.target.value } : t
                          );
                          updateTasksAndPrompt(next);
                        }}
                        placeholder="任务补充描述…"
                      />
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn btn-sm btn-ghost hf-add-task-btn"
                  onClick={() => {
                    const next: DistilledTaskItem[] = [
                      ...tasks,
                      {
                        id: `task-${Date.now()}`,
                        title: "补充自定义待办任务",
                        description: "",
                        priority: "medium",
                        targetFiles: [],
                        selected: true
                      }
                    ];
                    updateTasksAndPrompt(next);
                  }}
                >
                  <Plus size={12} />
                  <span>新增一条任务</span>
                </button>
              </div>

              <div className="field-group">
                <div className="field-label-row">
                  <span className="field-label">最终派发给 {executorLabel} 的任务提示词（可直接微调）</span>
                  {promptDirty && (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() => {
                        setPromptDirty(false);
                        setPromptText(rebuildHandoffPrompt(plan, tasks, extraInstruction));
                      }}
                    >
                      按勾选重新生成
                    </button>
                  )}
                </div>
                <textarea
                  className="input hf-prompt-editor input-mono"
                  rows={7}
                  value={promptText}
                  onChange={(e) => {
                    setPromptDirty(true);
                    setPromptText(e.target.value);
                  }}
                />
              </div>
            </section>
          )}

          {/* STEP 3: Executor Selection (Kimi default) */}
          <section className="drawer-section hf-card">
            <div className="drawer-section-head">
              <h3 className="drawer-section-title">
                {plan ? "3. 选择接手执行的干活 Agent（支持直接多轮续聊）" : "2. 接手执行的干活 Agent"}
              </h3>
              {repoRoot && (
                <code className="hf-repo-chip input-mono" title={repoRoot}>
                  {repoRoot}
                </code>
              )}
            </div>

            <div className="hf-executor-pills">
              {installedAcpAgents.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  className={`mp-model-pill${selectedAgentId === agent.id ? " active" : ""}`}
                  onClick={() => handleSelectAgent(agent.id)}
                >
                  <Bot size={12} aria-hidden="true" />
                  <span>{agent.name}</span>
                  {agent.id === "kimi" && <span className="mp-pill-meta is-accent">默认推荐</span>}
                </button>
              ))}
              <button
                type="button"
                className={`mp-model-pill${selectedAgentId === "__default__" ? " active" : ""}`}
                onClick={() => handleSelectAgent("__default__")}
              >
                <Sparkles size={12} aria-hidden="true" />
                <span>沿用全局当前配置</span>
              </button>
            </div>

            {selectedAgentId !== "__default__" && selectedAgent && (
              <div className="hf-executor-opts">
                <div className="field-group">
                  <div className="field-label-row">
                    <span className="field-label">
                      <Shield size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                      Agent 写入权限（仅限当前工作区仓库内）
                    </span>
                  </div>
                  <div className="seg-control" role="radiogroup" aria-label="交接执行权限">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={permissionMode === "yolo"}
                      className={`seg-option${permissionMode === "yolo" ? " active" : ""}`}
                      onClick={() => setPermissionMode("yolo")}
                    >
                      允许完成修改 (yolo)
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={permissionMode === "read-only"}
                      className={`seg-option${permissionMode === "read-only" ? " active" : ""}`}
                      onClick={() => setPermissionMode("read-only")}
                    >
                      仅只读分析 (read-only)
                    </button>
                  </div>
                </div>

                <div className="field-group">
                  <div className="field-label-row">
                    <span className="field-label">{selectedAgent.name} 模型覆盖（可选，留空用默认）</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost model-fetch-btn"
                      disabled={probingModels}
                      onClick={() => void handleProbeAgentModels()}
                    >
                      <RefreshCw size={12} className={probingModels ? "spin" : undefined} />
                      <span>{probingModels ? "探测中…" : "探测可用模型"}</span>
                    </button>
                  </div>
                  {probedModels.length > 0 && (
                    <div className="mp-model-pills">
                      <button
                        type="button"
                        className={`mp-model-pill${modelOverride === "" ? " active" : ""}`}
                        onClick={() => setModelOverride("")}
                      >
                        CLI 默认
                      </button>
                      {probedModels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`mp-model-pill input-mono${modelOverride === m.id ? " active" : ""}`}
                          onClick={() => setModelOverride(m.id)}
                        >
                          {m.id}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    type="text"
                    className="input input-mono"
                    value={modelOverride}
                    onChange={(e) => setModelOverride(e.target.value)}
                    placeholder="留空则沿用 Agent CLI 默认模型"
                  />
                  {probeMsg && <p className="model-fetch-status is-ok">{probeMsg}</p>}
                </div>

                <label className="hf-checkbox-line">
                  <input
                    type="checkbox"
                    checked={persistAsDefault}
                    onChange={(e) => setPersistAsDefault(e.target.checked)}
                  />
                  <span>同时将 {selectedAgent.name} 保存为全局默认干活模型（不勾选也会在本会话持续锁定）</span>
                </label>
              </div>
            )}
            {hasActiveRepoSession && (
              <label className="hf-checkbox-line">
                <input
                  type="checkbox"
                  checked={continueCurrentSession}
                  onChange={(e) => setContinueCurrentSession(e.target.checked)}
                />
                <span>接续到当前同仓库会话（以「新轮次对话」分割追加，保留历史精讲与笔记）</span>
              </label>
            )}
          </section>
        </div>

        <div className="drawer-footer">
          <div className="drawer-footer-status">
            <span className="field-hint">
              干活模型将继承历史对话继续干活；拆解视图自动过滤历史对话读取并标注新轮次分割
            </span>
          </div>
          <div className="drawer-footer-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={handingOff || !hasGraph || !promptText.trim()}
              onClick={() => void handleStartExecution()}
            >
              <Play size={13} aria-hidden="true" />
              <span>{handingOff ? "正在拉起…" : `交给 ${executorLabel} 开始执行`}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
