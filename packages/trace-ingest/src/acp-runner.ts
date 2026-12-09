import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { estimateTokens } from "@thought-tour/code-graph";
import { analyzeCommandVerification, buildStepEditDiffFromFileEdits, extractStepEditDiff } from "@thought-tour/shared";
import type {
  AcpPermissionMode,
  AcpTransportKind,
  ChatAttachment,
  CodeGraph,
  DshModelOption,
  FocusRange,
  LlmCallTelemetry,
  RawFileTextEdit,
  ReasoningEffort,
  RemoteModelListResponse,
  SearchHit,
  StepActionKind,
  StepPhase,
  TourStep
} from "@thought-tour/shared";
import { getAcpAgentSpec, spawnAcpProcess, terminateProcessTree } from "./acp-registry.js";
import { discoverProviders } from "./dsh-credentials.js";
import {
  createDiffFileContentResolver,
  diffFocusRange,
  filterCommandFailureLocations,
  filterRepositoryEditDiff,
  makeStep,
  normalizeCandidateRepoPath,
  readRepositoryText,
  relativeRepositoryPath,
  RepositoryPathError,
  taskGraph,
  type TaskBase,
  type ToolObservation
} from "./repository-tools.js";
import { first, parseArgs } from "./session-accumulator.js";

type Data = Record<string, unknown>;

export interface AcpTaskOptions extends TaskBase {
  agentId?: string;
  command: string;
  args?: string[];
  transport?: AcpTransportKind;
  model?: string;
  permissionMode?: AcpPermissionMode;
  requestTimeoutMs?: number;
  sessionPool?: AcpSessionPool;
  sessionHandleKey?: string;
  redact?: (text: string) => string;
  env?: NodeJS.ProcessEnv;
  onDelta?: (delta: { reasoningDelta?: string; textDelta?: string }) => void;
  onTelemetry?: (telemetry: LlmCallTelemetry) => void;
}

export interface AcpTextPromptOptions {
  agentId?: string;
  command: string;
  args?: string[];
  transport?: AcpTransportKind;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /**
   * Optional pool namespace (e.g. "narrator-step", "narrator-chat").
   * When provided for standard JSON-RPC ACP agents, workers reuse warm child processes
   * and (unless `freshSession: true`) reuse sessions for up to 5 turns for prompt-cache hits.
   */
  poolKey?: string;
  /** Force a fresh ACP session/new even when reusing a warm pooled child process. */
  freshSession?: boolean;
  cwd: string;
  permissionMode?: AcpPermissionMode;
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string | ReadonlyArray<Record<string, unknown>> }>;
  timeoutMs?: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  env?: NodeJS.ProcessEnv;
  onDelta?: (textDelta: string) => void;
  onTelemetry?: (telemetry: LlmCallTelemetry) => void;
}

function mapCodexReasoningEffort(effort?: ReasoningEffort): "low" | "medium" | "high" | "xhigh" {
  switch (effort) {
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "max":
      return "xhigh";
    default:
      return "low";
  }
}

export interface AcpProbeModelsOptions {
  agentId?: string;
  command: string;
  args?: string[];
  transport?: AcpTransportKind;
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AcpTextPromptResult {
  text?: string;
  usage: {
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    reasoningTokens: number;
  };
  latencyMs: number;
  ttftMs?: number;
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface TrackedToolCall {
  id: string;
  name: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: Data;
  rawOutput?: unknown;
  exitCode?: number;
  contentText: string[];
  diffEdits: RawFileTextEdit[];
  locations: Array<{ path: string; line?: number }>;
  emitted: boolean;
}

function asObject(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function redactText(redact: ((text: string) => string) | undefined, text: string): string {
  return redact ? redact(text) : text;
}

function redactToolArgs(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactToolArgs(item, redact));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactToolArgs(item, redact)]));
  }
  return value;
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        const obj = asObject(item);
        if (obj.type === "diff") return "";
        if (typeof obj.text === "string") return obj.text;
        if (obj.content) return extractTextContent(obj.content);
        if (obj.output) return extractTextContent(obj.output);
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  const obj = asObject(value);
  if (obj.type === "diff") return "";
  if (typeof obj.text === "string") return obj.text;
  if (obj.content !== undefined) return extractTextContent(obj.content);
  if (obj.output !== undefined) return extractTextContent(obj.output);
  return Object.keys(obj).length ? JSON.stringify(obj, null, 2) : "";
}

function collectDiffEdits(value: unknown, edits: RawFileTextEdit[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDiffEdits(item, edits);
    return;
  }
  const block = asObject(value);
  if (block.type !== "diff") {
    if (block.content !== undefined) collectDiffEdits(block.content, edits);
    if (block.output !== undefined) collectDiffEdits(block.output, edits);
    return;
  }
  const filePath = asString(block.path);
  const oldText = typeof block.oldText === "string" ? block.oldText : undefined;
  const newText = typeof block.newText === "string" ? block.newText : undefined;
  if (!filePath || (oldText === undefined && newText === undefined)) return;
  if (!edits.some((edit) => edit.filePath === filePath && edit.oldText === oldText && edit.newText === newText)) {
    edits.push({ filePath, oldText, newText });
  }
}

function extractGraphPathsFromText(text: string, graph: CodeGraph | null | undefined): string[] {
  if (!text || !graph?.nodes.length) return [];
  const hits: string[] = [];
  const seen = new Set<string>();
  const normalizedText = text.replace(/\\/g, "/");
  for (const node of graph.nodes) {
    if (seen.has(node.id)) continue;
    if (normalizedText.includes(node.id)) {
      seen.add(node.id);
      hits.push(node.id);
      if (hits.length >= 6) break;
    }
  }
  return hits;
}

function collectCandidateFiles(
  locations: ReadonlyArray<{ path: string; line?: number }>,
  rawInput: Data | undefined,
  outputText: string,
  realRepoRoot: string,
  graph: CodeGraph | null | undefined
): { files: string[]; focusRange?: FocusRange; searchHits?: SearchHit[] } {
  const files: string[] = [];
  const seen = new Set<string>();
  let focusRange: FocusRange | undefined;
  const searchHits: SearchHit[] = [];

  const pushFile = (candidate: string | undefined, line?: number) => {
    if (!candidate) return;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      files.push(candidate);
    }
    if (line && line > 0) {
      if (!focusRange) focusRange = { startLine: line, endLine: line };
      searchHits.push({ file: candidate, line });
    }
  };

  for (const loc of locations) {
    pushFile(normalizeCandidateRepoPath(loc.path, realRepoRoot), loc.line);
  }

  if (rawInput) {
    for (const key of ["path", "file", "file_path", "filePath", "target_file", "target", "directory", "dir"]) {
      const val = asString(rawInput[key]);
      if (val) {
        const line = asNumber(rawInput.startLine) ?? asNumber(rawInput.start_line) ?? asNumber(rawInput.line) ?? asNumber(rawInput.offset);
        const endLine = asNumber(rawInput.endLine) ?? asNumber(rawInput.end_line) ?? (line && asNumber(rawInput.limit) ? line + (asNumber(rawInput.limit) ?? 0) - 1 : line);
        const rel = normalizeCandidateRepoPath(val, realRepoRoot);
        pushFile(rel, line);
        if (rel && line && endLine && (!focusRange || focusRange.startLine === line)) {
          focusRange = { startLine: Math.max(1, Math.floor(line)), endLine: Math.max(Math.floor(line), Math.floor(endLine)) };
        }
      }
    }
    if (Array.isArray(rawInput.files)) {
      for (const item of rawInput.files) {
        const rel = typeof item === "string"
          ? normalizeCandidateRepoPath(item, realRepoRoot)
          : normalizeCandidateRepoPath(asString(asObject(item).path), realRepoRoot);
        pushFile(rel);
      }
    }
  }

  if (!files.length && outputText) {
    for (const rel of extractGraphPathsFromText(outputText, graph)) {
      pushFile(rel);
    }
  }

  return {
    files: files.slice(0, 8),
    focusRange,
    searchHits: searchHits.length ? searchHits.slice(0, 6) : undefined
  };
}

function classifyToolAction(kind: string | undefined, nameOrTitle: string, hasFiles: boolean): {
  phase: StepPhase;
  actionKind: StepActionKind;
} {
  const lowerKind = (kind ?? "").toLowerCase();
  const lower = nameOrTitle.toLowerCase();

  if (/(?:^|\s|__)(?:delegate_task|invoke_subagent|subagent|spawn_agent)\b/.test(`${lowerKind} ${lower}`)) {
    return { phase: "delegate", actionKind: "delegate" };
  }
  if (lowerKind === "execute") return { phase: "command", actionKind: "bash" };
  if (["edit", "write", "delete", "move"].includes(lowerKind)) {
    return { phase: "edit", actionKind: lowerKind === "write" || /\b(write|create|create_file)\b/.test(lower) ? "write" : "edit" };
  }
  if (lowerKind === "think" || /\b(think|plan|reason)\b/.test(lower)) {
    return { phase: "think", actionKind: "thought" };
  }
  if (/\b(edit|patch|write|replace|apply_diff|create_file)\b/.test(lower)) {
    const isWrite = /\b(write|create|create_file)\b/.test(lower);
    return { phase: "edit", actionKind: isWrite ? "write" : "edit" };
  }
  if (lowerKind === "read" || /\b(read|view|open|show_file|cat)\b/.test(lower)) {
    return { phase: "read", actionKind: "read" };
  }
  if (/\b(glob|list|ls|tree|overview|find_files)\b/.test(lower)) {
    return { phase: "search", actionKind: "glob" };
  }
  if (lowerKind === "search" || /\b(grep|ripgrep|search|find|symbol|reference|rg)\b/.test(lower)) {
    return { phase: "search", actionKind: "grep" };
  }
  if (/\b(bash|shell|exec|terminal|command|run|powershell|pwsh)\b/.test(lower)) {
    return { phase: "command", actionKind: "bash" };
  }
  if (hasFiles) {
    return { phase: "read", actionKind: "read" };
  }
  return { phase: "search", actionKind: "grep" };
}

function buildToolObservation(
  call: TrackedToolCall,
  realRepoRoot: string,
  graph: CodeGraph | null | undefined,
  redact?: (text: string) => string
): ToolObservation {
  const outputRaw = [
    ...call.contentText,
    call.rawOutput !== undefined ? extractTextContent(call.rawOutput) : ""
  ].filter(Boolean).join("\n").trim();
  const output = redactText(redact, outputRaw || `${call.status === "failed" ? "Failed" : "Completed"}: ${call.title || call.name}`);
  const collected = collectCandidateFiles(call.locations, call.rawInput, output, realRepoRoot, graph);
  const { phase, actionKind } = classifyToolAction(
    call.kind || (call.diffEdits.length ? "edit" : undefined),
    `${call.name} ${call.title}`,
    collected.files.length > 0
  );
  const normalizePath = (path: string) => normalizeCandidateRepoPath(path, realRepoRoot);
  const rawCommand = call.rawInput?.command ?? call.rawInput?.CommandLine ?? call.rawInput?.cmd ?? call.rawInput?.script;
  const command = first(
    rawCommand,
    Array.isArray(rawCommand) ? rawCommand.filter((item): item is string => typeof item === "string").join(" ") : undefined,
    call.title,
    call.name
  );
  const isGitDiffBash =
    actionKind === "bash" &&
    (output.includes("diff --git ") || /\bgit\s+(?:diff|show)\b/i.test(command));
  let editDiff: ToolObservation["editDiff"];
  if (actionKind === "edit" || actionKind === "write" || isGitDiffBash) {
    const options = {
      normalizePath,
      fileContentResolver: actionKind === "bash" ? undefined : createDiffFileContentResolver(realRepoRoot, redact)
    };
    const edits = redact ? call.diffEdits.map((edit) => ({
      ...edit,
      oldText: edit.oldText === undefined ? undefined : redact(edit.oldText),
      newText: edit.newText === undefined ? undefined : redact(edit.newText)
    })) : call.diffEdits;
    const toolArgs = redact ? asObject(redactToolArgs(call.rawInput, redact)) : call.rawInput;
    editDiff = filterRepositoryEditDiff(realRepoRoot, buildStepEditDiffFromFileEdits(edits, options))
      ?? filterRepositoryEditDiff(realRepoRoot, extractStepEditDiff({
        actionKind, toolName: call.name, toolArgs, toolOutputPreview: output,
        primaryFile: collected.files[0], targetFiles: collected.files, focusRange: collected.focusRange
      }, options)) ?? undefined;
    if (editDiff) {
      collected.files = [...new Set([...editDiff.files.map((file) => file.filePath), ...collected.files])];
      collected.focusRange ??= diffFocusRange(editDiff);
    }
  }
  const rawOutput = asObject(call.rawOutput);
  const commandVerification = actionKind === "bash" ? filterCommandFailureLocations(realRepoRoot, analyzeCommandVerification({
    command: redactText(redact, command),
    output,
    status: call.status,
    exitCode: call.exitCode ?? asNumber(rawOutput.exitCode) ?? asNumber(rawOutput.exit_code),
    normalizePath
  })) : null;
  const searchHits = actionKind === "grep"
    ? (collected.searchHits ?? collected.files.map((file) => ({ file, line: collected.focusRange?.startLine })))
    : collected.searchHits;

  return {
    phase,
    actionKind,
    summary: redactText(redact, (call.title || call.name || "ACP 工具调用").slice(0, 140)),
    output: output.slice(0, 8_000),
    files: collected.files,
    focusRange: collected.focusRange,
    searchHits,
    ...(editDiff ? { editDiff } : {}),
    ...(commandVerification ? { commandVerification } : {})
  };
}

function buildActorPrompt(input: TaskBase): string {
  const lines: string[] = [
    "You are exploring a code repository inside ThoughtTour's ACP inspection channel.",
    "Work strictly with real files in the repository, verify symbols/line numbers before making claims, and stay read-only unless editing is explicitly permitted.",
    `Repository root: ${input.repoRoot}`
  ];

  if (input.repoMemoryContext?.trim()) {
    lines.push("", "## Repository Architecture Memory", input.repoMemoryContext.trim().slice(0, 6_000));
  }
  if (input.priorExploredSummary?.trim() || input.priorMessages?.length) {
    lines.push(
      "",
      "## Continuation Requirement",
      "You are continuing directly from an existing historical conversation/session below. Build directly on those verified files and conclusions to advance the new task—do not waste steps re-reading external session logs, transcripts, or conversation JSON files unless explicitly asked."
    );
  }
  if (input.priorExploredSummary?.trim()) {
    lines.push("", "## Already Explored Context", input.priorExploredSummary.trim().slice(0, 4_000));
  }
  if (input.forkPrefixSteps?.length) {
    const recent = input.forkPrefixSteps.slice(-6).map((s) =>
      `#${s.index + 1} [${s.actionKind}] ${s.primaryFile ?? ""} - ${s.toolSummary}`
    ).join("\n");
    lines.push("", "## Forked Prefix Steps", recent);
  }
  if (input.forkGuidance?.trim()) {
    lines.push("", "## Fork Guidance", input.forkGuidance.trim());
  }
  if (input.priorMessages?.length) {
    const history = input.priorMessages
      .slice(-6)
      .map((msg) => `${msg.role === "assistant" ? "Assistant" : "User"}: ${msg.content.slice(0, 1_500)}`)
      .join("\n\n");
    lines.push("", "## Conversation History", history);
  }
  const attachmentSection = formatAttachmentsForAcpPrompt(
    input.attachments,
    "redact" in input ? (input.redact as ((text: string) => string) | undefined) : undefined
  );
  lines.push("", "## Current Task", input.task);
  if (attachmentSection) {
    lines.push("", "## Attached Context", attachmentSection);
  }
  return lines.join("\n");
}

interface ParsedAcpImage {
  mimeType: string;
  data: string;
  ext: string;
}

function parseAcpImageDataUrl(url: string): ParsedAcpImage | null {
  const match = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim());
  if (!match) return null;
  const subtype = match[2].toLowerCase();
  return {
    mimeType: match[1].toLowerCase(),
    data: match[3].replace(/\s+/g, ""),
    ext: subtype === "jpeg" ? "jpg" : subtype
  };
}

function extractAcpImagesFromAttachments(attachments?: readonly ChatAttachment[]): ParsedAcpImage[] {
  const images: ParsedAcpImage[] = [];
  for (const att of attachments ?? []) {
    if (att.kind !== "image" || !att.dataUrl) continue;
    const parsed = parseAcpImageDataUrl(att.dataUrl);
    if (parsed) images.push(parsed);
  }
  return images;
}

function formatAttachmentsForAcpPrompt(
  attachments: readonly ChatAttachment[] | undefined,
  redact?: (text: string) => string
): string {
  if (!attachments?.length) return "";
  const sections: string[] = [];
  let remainingChars = 40_000;
  for (const att of attachments) {
    if (att.kind !== "file") continue;
    const location = att.relPath || att.name;
    const range =
      att.startLine !== undefined
        ? ` (L${att.startLine}${att.endLine !== undefined && att.endLine !== att.startLine ? `-${att.endLine}` : ""})`
        : "";
    if (att.textContent && remainingChars > 0) {
      const budget = Math.min(20_000, remainingChars);
      const raw = att.textContent.slice(0, budget);
      const body = redact ? redact(raw) : raw;
      remainingChars -= body.length;
      const truncatedNote = att.textContent.length > budget ? "\n[... truncated]" : "";
      sections.push(`[附件文件: ${location}${range}]\n\`\`\`\n${body}${truncatedNote}\n\`\`\``);
    } else {
      sections.push(`[附件文件: ${location}${range}] (文件内容未内联)`);
    }
  }
  const imageNames = attachments.filter((att) => att.kind === "image").map((att) => att.name);
  if (imageNames.length) {
    sections.push(`[附带图片: ${imageNames.join(", ")}]`);
  }
  return sections.join("\n\n");
}

function buildAcpPromptBlocks(promptText: string, images: readonly ParsedAcpImage[]): Data[] {
  return [
    { type: "text", text: promptText },
    ...images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }))
  ];
}

function extractPromptAndImagesFromMessages(messages: AcpTextPromptOptions["messages"]): {
  text: string;
  images: ParsedAcpImage[];
} {
  const images: ParsedAcpImage[] = [];
  const normalized: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      normalized.push({ role: message.role, content: message.content });
      continue;
    }
    const textParts: string[] = [];
    for (const part of message.content) {
      const obj = asObject(part);
      const rawImageUrl =
        obj.type === "image_url"
          ? asString(asObject(obj.image_url).url)
          : obj.type === "input_image"
            ? asString(obj.image_url)
            : "";
      if (rawImageUrl) {
        const parsed = parseAcpImageDataUrl(rawImageUrl);
        if (parsed) {
          images.push(parsed);
          continue;
        }
      }
      const text = asString(obj.text);
      if (text.trim()) textParts.push(text);
    }
    normalized.push({ role: message.role, content: textParts.join("\n\n") });
  }
  return { text: formatMessagesPrompt(normalized), images };
}

async function writeTempAttachmentImages(images: readonly ParsedAcpImage[]): Promise<{ dir: string; paths: string[] }> {
  if (!images.length) return { dir: "", paths: [] };
  const dir = join(tmpdir(), `thought-tour-acp-img-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const filePath = join(dir, `image-${i + 1}.${img.ext}`);
    await writeFile(filePath, Buffer.from(img.data, "base64"));
    paths.push(filePath);
  }
  return { dir, paths };
}

async function cleanupTempAttachmentImages(dir: string): Promise<void> {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

function formatMessagesPrompt(messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>): string {
  const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content.trim()).filter(Boolean);
  const convParts = messages.filter((m) => m.role !== "system").map((m) =>
    messages.length <= 2 && m.role === "user"
      ? m.content.trim()
      : `[${m.role.toUpperCase()}]\n${m.content.trim()}`
  ).filter(Boolean);
  if (systemParts.length && convParts.length) {
    return `${systemParts.join("\n\n")}\n\n---\n\n${convParts.join("\n\n")}`;
  }
  return [...systemParts, ...convParts].join("\n\n");
}

function parseAcpModelList(sessionResult: Data): DshModelOption[] {
  const models: DshModelOption[] = [];
  const seen = new Set<string>();
  const add = (idRaw: unknown, labelRaw?: unknown) => {
    const id = asString(idRaw).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name = asString(labelRaw).trim() || id;
    models.push({ id, name });
  };

  const modelsObj = sessionResult.models;
  if (Array.isArray(modelsObj)) {
    for (const item of modelsObj) {
      if (typeof item === "string") add(item);
      else {
        const obj = asObject(item);
        add(obj.modelId ?? obj.id, obj.name ?? obj.label);
      }
    }
  } else {
    const obj = asObject(modelsObj);
    const list = Array.isArray(obj.availableModels) ? obj.availableModels : Array.isArray(obj.models) ? obj.models : [];
    for (const item of list) {
      if (typeof item === "string") add(item);
      else {
        const entry = asObject(item);
        add(entry.modelId ?? entry.id, entry.name ?? entry.label);
      }
    }
    if (typeof obj.currentModelId === "string" && obj.currentModelId.trim()) {
      add(obj.currentModelId, `${obj.currentModelId} (当前默认)`);
    }
  }

  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  for (const optRaw of configOptions) {
    const opt = asObject(optRaw);
    if (opt.category === "model" || opt.id === "model") {
      const choices = Array.isArray(opt.options) ? opt.options : [];
      for (const choice of choices) {
        const c = asObject(choice);
        add(c.value ?? c.id, c.name ?? c.label);
      }
    }
  }

  return models;
}

function findModelConfigOptionId(sessionResult: Data): string | undefined {
  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  for (const optRaw of configOptions) {
    const opt = asObject(optRaw);
    if (opt.category === "model" || opt.id === "model") {
      return asString(opt.id) || undefined;
    }
  }
  return undefined;
}

function selectPermissionOutcome(
  params: Data,
  mode: AcpPermissionMode
): Data {
  const toolCall = asObject(params.toolCall);
  const kind = asString(toolCall.kind).toLowerCase();
  const title = asString(toolCall.title).toLowerCase();
  const isReadOnlyTool =
    kind === "read"
    || kind === "search"
    || kind === "think"
    || kind === "fetch"
    || /\b(read|view|list|glob|grep|search|find|inspect)\b/.test(title);
  const isMutating =
    kind === "edit"
    || kind === "delete"
    || kind === "move"
    || kind === "execute"
    || (!isReadOnlyTool && /\b(write|edit|delete|remove|bash|shell|exec|command)\b/.test(title));

  const allow = mode === "yolo" ? true : (mode === "approve-reads" || mode === "read-only") ? !isMutating : false;

  const options = Array.isArray(params.options) ? params.options.map((o) => asObject(o)) : [];
  if (allow) {
    const picked = options.find((o) => o.kind === "allow_once" || o.kind === "allow_always") ?? options[0];
    if (picked?.optionId) {
      return { outcome: { outcome: "selected", optionId: picked.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  const reject = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
  if (reject?.optionId) {
    return { outcome: { outcome: "selected", optionId: reject.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

class AcpJsonRpcClient {
  private nextId = 1;
  private pending = new Map<number | string, PendingRpcRequest>();
  private stderrTail = "";
  private nonJsonTail = "";
  private exited = false;
  private exitError: Error | null = null;
  private notificationHandler: (method: string, params: Data) => void | Promise<void>;

  constructor(
    private readonly child: Awaited<ReturnType<typeof spawnAcpProcess>>,
    onNotification: (method: string, params: Data) => void | Promise<void>,
    private readonly onRequest: (method: string, params: Data) => Promise<unknown>,
    private readonly redact?: (text: string) => string
  ) {
    this.notificationHandler = onNotification;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Data;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          this.appendNonJson(trimmed);
          return;
        }
        msg = parsed as Data;
      } catch {
        this.appendNonJson(trimmed);
        return;
      }

      if (msg.id !== undefined && msg.method === undefined) {
        const key = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : String(msg.id);
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error !== undefined) {
          const errObj = asObject(msg.error);
          const err = new Error(redactText(this.redact, asString(errObj.message) || "ACP JSON-RPC error")) as Error & { code?: unknown };
          err.code = errObj.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (typeof msg.method === "string") {
        if (msg.id !== undefined && msg.id !== null) {
          void this.handleIncomingRequest(msg.id, msg.method, asObject(msg.params));
        } else {
          void Promise.resolve(this.notificationHandler(msg.method, asObject(msg.params))).catch(() => {});
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-3_000);
    });

    child.on("error", (err) => {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    });

    child.on("exit", (code, signal) => {
      this.exited = true;
      const tail = redactText(this.redact, (this.stderrTail || this.nonJsonTail).trim());
      const detail = tail ? `: ${tail.slice(-400)}` : "";
      this.failAll(new Error(`ACP process exited (${code ?? signal ?? "unknown"})${detail}`));
    });
  }

  private appendNonJson(line: string) {
    this.nonJsonTail = `${this.nonJsonTail}\n${line}`.slice(-2_000);
  }

  private async handleIncomingRequest(id: unknown, method: string, params: Data) {
    try {
      const result = await this.onRequest(method, params);
      this.writeMessage({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      const code = error instanceof RepositoryPathError ? -32602 : -32603;
      const message = redactText(this.redact, error instanceof Error ? error.message : String(error));
      this.writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  private failAll(error: Error) {
    this.exitError = error;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private writeMessage(payload: Data) {
    if (this.exited || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendNotification(method: string, params: Data) {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  async request<T = unknown>(method: string, params: Data, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    if (this.exited) throw this.exitError ?? new Error("ACP process already exited");
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted");

    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        rejectPromise(signal?.reason ?? new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        rejectPromise(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const entry: PendingRpcRequest = {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolvePromise(val as T);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
        timer
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, entry);
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  setNotificationHandler(fn: (method: string, params: Data) => void | Promise<void>): void {
    this.notificationHandler = fn;
  }

  get isAlive(): boolean {
    return !this.exited;
  }

  get diagnosticTail(): string {
    return redactText(this.redact, (this.stderrTail || this.nonJsonTail).trim());
  }
}

interface PooledAcpSession {
  key: string;
  fingerprint: string;
  child: Awaited<ReturnType<typeof spawnAcpProcess>>;
  client: AcpJsonRpcClient;
  sessionId: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_POOL_IDLE_MS = 10 * 60 * 1000;

export class AcpSessionPool {
  private readonly entries = new Map<string, PooledAcpSession>();

  constructor(private readonly idleTimeoutMs = DEFAULT_POOL_IDLE_MS) {}

  getLive(key: string, fingerprint: string): PooledAcpSession | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (
      entry.fingerprint !== fingerprint ||
      entry.child.killed ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null ||
      !entry.client.isAlive
    ) {
      this.dispose(key);
      return undefined;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.lastUsedAt = Date.now();
    return entry;
  }

  set(
    key: string,
    data: {
      fingerprint: string;
      child: Awaited<ReturnType<typeof spawnAcpProcess>>;
      client: AcpJsonRpcClient;
      sessionId: string;
    }
  ): void {
    this.dispose(key);
    const entry: PooledAcpSession = {
      key,
      fingerprint: data.fingerprint,
      child: data.child,
      client: data.client,
      sessionId: data.sessionId,
      lastUsedAt: Date.now()
    };
    this.entries.set(key, entry);
    data.child.once("exit", () => {
      if (this.entries.get(key)?.child === data.child) {
        this.dispose(key);
      }
    });
    this.armIdleTimer(entry);
  }

  touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.lastUsedAt = Date.now();
    this.armIdleTimer(entry);
  }

  private armIdleTimer(entry: PooledAcpSession): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.entries.get(entry.key) === entry) {
        this.dispose(entry.key);
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  dispose(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    this.entries.delete(key);
    terminateProcessTree(entry.child);
  }

  disposeAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.dispose(key);
    }
  }
}

async function resolveAcpCommandConfig(options: {
  agentId?: string;
  command: string;
  args?: string[];
  transport?: AcpTransportKind;
}): Promise<{ command: string; args: string[]; transport: AcpTransportKind }> {
  const preset = getAcpAgentSpec(options.agentId);
  const command = options.command.trim() || preset?.command || "";
  if (!command) {
    throw new Error("未配置 ACP Agent 启动命令");
  }
  const args = options.args !== undefined ? options.args : preset?.args ?? [];
  const transport = options.transport
    ?? (command === "claude-agent-acp" || command === "codex-acp" ? "acp-stdio" : preset?.transport ?? "acp-stdio");
  return { command, args: [...args], transport };
}

async function writeRepositoryTextInYoloMode(
  realRepoRoot: string,
  rawPath: string,
  content: string
): Promise<void> {
  const rel = normalizeCandidateRepoPath(rawPath, realRepoRoot);
  if (!rel) {
    throw new RepositoryPathError(`Write access outside repository is not allowed: ${rawPath}`);
  }
  const destAbs = resolve(realRepoRoot, rel);
  const targetDir = dirname(destAbs);

  // Verify the deepest existing ancestor inside repoRoot is not a symlink escape.
  let probe = targetDir;
  while (true) {
    const realProbe = await realpath(probe).catch(() => null);
    if (realProbe) {
      if (realProbe !== realRepoRoot) {
        relativeRepositoryPath(realRepoRoot, realProbe);
      }
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  await mkdir(targetDir, { recursive: true });
  const realDir = await realpath(targetDir);
  if (realDir !== realRepoRoot) {
    relativeRepositoryPath(realRepoRoot, realDir);
  }
  const safeDest = resolve(realDir, basename(destAbs));
  const existing = await lstat(safeDest).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new RepositoryPathError("Refusing to write through symbolic link");
  }
  await writeFile(safeDest, content, "utf8");
}

async function handleAcpClientRequest(
  method: string,
  params: Data,
  realRepoRoot: string,
  permissionMode: AcpPermissionMode
): Promise<unknown> {
  if (method === "session/request_permission") {
    return selectPermissionOutcome(params, permissionMode);
  }
  if (method === "fs/read_text_file") {
    const rawPath = asString(params.path);
    const rel = normalizeCandidateRepoPath(rawPath, realRepoRoot);
    if (!rel) {
      throw new RepositoryPathError(`Access outside repository is not allowed: ${rawPath}`);
    }
    const { content } = await readRepositoryText(realRepoRoot, rel);
    const startLine = asNumber(params.line);
    const limit = asNumber(params.limit);
    if (!startLine && !limit) {
      return { content };
    }
    const lines = content.split(/\r?\n/);
    const offset = Math.max(0, Math.floor(startLine ?? 1) - 1);
    const sliced = limit && limit > 0 ? lines.slice(offset, offset + Math.floor(limit)) : lines.slice(offset);
    return { content: sliced.join("\n") };
  }
  if (method === "fs/write_text_file") {
    if (permissionMode !== "yolo") {
      throw new RepositoryPathError("Write operations are disabled in ThoughtTour ACP mode");
    }
    await writeRepositoryTextInYoloMode(realRepoRoot, asString(params.path), asString(params.content));
    return {};
  }
  throw new Error(`Unsupported ACP client request method: ${method}`);
}

function findReasoningConfigOption(
  sessionResult: Data,
  effort: ReasoningEffort
): { configId: string; value: string } | undefined {
  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  const preferenceOrder: Record<ReasoningEffort, string[]> = {
    off: ["off", "none", "minimal", "low", "fast"],
    low: ["low", "minimal", "fast", "normal"],
    medium: ["medium", "normal", "balanced", "default", "standard"],
    high: ["high", "deep"],
    xhigh: ["xhigh", "very_high", "max", "high"],
    max: ["max", "xhigh", "very_high", "high"]
  };
  const desired = preferenceOrder[effort] ?? [effort];
  for (const optRaw of configOptions) {
    const opt = asObject(optRaw);
    const id = asString(opt.id);
    const category = asString(opt.category).toLowerCase();
    const isEffortOpt =
      category === "thought_level" ||
      category === "reasoning" ||
      /(?:thought|thinking|reasoning|effort)/i.test(id);
    if (!isEffortOpt || !id) continue;
    const rawChoices = Array.isArray(opt.options) ? opt.options : [];
    const values: string[] = [];
    for (const c of rawChoices) {
      if (typeof c === "string") {
        values.push(c);
      } else {
        const obj = asObject(c);
        const val = asString(obj.value) || asString(obj.id);
        if (val) values.push(val);
      }
    }
    const current = asString(opt.currentValue);
    if (values.length === 0) {
      return current === effort ? undefined : { configId: id, value: effort };
    }
    for (const pref of desired) {
      const matched = values.find((v) => v.toLowerCase() === pref || v.toLowerCase().includes(pref));
      if (matched) {
        return matched === current ? undefined : { configId: id, value: matched };
      }
    }
  }
  return undefined;
}

async function applyAcpSessionConfig(
  client: AcpJsonRpcClient,
  sessionId: string,
  sessionResult: Data,
  model: string | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  const trimmedModel = model?.trim();
  const modelsMeta = asObject(sessionResult.models);
  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  const modelConfigOpt = configOptions.find((opt) => {
    const obj = asObject(opt);
    return obj.category === "model" || obj.id === "model";
  });
  const currentModelId = asString(modelsMeta.currentModelId) || asString(asObject(modelConfigOpt).currentValue);
  if (trimmedModel && trimmedModel !== currentModelId) {
    try {
      await client.request("session/set_model", { sessionId, modelId: trimmedModel }, Math.min(timeoutMs, 15_000), signal);
    } catch {
      const configId = findModelConfigOptionId(sessionResult);
      if (configId) {
        await client.request("session/set_config_option", { sessionId, configId, value: trimmedModel }, Math.min(timeoutMs, 15_000), signal).catch(() => {});
      }
    }
  }
  if (reasoningEffort) {
    const effortOpt = findReasoningConfigOption(sessionResult, reasoningEffort);
    if (effortOpt) {
      await client.request(
        "session/set_config_option",
        { sessionId, configId: effortOpt.configId, value: effortOpt.value },
        Math.min(timeoutMs, 15_000),
        signal
      ).catch(() => {});
    }
  }
}

async function createAcpSessionOnClient(
  client: AcpJsonRpcClient,
  realRepoRoot: string,
  model: string | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ sessionId: string; sessionResult: Data }> {
  const sessionResult = asObject(
    await client.request("session/new", { cwd: realRepoRoot, mcpServers: [] }, timeoutMs, signal)
  );
  const sessionId = asString(sessionResult.sessionId);
  if (!sessionId) {
    throw new Error("ACP session/new response did not include sessionId");
  }
  await applyAcpSessionConfig(client, sessionId, sessionResult, model, reasoningEffort, timeoutMs, signal);
  return { sessionId, sessionResult };
}

async function initializeAcpSession(
  client: AcpJsonRpcClient,
  realRepoRoot: string,
  model: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  permissionMode: AcpPermissionMode = "read-only",
  reasoningEffort?: ReasoningEffort
): Promise<{ sessionId: string; sessionResult: Data }> {
  await client.request(
    "initialize",
    {
      protocolVersion: 1,
      clientInfo: { name: "thought-tour", version: "1.0.0" },
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: permissionMode === "yolo" },
        terminal: false
      }
    },
    timeoutMs,
    signal
  );

  return createAcpSessionOnClient(client, realRepoRoot, model, reasoningEffort, timeoutMs, signal);
}

async function runAcpStdioTask(
  input: AcpTaskOptions,
  graph: CodeGraph,
  realRepoRoot: string,
  command: string,
  args: string[]
): Promise<TourStep[]> {
  const permissionMode = input.permissionMode ?? "read-only";
  const timeoutMs = input.requestTimeoutMs ?? 180_000;
  const startedAt = performance.now();
  const steps: TourStep[] = [];
  const stepBase = input.stepOffset ?? 0;

  let pendingThought = "";
  let pendingAssistant = "";
  let totalThought = "";
  let totalAssistant = "";
  let ttftMs: number | undefined;
  let lastSessionId = "";

  const toolCalls = new Map<string, TrackedToolCall>();
  let emitChain = Promise.resolve();

  const enqueueEmit = (call: TrackedToolCall) => {
    if (call.emitted) return;
    call.emitted = true;
    const reasoningSnapshot = pendingThought.trim();
    const assistantSnapshot = pendingAssistant.trim();
    pendingThought = "";
    pendingAssistant = "";
    emitChain = emitChain.then(async () => {
      const observation = buildToolObservation(call, realRepoRoot, graph, input.redact);
      const step = makeStep(graph, stepBase + steps.length, observation, {
        name: call.name,
        args: call.rawInput,
        reasoning: reasoningSnapshot,
        assistant: assistantSnapshot || undefined
      });
      steps.push(step);
      await input.onStep(step);
    });
  };

  const pool = input.sessionPool;
  const poolKey = input.sessionHandleKey;
  const fingerprint = `${command}\0${args.join("\0")}\0${input.model ?? ""}\0${permissionMode}\0${realRepoRoot}`;
  const pooled = pool && poolKey ? pool.getLive(poolKey, fingerprint) : undefined;
  const keepAliveInPool = Boolean(pool && poolKey);

  const handleNotification = (method: string, params: Data) => {
    if (method !== "session/update") return;
    const update = asObject(params.update);
    const updateKind = asString(update.sessionUpdate);

    if (updateKind === "agent_thought_chunk") {
      const text = extractTextContent(update.content);
      if (text) {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, text);
        pendingThought += safe;
        totalThought += safe;
        input.onDelta?.({ reasoningDelta: safe });
      }
      return;
    }

    if (updateKind === "agent_message_chunk") {
      const text = extractTextContent(update.content);
      if (text) {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, text);
        pendingAssistant += safe;
        totalAssistant += safe;
        input.onDelta?.({ textDelta: safe });
      }
      return;
    }

    if (updateKind === "plan") {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const planText = entries
        .map((e) => {
          const obj = asObject(e);
          const content = asString(obj.content);
          const status = asString(obj.status);
          return content ? `${status ? `[${status}] ` : ""}${content}` : "";
        })
        .filter(Boolean)
        .join("\n");
      if (planText) {
        const safe = redactText(input.redact, `\n[Plan]\n${planText}\n`);
        pendingThought += safe;
        totalThought += safe;
        input.onDelta?.({ reasoningDelta: safe });
      }
      return;
    }

    if (updateKind === "tool_call" || updateKind === "tool_call_update") {
      const id = asString(update.toolCallId) || `tool-${toolCalls.size + 1}`;
      const existing = toolCalls.get(id) ?? {
        id,
        name: asString(update.title) || asString(update.kind) || "acp_tool",
        title: asString(update.title) || "ACP Tool",
        contentText: [],
        diffEdits: [],
        locations: [],
        emitted: false
      };
      if (asString(update.title)) existing.title = asString(update.title);
      if (asString(update.kind)) existing.kind = asString(update.kind);
      if (asString(update.status)) existing.status = asString(update.status);
      if (update.rawInput !== undefined) {
        existing.rawInput = { ...existing.rawInput, ...parseArgs(update.rawInput) };
      }
      if (update.rawOutput !== undefined) {
        existing.rawOutput = update.rawOutput;
        collectDiffEdits(update.rawOutput, existing.diffEdits);
      }
      if (update.content !== undefined) {
        collectDiffEdits(update.content, existing.diffEdits);
        const text = extractTextContent(update.content);
        if (text) existing.contentText.push(text);
      }
      if (Array.isArray(update.locations)) {
        const nextLocs: Array<{ path: string; line?: number }> = [];
        for (const loc of update.locations) {
          const obj = asObject(loc);
          const p = asString(obj.path) || asString(obj.uri);
          if (p) nextLocs.push({ path: p, line: asNumber(obj.line) });
        }
        if (nextLocs.length) existing.locations = nextLocs;
      }
      toolCalls.set(id, existing);

      if (existing.status === "completed" || existing.status === "failed") {
        enqueueEmit(existing);
      }
    }
  };

  let child: Awaited<ReturnType<typeof spawnAcpProcess>>;
  let client: AcpJsonRpcClient;
  let sessionId = pooled?.sessionId ?? "";
  let failedOrAborted = false;

  if (pooled) {
    child = pooled.child;
    client = pooled.client;
    client.setNotificationHandler(handleNotification);
    lastSessionId = sessionId;
  } else {
    child = await spawnAcpProcess(command, args, { cwd: realRepoRoot, env: input.env });
    client = new AcpJsonRpcClient(
      child,
      handleNotification,
      (method, params) => handleAcpClientRequest(method, params, realRepoRoot, permissionMode),
      input.redact
    );
  }

  const abortHandler = () => {
    failedOrAborted = true;
    if (lastSessionId) {
      client.sendNotification("session/cancel", { sessionId: lastSessionId });
    }
    if (pool && poolKey) {
      pool.dispose(poolKey);
    } else {
      terminateProcessTree(child);
    }
  };
  input.signal?.addEventListener("abort", abortHandler, { once: true });

  try {
    const pooledAttachmentSection = pooled ? formatAttachmentsForAcpPrompt(input.attachments, input.redact) : "";
    const promptText = pooled
      ? [input.task, pooledAttachmentSection].filter(Boolean).join("\n\n## Attached Context\n\n")
      : buildActorPrompt(input);
    const acpImages = extractAcpImagesFromAttachments(input.attachments);
    const promptBlocks = buildAcpPromptBlocks(promptText, acpImages);
    if (!pooled) {
      const initialized = await initializeAcpSession(
        client,
        realRepoRoot,
        input.model,
        Math.min(timeoutMs, 30_000),
        input.signal,
        permissionMode
      );
      sessionId = initialized.sessionId;
      lastSessionId = sessionId;
      if (keepAliveInPool && pool && poolKey) {
        pool.set(poolKey, { fingerprint, child, client, sessionId });
      }
    }

    let promptResult: Data;
    try {
      promptResult = asObject(
        await client.request(
          "session/prompt",
          { sessionId, prompt: promptBlocks },
          timeoutMs,
          input.signal
        )
      );
    } catch (error) {
      if (acpImages.length === 0 || input.signal?.aborted) throw error;
      promptResult = asObject(
        await client.request(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: promptText }] },
          timeoutMs,
          input.signal
        )
      );
    }

    for (const call of toolCalls.values()) {
      if (!call.emitted) enqueueEmit(call);
    }
    await emitChain;

    if (!steps.length || pendingThought.trim() || pendingAssistant.trim()) {
      const finalAssistant = (pendingAssistant || totalAssistant).trim();
      const summaryText = finalAssistant || redactText(input.redact, `ACP Agent (${input.agentId ?? command}) 完成分析`);
      const files = extractGraphPathsFromText(summaryText, graph);
      const step = makeStep(
        graph,
        stepBase + steps.length,
        {
          phase: "think",
          actionKind: "summary",
          summary: summaryText.slice(0, 140),
          output: summaryText.slice(0, 8_000),
          files
        },
        {
          name: "acp_summary",
          reasoning: pendingThought.trim(),
          assistant: finalAssistant
        }
      );
      steps.push(step);
      await input.onStep(step);
    }

    const usageObj = asObject(promptResult.usage);
    const promptTokens = asNumber(usageObj.inputTokens ?? usageObj.promptTokens) ?? estimateTokens(promptText);
    const completionTokens = asNumber(usageObj.outputTokens ?? usageObj.completionTokens) ?? estimateTokens(totalAssistant);
    const reasoningTokens = asNumber(usageObj.thoughtTokens ?? usageObj.reasoningTokens) ?? estimateTokens(totalThought);
    const cachedTokens = asNumber(usageObj.cachedReadTokens ?? usageObj.cachedInputTokens) ?? 0;

    input.onTelemetry?.({
      id: randomUUID(),
      role: "actor",
      model: input.model || `${input.agentId ?? "acp"}-default`,
      apiStyle: "acp",
      timestamp: new Date().toISOString(),
      latencyMs: Math.round(performance.now() - startedAt),
      ttftMs,
      promptTokens,
      cachedTokens,
      completionTokens,
      reasoningTokens,
      retries: 0,
      repairAttempts: 0,
      fallbackUsed: false,
      toolCallCount: steps.length,
      status: "ok"
    });

    if (keepAliveInPool && pool && poolKey && !input.signal?.aborted) {
      pool.touch(poolKey);
    }

    return steps;
  } catch (err) {
    failedOrAborted = true;
    throw err;
  } finally {
    input.signal?.removeEventListener("abort", abortHandler);
    if (!keepAliveInPool || failedOrAborted || input.signal?.aborted) {
      if (keepAliveInPool && pool && poolKey) {
        pool.dispose(poolKey);
      } else {
        terminateProcessTree(child);
      }
    }
  }
}

async function runClaudeStreamJsonTask(
  input: AcpTaskOptions,
  graph: CodeGraph,
  realRepoRoot: string,
  command: string,
  baseArgs: string[]
): Promise<TourStep[]> {
  const permissionMode = input.permissionMode ?? "read-only";
  const timeoutMs = input.requestTimeoutMs ?? 180_000;
  const startedAt = performance.now();
  const args = [...baseArgs];
  if (!args.includes("-p") && !args.includes("--print")) args.unshift("-p");
  if (!args.includes("--output-format")) args.push("--output-format", "stream-json");
  if (!args.includes("--verbose")) args.push("--verbose");
  if (!args.includes("--include-partial-messages")) args.push("--include-partial-messages");
  if (permissionMode === "read-only" || permissionMode === "approve-reads") {
    if (!args.includes("--allowedTools") && !args.includes("--allowed-tools")) {
      args.push("--allowedTools", "Read,Grep,Glob,LS");
    }
    if (!args.includes("--disallowedTools") && !args.includes("--disallowed-tools")) {
      args.push("--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit,Bash");
    }
  }
  if (input.model?.trim() && !args.includes("--model")) {
    args.push("--model", input.model.trim());
  }

  const promptText = buildActorPrompt(input);
  const child = await spawnAcpProcess(command, args, { cwd: realRepoRoot, env: input.env });
  const steps: TourStep[] = [];
  const stepBase = input.stepOffset ?? 0;
  const pendingTools = new Map<string, TrackedToolCall>();

  let pendingThought = "";
  let pendingAssistant = "";
  let totalThought = "";
  let totalAssistant = "";
  let streamedThinkingDelta = false;
  let streamedTextDelta = false;
  let ttftMs: number | undefined;
  let stderrTail = "";
  let resultUsage: Data = {};
  let emitChain = Promise.resolve();

  const emitToolCall = (call: TrackedToolCall) => {
    if (call.emitted) return;
    call.emitted = true;
    const reasoningSnapshot = pendingThought.trim();
    const assistantSnapshot = pendingAssistant.trim();
    pendingThought = "";
    pendingAssistant = "";
    emitChain = emitChain.then(async () => {
      const obs = buildToolObservation(call, realRepoRoot, graph, input.redact);
      const step = makeStep(graph, stepBase + steps.length, obs, {
        name: call.name,
        args: call.rawInput,
        reasoning: reasoningSnapshot,
        assistant: assistantSnapshot || undefined
      });
      steps.push(step);
      await input.onStep(step);
    });
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-3_000);
  });

  const timeoutHandle = setTimeout(() => terminateProcessTree(child), timeoutMs);
  timeoutHandle.unref?.();
  const onAbort = () => terminateProcessTree(child);
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Data;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed as Data;
    } catch {
      return;
    }

    const type = asString(event.type);
    if (type === "stream_event") {
      const inner = asObject(event.event);
      if (inner.type === "content_block_delta") {
        const delta = asObject(inner.delta);
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          streamedThinkingDelta = true;
          if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
          const safe = redactText(input.redact, delta.thinking);
          pendingThought += safe;
          totalThought += safe;
          input.onDelta?.({ reasoningDelta: safe });
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          streamedTextDelta = true;
          if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
          const safe = redactText(input.redact, delta.text);
          pendingAssistant += safe;
          totalAssistant += safe;
          input.onDelta?.({ textDelta: safe });
        }
      }
      return;
    }

    if (type === "assistant") {
      const message = asObject(event.message);
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const blockRaw of blocks) {
        const block = asObject(blockRaw);
        if (block.type === "thinking" && typeof block.thinking === "string") {
          if (!streamedThinkingDelta) {
            if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
            const safe = redactText(input.redact, block.thinking);
            pendingThought += safe;
            totalThought += safe;
            input.onDelta?.({ reasoningDelta: safe });
          }
          streamedThinkingDelta = false;
        } else if (block.type === "text" && typeof block.text === "string") {
          if (!streamedTextDelta) {
            if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
            const safe = redactText(input.redact, block.text);
            pendingAssistant += safe;
            totalAssistant += safe;
            input.onDelta?.({ textDelta: safe });
          }
          streamedTextDelta = false;
        } else if (block.type === "tool_use") {
          const id = asString(block.id) || `tool-${pendingTools.size + 1}`;
          const name = asString(block.name) || "claude_tool";
          pendingTools.set(id, {
            id,
            name,
            title: name,
            kind: name,
            rawInput: asObject(block.input),
            contentText: [],
            diffEdits: [],
            locations: [],
            emitted: false
          });
        }
      }
      return;
    }

    if (type === "user") {
      const message = asObject(event.message);
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const blockRaw of blocks) {
        const block = asObject(blockRaw);
        if (block.type === "tool_result") {
          const id = asString(block.tool_use_id);
          const existing = pendingTools.get(id) ?? {
            id,
            name: "claude_tool",
            title: "Claude Tool",
            contentText: [],
            diffEdits: [],
            locations: [],
            emitted: false
          };
          existing.status = block.is_error ? "failed" : "completed";
          existing.rawOutput = block.content;
          emitToolCall(existing);
        }
      }
      return;
    }

    if (type === "result") {
      resultUsage = asObject(event.usage);
      if (typeof event.result === "string" && !totalAssistant.trim()) {
        const safe = redactText(input.redact, event.result);
        totalAssistant = safe;
        pendingAssistant += safe;
        input.onDelta?.({ textDelta: safe });
      }
    }
  });

  child.stdin.write(promptText);
  child.stdin.end();

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    child.on("error", rejectExit);
    child.on("exit", (code) => resolveExit(code));
  }).finally(() => {
    clearTimeout(timeoutHandle);
    input.signal?.removeEventListener("abort", onAbort);
  });

  for (const call of pendingTools.values()) {
    if (!call.emitted) emitToolCall(call);
  }
  await emitChain;

  if (exitCode !== 0 && !steps.length && !totalAssistant.trim()) {
    throw new Error(`Claude CLI exited with ${exitCode}: ${redactText(input.redact, stderrTail.trim())}`);
  }

  if (!steps.length || pendingThought.trim() || pendingAssistant.trim()) {
    const summaryText = (pendingAssistant || totalAssistant).trim() || "Claude CLI 分析完成";
    const step = makeStep(
      graph,
      stepBase + steps.length,
      {
        phase: "think",
        actionKind: "summary",
        summary: summaryText.slice(0, 140),
        output: summaryText.slice(0, 8_000),
        files: extractGraphPathsFromText(summaryText, graph)
      },
      { name: "claude_summary", reasoning: pendingThought.trim(), assistant: totalAssistant.trim() }
    );
    steps.push(step);
    await input.onStep(step);
  }

  input.onTelemetry?.({
    id: randomUUID(),
    role: "actor",
    model: input.model || "claude-cli",
    apiStyle: "acp",
    timestamp: new Date().toISOString(),
    latencyMs: Math.round(performance.now() - startedAt),
    ttftMs,
    promptTokens: asNumber(resultUsage.input_tokens) ?? estimateTokens(promptText),
    cachedTokens: asNumber(resultUsage.cache_read_input_tokens) ?? 0,
    completionTokens: asNumber(resultUsage.output_tokens) ?? estimateTokens(totalAssistant),
    reasoningTokens: asNumber(asObject(resultUsage.output_tokens_details).thinking_tokens) ?? estimateTokens(totalThought),
    retries: 0,
    repairAttempts: 0,
    fallbackUsed: false,
    toolCallCount: steps.length,
    status: exitCode === 0 ? "ok" : "error"
  });

  return steps;
}

async function runCodexExecJsonlTask(
  input: AcpTaskOptions,
  graph: CodeGraph,
  realRepoRoot: string,
  command: string,
  baseArgs: string[]
): Promise<TourStep[]> {
  const permissionMode = input.permissionMode ?? "read-only";
  const timeoutMs = input.requestTimeoutMs ?? 180_000;
  const startedAt = performance.now();
  const args = [...baseArgs];
  if (!args.includes("exec")) args.unshift("exec");
  if (!args.includes("--json")) args.push("--json");
  if (!args.includes("-C") && !args.includes("--cd")) args.push("-C", realRepoRoot);
  if (permissionMode !== "yolo" && !args.includes("-s") && !args.includes("--sandbox")) {
    args.push("-s", "read-only");
  }
  if (input.model?.trim() && !args.includes("-m") && !args.includes("--model")) {
    args.push("-m", input.model.trim());
  }

  const codexImages = extractAcpImagesFromAttachments(input.attachments);
  const { dir: tempImgDir, paths: tempImgPaths } = await writeTempAttachmentImages(codexImages);
  for (const imgPath of tempImgPaths) {
    args.push("-i", imgPath);
  }
  if (!args.includes("-")) args.push("-");

  const promptText = buildActorPrompt(input);
  let child: ReturnType<typeof spawnAcpProcess> extends Promise<infer T> ? T : never;
  const steps: TourStep[] = [];
  const stepBase = input.stepOffset ?? 0;

  let pendingThought = "";
  let pendingAssistant = "";
  let totalThought = "";
  let totalAssistant = "";
  let ttftMs: number | undefined;
  let stderrTail = "";
  let fatalError = "";
  let usageData: Data = {};
  let emitChain = Promise.resolve();
  let exitCode: number | null = null;

  try {
    child = await spawnAcpProcess(command, args, { cwd: realRepoRoot, env: input.env });

  const enqueueStep = (call: TrackedToolCall) => {
    const reasoningSnapshot = pendingThought.trim();
    const assistantSnapshot = pendingAssistant.trim();
    pendingThought = "";
    pendingAssistant = "";
    emitChain = emitChain.then(async () => {
      const obs = buildToolObservation(call, realRepoRoot, graph, input.redact);
      const step = makeStep(graph, stepBase + steps.length, obs, {
        name: call.name,
        args: call.rawInput,
        reasoning: reasoningSnapshot,
        assistant: assistantSnapshot || undefined
      });
      steps.push(step);
      await input.onStep(step);
    });
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-3_000);
  });

  const timeoutHandle = setTimeout(() => terminateProcessTree(child), timeoutMs);
  timeoutHandle.unref?.();
  const onAbort = () => terminateProcessTree(child);
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Data;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed as Data;
    } catch {
      return;
    }

    const type = asString(event.type);
    if (type === "turn.completed") {
      usageData = asObject(event.usage);
      return;
    }
    if (type === "turn.failed") {
      fatalError = redactText(input.redact, asString(asObject(event.error).message) || asString(event.message) || "Codex turn failed");
      return;
    }
    if (type === "error") {
      fatalError = redactText(input.redact, asString(event.message) || "Codex error");
      return;
    }

    if (type === "item.completed" || type === "item.updated") {
      const item = asObject(event.item);
      const itemType = asString(item.type);
      const text = asString(item.text) || extractTextContent(item.content);
      if (itemType === "reasoning" && type === "item.completed" && text) {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, text);
        pendingThought += (pendingThought ? "\n" : "") + safe;
        totalThought += (totalThought ? "\n" : "") + safe;
        input.onDelta?.({ reasoningDelta: safe });
        return;
      }
      if (itemType === "agent_message" && type === "item.completed" && text) {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, text);
        pendingAssistant += (pendingAssistant ? "\n" : "") + safe;
        totalAssistant += (totalAssistant ? "\n" : "") + safe;
        input.onDelta?.({ textDelta: safe });
        return;
      }
      if (type === "item.completed" && itemType === "command_execution") {
        const cmd = asString(item.command);
        const output = asString(item.aggregated_output);
        enqueueStep({
          id: asString(item.id) || `cmd-${steps.length + 1}`,
          name: "codex_command",
          title: cmd || "Codex Command",
          kind: "execute",
          status: item.exit_code === 0 || item.exit_code === undefined ? "completed" : "failed",
          rawInput: cmd ? { command: cmd } : undefined,
          rawOutput: output,
          exitCode: asNumber(item.exit_code),
          contentText: [output].filter(Boolean),
          diffEdits: [],
          locations: [],
          emitted: true
        });
        return;
      }
      if (type === "item.completed" && itemType === "file_change") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const locations = changes
          .map((c) => asString(asObject(c).path))
          .filter(Boolean)
          .map((path) => ({ path }));
        enqueueStep({
          id: asString(item.id) || `file-${steps.length + 1}`,
          name: "codex_file_change",
          title: "File Changes",
          kind: "edit",
          status: "completed",
          rawOutput: changes,
          contentText: [JSON.stringify(changes, null, 2)],
          diffEdits: [],
          locations,
          emitted: true
        });
        return;
      }
      if (type === "item.completed" && itemType === "mcp_tool_call") {
        const toolName = asString(item.tool) || "mcp_tool";
        enqueueStep({
          id: asString(item.id) || `mcp-${steps.length + 1}`,
          name: toolName,
          title: toolName,
          kind: "search",
          status: asString(item.status) === "failed" ? "failed" : "completed",
          rawInput: asObject(item.arguments),
          rawOutput: item.result ?? item.error,
          contentText: [],
          diffEdits: [],
          locations: [],
          emitted: true
        });
        return;
      }
    }

    const msg = asObject(event.msg);
    if (Object.keys(msg).length) {
      const msgType = asString(msg.type);
      if ((msgType === "agent_reasoning_delta" || msgType === "agent_reasoning") && typeof (msg.delta ?? msg.text) === "string") {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, String(msg.delta ?? msg.text));
        pendingThought += safe;
        totalThought += safe;
        input.onDelta?.({ reasoningDelta: safe });
      } else if ((msgType === "agent_message_delta" || msgType === "agent_message") && typeof (msg.delta ?? msg.message) === "string") {
        if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
        const safe = redactText(input.redact, String(msg.delta ?? msg.message));
        pendingAssistant += safe;
        totalAssistant += safe;
        input.onDelta?.({ textDelta: safe });
      }
    }
  });

    child.stdin.write(promptText);
    child.stdin.end();

    exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("exit", (code) => resolveExit(code));
    }).finally(() => {
      clearTimeout(timeoutHandle);
      input.signal?.removeEventListener("abort", onAbort);
    });
  } finally {
    await cleanupTempAttachmentImages(tempImgDir);
  }

  await emitChain;

  if ((exitCode !== 0 || fatalError) && !steps.length && !totalAssistant.trim()) {
    throw new Error(
      fatalError
        ? `Codex CLI failed: ${fatalError}`
        : `Codex CLI exited with ${exitCode}: ${redactText(input.redact, stderrTail.trim())}`
    );
  }

  if (!steps.length || pendingThought.trim() || pendingAssistant.trim()) {
    const summaryText = (pendingAssistant || totalAssistant).trim() || "Codex CLI 分析完成";
    const step = makeStep(
      graph,
      stepBase + steps.length,
      {
        phase: "think",
        actionKind: "summary",
        summary: summaryText.slice(0, 140),
        output: summaryText.slice(0, 8_000),
        files: extractGraphPathsFromText(summaryText, graph)
      },
      { name: "codex_summary", reasoning: pendingThought.trim(), assistant: totalAssistant.trim() }
    );
    steps.push(step);
    await input.onStep(step);
  }

  input.onTelemetry?.({
    id: randomUUID(),
    role: "actor",
    model: input.model || "codex-cli",
    apiStyle: "acp",
    timestamp: new Date().toISOString(),
    latencyMs: Math.round(performance.now() - startedAt),
    ttftMs,
    promptTokens: asNumber(usageData.input_tokens) ?? estimateTokens(promptText),
    cachedTokens: asNumber(usageData.cached_input_tokens) ?? 0,
    completionTokens: asNumber(usageData.output_tokens) ?? estimateTokens(totalAssistant),
    reasoningTokens: asNumber(usageData.reasoning_output_tokens) ?? estimateTokens(totalThought),
    retries: 0,
    repairAttempts: 0,
    fallbackUsed: false,
    toolCallCount: steps.length,
    status: exitCode === 0 ? "ok" : "error"
  });

  return steps;
}

export async function runAcpAgentTask(input: AcpTaskOptions): Promise<TourStep[]> {
  const graph = await taskGraph(input);
  const realRepoRoot = await realpath(input.repoRoot);
  const { command, args, transport } = await resolveAcpCommandConfig(input);

  if (transport === "claude-stream-json") {
    return runClaudeStreamJsonTask(input, graph, realRepoRoot, command, args);
  }
  if (transport === "codex-exec-jsonl") {
    return runCodexExecJsonlTask(input, graph, realRepoRoot, command, args);
  }
  return runAcpStdioTask(input, graph, realRepoRoot, command, args);
}

export async function probeAcpAgentModels(options: AcpProbeModelsOptions): Promise<RemoteModelListResponse> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  try {
    const { command, args, transport } = await resolveAcpCommandConfig(options);
    if (transport === "claude-stream-json" || transport === "codex-exec-jsonl") {
      const providers = await discoverProviders();
      const models: DshModelOption[] = [];
      const seen = new Set<string>();
      for (const provider of providers) {
        const matches = transport === "claude-stream-json"
          ? provider.providerId === "claude-code" || provider.providerId === "anthropic" || provider.sourceKind === "claude-code"
          : provider.providerId === "codex" || provider.providerId.startsWith("codex:") || provider.providerId === "openai" || provider.sourceKind === "codex";
        if (!matches) continue;
        for (const m of provider.models) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          models.push(m);
        }
      }
      return { ok: true, models, endpointUrl: `acp://${command}` };
    }

    const realRepoRoot = await realpath(options.cwd);
    const child = await spawnAcpProcess(command, args, { cwd: realRepoRoot, env: options.env });
    const client = new AcpJsonRpcClient(
      child,
      () => {},
      () => Promise.reject(new Error("Unexpected client request during probe"))
    );
    try {
      const { sessionResult } = await initializeAcpSession(client, realRepoRoot, undefined, timeoutMs);
      const models = parseAcpModelList(sessionResult);
      if (models.length === 0 && options.agentId === "dsh") {
        const providers = await discoverProviders();
        const seen = new Set<string>();
        for (const provider of providers) {
          if (provider.sourceKind !== "dsh") continue;
          for (const m of provider.models) {
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            models.push(m);
          }
        }
      }
      return { ok: true, models, endpointUrl: `acp://${command}` };
    } finally {
      terminateProcessTree(child);
    }
  } catch (error) {
    return {
      ok: false,
      models: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function runAcpTextPrompt(options: AcpTextPromptOptions): Promise<AcpTextPromptResult> {
  const timeoutMs = options.timeoutMs ?? 150_000;
  const startedAt = performance.now();
  const realRepoRoot = await realpath(options.cwd);
  const { command, args, transport } = await resolveAcpCommandConfig(options);
  const { text: promptText, images } = extractPromptAndImagesFromMessages(options.messages);

  if (transport === "claude-stream-json") {
    let text = "";
    let usage = { promptTokens: estimateTokens(promptText), cachedTokens: 0, completionTokens: 0, reasoningTokens: 0 };
    let ttftMs: number | undefined;
    const cliArgs = [...args];
    if (!cliArgs.includes("-p") && !cliArgs.includes("--print")) cliArgs.unshift("-p");
    if (!cliArgs.includes("--output-format")) cliArgs.push("--output-format", "stream-json");
    if (!cliArgs.includes("--verbose")) cliArgs.push("--verbose");
    if (!cliArgs.includes("--include-partial-messages")) cliArgs.push("--include-partial-messages");
    if (!cliArgs.includes("--tools")) cliArgs.push("--tools", "");
    if (options.model?.trim() && !cliArgs.includes("--model")) cliArgs.push("--model", options.model.trim());

    const child = await spawnAcpProcess(command, cliArgs, { cwd: realRepoRoot, env: options.env });
    const timeoutHandle = setTimeout(() => terminateProcessTree(child), timeoutMs);
    timeoutHandle.unref?.();
    const onAbort = () => terminateProcessTree(child);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let streamedText = false;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      try {
        const ev = JSON.parse(line) as Data;
        if (ev.type === "stream_event") {
          const inner = asObject(ev.event);
          const delta = asObject(inner.delta);
          if (inner.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") {
            streamedText = true;
            if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
            const safe = redactText(options.redact, delta.text);
            text += safe;
            options.onDelta?.(safe);
          }
        } else if (ev.type === "assistant") {
          const blocks = Array.isArray(asObject(ev.message).content) ? (asObject(ev.message).content as unknown[]) : [];
          for (const b of blocks) {
            const obj = asObject(b);
            if (obj.type === "text" && typeof obj.text === "string") {
              if (!streamedText) {
                if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
                const safe = redactText(options.redact, obj.text);
                text += safe;
                options.onDelta?.(safe);
              }
              streamedText = false;
            }
          }
        } else if (ev.type === "result") {
          const u = asObject(ev.usage);
          usage = {
            promptTokens: asNumber(u.input_tokens) ?? usage.promptTokens,
            cachedTokens: asNumber(u.cache_read_input_tokens) ?? 0,
            completionTokens: asNumber(u.output_tokens) ?? estimateTokens(text),
            reasoningTokens: asNumber(asObject(u.output_tokens_details).thinking_tokens) ?? 0
          };
          if (typeof ev.result === "string" && !text.trim()) {
            text = redactText(options.redact, ev.result);
            options.onDelta?.(text);
          }
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    child.stdin.write(promptText);
    child.stdin.end();

    await new Promise<void>((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("exit", () => resolveExit());
    }).finally(() => {
      clearTimeout(timeoutHandle);
      options.signal?.removeEventListener("abort", onAbort);
    });

    return {
      text: text.trim() || undefined,
      usage: { ...usage, completionTokens: usage.completionTokens || estimateTokens(text) },
      latencyMs: Math.round(performance.now() - startedAt),
      ttftMs
    };
  }

  if (transport === "codex-exec-jsonl") {
    let text = "";
    let fatalError = "";
    let usage = { promptTokens: estimateTokens(promptText), cachedTokens: 0, completionTokens: 0, reasoningTokens: 0 };
    let ttftMs: number | undefined;
    const cliArgs = [...args];
    if (!cliArgs.includes("exec")) cliArgs.unshift("exec");
    if (!cliArgs.includes("--json")) cliArgs.push("--json");
    if (!cliArgs.includes("-C") && !cliArgs.includes("--cd")) cliArgs.push("-C", realRepoRoot);
    if (!cliArgs.includes("-s") && !cliArgs.includes("--sandbox")) cliArgs.push("-s", "read-only");
    if (!cliArgs.some((a) => a.includes("model_reasoning_effort"))) {
      cliArgs.push("-c", `model_reasoning_effort="${mapCodexReasoningEffort(options.reasoningEffort)}"`);
    }
    if (options.model?.trim() && !cliArgs.includes("-m") && !cliArgs.includes("--model")) cliArgs.push("-m", options.model.trim());
    const { dir: tempImgDir, paths: tempImgPaths } = await writeTempAttachmentImages(images);
    for (const imgPath of tempImgPaths) {
      cliArgs.push("-i", imgPath);
    }
    if (!cliArgs.includes("-")) cliArgs.push("-");

    try {
      const child = await spawnAcpProcess(command, cliArgs, { cwd: realRepoRoot, env: options.env });
      let stderrTail = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-3_000);
      });
      const timeoutHandle = setTimeout(() => terminateProcessTree(child), timeoutMs);
      timeoutHandle.unref?.();
      const onAbort = () => terminateProcessTree(child);
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        try {
          const ev = JSON.parse(line) as Data;
          if (ev.type === "item.completed") {
            const item = asObject(ev.item);
            if (item.type === "agent_message" && typeof item.text === "string") {
              if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
              const safe = redactText(options.redact, item.text);
              text += (text ? "\n" : "") + safe;
              options.onDelta?.(safe);
            }
          } else if (ev.type === "turn.failed") {
            fatalError = redactText(options.redact, asString(asObject(ev.error).message) || asString(ev.message) || "Codex turn failed");
          } else if (ev.type === "error") {
            fatalError = redactText(options.redact, asString(ev.message) || "Codex error");
          } else if (ev.type === "turn.completed") {
            const u = asObject(ev.usage);
            usage = {
              promptTokens: asNumber(u.input_tokens) ?? usage.promptTokens,
              cachedTokens: asNumber(u.cached_input_tokens) ?? 0,
              completionTokens: asNumber(u.output_tokens) ?? estimateTokens(text),
              reasoningTokens: asNumber(u.reasoning_output_tokens) ?? 0
            };
          }
        } catch {
          // Ignore non-JSON lines.
        }
      });

      child.stdin.write(promptText);
      child.stdin.end();

      const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
        child.on("error", rejectExit);
        child.on("exit", (code) => resolveExit(code));
      }).finally(() => {
        clearTimeout(timeoutHandle);
        options.signal?.removeEventListener("abort", onAbort);
      });

      if ((exitCode !== 0 || fatalError) && !text.trim()) {
        throw new Error(
          fatalError
            ? `Codex CLI failed: ${fatalError}`
            : `Codex CLI exited with ${exitCode}: ${redactText(options.redact, stderrTail.trim())}`
        );
      }

      return {
        text: text.trim() || undefined,
        usage: { ...usage, completionTokens: usage.completionTokens || estimateTokens(text) },
        latencyMs: Math.round(performance.now() - startedAt),
        ttftMs
      };
    } finally {
      await cleanupTempAttachmentImages(tempImgDir);
    }
  }

  // Standard ACP JSON-RPC 2.0 text prompt (with optional warm process & session pooling)
  const permissionMode = options.permissionMode ?? "read-only";
  if (options.poolKey) {
    return runPooledAcpTextPrompt({
      poolKey: options.poolKey,
      command,
      args,
      realRepoRoot,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      permissionMode,
      freshSession: Boolean(options.freshSession),
      messages: options.messages,
      promptText,
      images,
      timeoutMs,
      signal: options.signal,
      redact: options.redact,
      env: options.env,
      onDelta: options.onDelta,
      startedAt
    });
  }

  let assistantText = "";
  let thoughtText = "";
  let ttftMs: number | undefined;
  let lastSessionId = "";

  const child = await spawnAcpProcess(command, args, { cwd: realRepoRoot, env: options.env });
  const client = new AcpJsonRpcClient(
    child,
    (method, params) => {
      if (method !== "session/update") return;
      const update = asObject(params.update);
      if (update.sessionUpdate === "agent_thought_chunk") {
        thoughtText += extractTextContent(update.content);
      } else if (update.sessionUpdate === "agent_message_chunk") {
        const chunk = redactText(options.redact, extractTextContent(update.content));
        if (chunk) {
          if (ttftMs === undefined) ttftMs = Math.round(performance.now() - startedAt);
          assistantText += chunk;
          options.onDelta?.(chunk);
        }
      }
    },
    (method, params) => handleAcpClientRequest(method, params, realRepoRoot, permissionMode),
    options.redact
  );

  const onAbort = () => {
    if (lastSessionId) client.sendNotification("session/cancel", { sessionId: lastSessionId });
    terminateProcessTree(child);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const { sessionId } = await initializeAcpSession(
      client,
      realRepoRoot,
      options.model,
      Math.min(timeoutMs, 30_000),
      options.signal,
      permissionMode,
      options.reasoningEffort
    );
    lastSessionId = sessionId;
    const promptBlocks = buildAcpPromptBlocks(promptText, images);
    let promptResult: Data;
    try {
      promptResult = asObject(
        await client.request("session/prompt", { sessionId, prompt: promptBlocks }, timeoutMs, options.signal)
      );
    } catch (error) {
      if (!images.length || options.signal?.aborted) throw error;
      promptResult = asObject(
        await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] }, timeoutMs, options.signal)
      );
    }
    const usageObj = asObject(promptResult.usage);
    const usage = {
      promptTokens: asNumber(usageObj.inputTokens ?? usageObj.promptTokens) ?? estimateTokens(promptText),
      cachedTokens: asNumber(usageObj.cachedReadTokens ?? usageObj.cachedInputTokens) ?? 0,
      completionTokens: asNumber(usageObj.outputTokens ?? usageObj.completionTokens) ?? estimateTokens(assistantText),
      reasoningTokens: asNumber(usageObj.thoughtTokens ?? usageObj.reasoningTokens) ?? estimateTokens(thoughtText)
    };
    return {
      text: assistantText.trim() || undefined,
      usage,
      latencyMs: Math.round(performance.now() - startedAt),
      ttftMs
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    terminateProcessTree(child);
  }
}

interface PooledTextWorker {
  id: string;
  poolKey: string;
  fingerprint: string;
  child: Awaited<ReturnType<typeof spawnAcpProcess>>;
  client: AcpJsonRpcClient;
  sessionId: string;
  turnsInSession: number;
  sessionChars: number;
  lastSystemPrompt?: string;
  busy: boolean;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const TEXT_POOL_IDLE_MS = 120_000;
const TEXT_POOL_MAX_GLOBAL_WORKERS = 8;
const TEXT_POOL_MAX_TURNS_PER_SESSION = 5;
const TEXT_POOL_MAX_SESSION_CHARS = 110_000;
const acpTextWorkers = new Set<PooledTextWorker>();

function destroyPooledTextWorker(worker: PooledTextWorker): void {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }
  acpTextWorkers.delete(worker);
  worker.client.setNotificationHandler(() => {});
  terminateProcessTree(worker.child);
}

function isPooledTextWorkerAlive(worker: PooledTextWorker): boolean {
  return (
    !worker.child.killed &&
    worker.child.exitCode === null &&
    worker.child.signalCode === null &&
    worker.client.isAlive
  );
}

function scheduleTextWorkerIdleEviction(worker: PooledTextWorker): void {
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = setTimeout(() => {
    if (!worker.busy) destroyPooledTextWorker(worker);
  }, TEXT_POOL_IDLE_MS);
  worker.idleTimer.unref?.();
}

function evictOldestIdleTextWorkerIfNeeded(): void {
  if (acpTextWorkers.size < TEXT_POOL_MAX_GLOBAL_WORKERS) return;
  let oldest: PooledTextWorker | undefined;
  for (const w of acpTextWorkers) {
    if (w.busy) continue;
    if (!oldest || w.lastUsedAt < oldest.lastUsedAt) oldest = w;
  }
  if (oldest) destroyPooledTextWorker(oldest);
}

/** Dispose warm pooled ACP narrator workers (optionally filtered by poolKey prefix). */
export function disposeAcpTextPool(poolKeyPrefix?: string): void {
  for (const worker of [...acpTextWorkers]) {
    if (poolKeyPrefix && !worker.poolKey.startsWith(poolKeyPrefix)) continue;
    destroyPooledTextWorker(worker);
  }
}

process.once("exit", () => {
  disposeAcpTextPool();
});

async function runPooledAcpTextPrompt(params: {
  poolKey: string;
  command: string;
  args: string[];
  realRepoRoot: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode: AcpPermissionMode;
  freshSession: boolean;
  messages: AcpTextPromptOptions["messages"];
  promptText: string;
  images: readonly ParsedAcpImage[];
  timeoutMs: number;
  signal?: AbortSignal;
  redact?: (text: string) => string;
  env?: NodeJS.ProcessEnv;
  onDelta?: (textDelta: string) => void;
  startedAt: number;
}): Promise<AcpTextPromptResult> {
  const fingerprint = JSON.stringify([
    params.poolKey,
    params.command,
    params.args,
    params.realRepoRoot,
    params.model ?? "",
    params.reasoningEffort ?? "",
    params.permissionMode
  ]);

  let worker: PooledTextWorker | undefined;
  for (const candidate of [...acpTextWorkers]) {
    if (!isPooledTextWorkerAlive(candidate)) {
      destroyPooledTextWorker(candidate);
      continue;
    }
    if (!candidate.busy && candidate.fingerprint === fingerprint) {
      worker = candidate;
      break;
    }
  }

  let reusedSession = false;
  if (worker) {
    worker.busy = true;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = undefined;
    }
  } else {
    evictOldestIdleTextWorkerIfNeeded();
    const child = await spawnAcpProcess(params.command, params.args, { cwd: params.realRepoRoot, env: params.env });
    const client = new AcpJsonRpcClient(
      child,
      () => {},
      (method, reqParams) => handleAcpClientRequest(method, reqParams, params.realRepoRoot, params.permissionMode),
      params.redact
    );
    try {
      const { sessionId } = await initializeAcpSession(
        client,
        params.realRepoRoot,
        params.model,
        Math.min(params.timeoutMs, 30_000),
        params.signal,
        params.permissionMode,
        params.reasoningEffort
      );
      worker = {
        id: randomUUID(),
        poolKey: params.poolKey,
        fingerprint,
        child,
        client,
        sessionId,
        turnsInSession: 0,
        sessionChars: 0,
        busy: true,
        lastUsedAt: Date.now()
      };
      acpTextWorkers.add(worker);
    } catch (error) {
      terminateProcessTree(child);
      throw error;
    }
  }

  const activeWorker = worker;
  let assistantText = "";
  let thoughtText = "";
  let ttftMs: number | undefined;
  let healthy = false;

  const onAbort = () => {
    if (activeWorker.sessionId) {
      activeWorker.client.sendNotification("session/cancel", { sessionId: activeWorker.sessionId });
    }
    destroyPooledTextWorker(activeWorker);
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const needsRotate =
      params.freshSession ||
      activeWorker.turnsInSession >= TEXT_POOL_MAX_TURNS_PER_SESSION ||
      activeWorker.sessionChars >= TEXT_POOL_MAX_SESSION_CHARS;

    if (needsRotate && activeWorker.turnsInSession > 0) {
      const nextSession = await createAcpSessionOnClient(
        activeWorker.client,
        params.realRepoRoot,
        params.model,
        params.reasoningEffort,
        Math.min(params.timeoutMs, 25_000),
        params.signal
      );
      activeWorker.sessionId = nextSession.sessionId;
      activeWorker.turnsInSession = 0;
      activeWorker.sessionChars = 0;
      activeWorker.lastSystemPrompt = undefined;
    } else if (activeWorker.turnsInSession > 0) {
      reusedSession = true;
    }

    // When reusing a warm session with identical system prompt on a standard 2-message turn,
    // skip resending the bulky system prompt so the provider maximizes prompt cache reuse.
    const firstMsg = params.messages[0];
    const secondMsg = params.messages[1];
    const sysText = firstMsg?.role === "system" && typeof firstMsg.content === "string" ? firstMsg.content : undefined;
    const userText = secondMsg?.role === "user" && typeof secondMsg.content === "string" ? secondMsg.content : undefined;
    const effectivePromptText =
      reusedSession &&
      params.messages.length === 2 &&
      sysText &&
      userText &&
      activeWorker.lastSystemPrompt === sysText &&
      params.images.length === 0
        ? `Follow the exact same system instructions and JSON output schema from your first turn. Treat this as an independent request (do not reuse previous step content). Output strictly one valid JSON object.\n\n[User]\n${userText}`
        : params.promptText;

    activeWorker.client.setNotificationHandler((method, notifParams) => {
      if (method !== "session/update") return;
      const update = asObject(notifParams.update);
      if (update.sessionUpdate === "agent_thought_chunk") {
        thoughtText += extractTextContent(update.content);
      } else if (update.sessionUpdate === "agent_message_chunk") {
        const chunk = redactText(params.redact, extractTextContent(update.content));
        if (chunk) {
          if (ttftMs === undefined) ttftMs = Math.round(performance.now() - params.startedAt);
          assistantText += chunk;
          params.onDelta?.(chunk);
        }
      }
    });

    const promptBlocks = buildAcpPromptBlocks(effectivePromptText, params.images);
    let promptResult: Data;
    try {
      promptResult = asObject(
        await activeWorker.client.request(
          "session/prompt",
          { sessionId: activeWorker.sessionId, prompt: promptBlocks },
          params.timeoutMs,
          params.signal
        )
      );
    } catch (error) {
      if (!params.images.length || params.signal?.aborted) throw error;
      promptResult = asObject(
        await activeWorker.client.request(
          "session/prompt",
          { sessionId: activeWorker.sessionId, prompt: [{ type: "text", text: effectivePromptText }] },
          params.timeoutMs,
          params.signal
        )
      );
    }

    activeWorker.turnsInSession += 1;
    activeWorker.sessionChars += effectivePromptText.length + assistantText.length;
    if (sysText && !activeWorker.lastSystemPrompt) {
      activeWorker.lastSystemPrompt = sysText;
    }
    activeWorker.lastUsedAt = Date.now();
    healthy = isPooledTextWorkerAlive(activeWorker);

    const usageObj = asObject(promptResult.usage);
    const usage = {
      promptTokens: asNumber(usageObj.inputTokens ?? usageObj.promptTokens) ?? estimateTokens(effectivePromptText),
      cachedTokens: asNumber(usageObj.cachedReadTokens ?? usageObj.cachedInputTokens) ?? 0,
      completionTokens: asNumber(usageObj.outputTokens ?? usageObj.completionTokens) ?? estimateTokens(assistantText),
      reasoningTokens: asNumber(usageObj.thoughtTokens ?? usageObj.reasoningTokens) ?? estimateTokens(thoughtText)
    };
    return {
      text: assistantText.trim() || undefined,
      usage,
      latencyMs: Math.round(performance.now() - params.startedAt),
      ttftMs
    };
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    activeWorker.client.setNotificationHandler(() => {});
    activeWorker.busy = false;
    if (healthy && isPooledTextWorkerAlive(activeWorker)) {
      scheduleTextWorkerIdleEviction(activeWorker);
    } else {
      destroyPooledTextWorker(activeWorker);
    }
  }
}
