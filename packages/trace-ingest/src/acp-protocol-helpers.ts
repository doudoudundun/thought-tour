import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeCommandVerification,
  buildStepEditDiffFromFileEdits,
  extractStepEditDiff,
  type AcpPermissionMode,
  type ChatAttachment,
  type CodeGraph,
  type DshModelOption,
  type FocusRange,
  type RawFileTextEdit,
  type SearchHit,
  type StepActionKind,
  type StepPhase
} from "@thought-tour/shared";
import {
  createDiffFileContentResolver,
  diffFocusRange,
  filterCommandFailureLocations,
  filterRepositoryEditDiff,
  normalizeCandidateRepoPath,
  type TaskBase,
  type ToolObservation
} from "./repository-tools.js";
import { first } from "./session-accumulator.js";

export type AcpData = Record<string, unknown>;

export interface TrackedToolCall {
  id: string;
  name: string;
  title: string;
  kind?: string;
  status?: string;
  rawInput?: AcpData;
  rawOutput?: unknown;
  exitCode?: number;
  contentText: string[];
  diffEdits: RawFileTextEdit[];
  locations: Array<{ path: string; line?: number }>;
  emitted: boolean;
}

export interface ParsedAcpImage {
  mimeType: string;
  data: string;
  ext: string;
}

export function asObject(value: unknown): AcpData {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AcpData) : {};
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function redactText(redact: ((text: string) => string) | undefined, text: string): string {
  return redact ? redact(text) : text;
}

export function redactToolArgs(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactToolArgs(item, redact));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactToolArgs(item, redact)]));
  }
  return value;
}

export function extractTextContent(value: unknown): string {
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

export function collectDiffEdits(value: unknown, edits: RawFileTextEdit[]): void {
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

export function extractGraphPathsFromText(text: string, graph: CodeGraph | null | undefined): string[] {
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

export function collectCandidateFiles(
  locations: ReadonlyArray<{ path: string; line?: number }>,
  rawInput: AcpData | undefined,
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

export function classifyToolAction(kind: string | undefined, nameOrTitle: string, hasFiles: boolean): {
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

export function buildToolObservation(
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

export function buildActorPrompt(input: TaskBase): string {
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

export function parseAcpImageDataUrl(url: string): ParsedAcpImage | null {
  const match = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim());
  if (!match) return null;
  const subtype = match[2].toLowerCase();
  return {
    mimeType: match[1].toLowerCase(),
    data: match[3].replace(/\s+/g, ""),
    ext: subtype === "jpeg" ? "jpg" : subtype
  };
}

export function extractAcpImagesFromAttachments(attachments?: readonly ChatAttachment[]): ParsedAcpImage[] {
  const images: ParsedAcpImage[] = [];
  for (const att of attachments ?? []) {
    if (att.kind !== "image" || !att.dataUrl) continue;
    const parsed = parseAcpImageDataUrl(att.dataUrl);
    if (parsed) images.push(parsed);
  }
  return images;
}

export function formatAttachmentsForAcpPrompt(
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

export function buildAcpPromptBlocks(promptText: string, images: readonly ParsedAcpImage[]): AcpData[] {
  return [
    { type: "text", text: promptText },
    ...images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }))
  ];
}

export function formatMessagesPrompt(
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>
): string {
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

export function extractPromptAndImagesFromMessages(
  messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string | ReadonlyArray<Record<string, unknown>> }>
): {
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

export async function writeTempAttachmentImages(images: readonly ParsedAcpImage[]): Promise<{ dir: string; paths: string[] }> {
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

export async function cleanupTempAttachmentImages(dir: string): Promise<void> {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

export function parseAcpModelList(sessionResult: AcpData): DshModelOption[] {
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

export function findModelConfigOptionId(sessionResult: AcpData): string | undefined {
  const configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
  for (const optRaw of configOptions) {
    const opt = asObject(optRaw);
    if (opt.category === "model" || opt.id === "model") {
      return asString(opt.id) || undefined;
    }
  }
  return undefined;
}

export function selectPermissionOutcome(
  params: AcpData,
  mode: AcpPermissionMode
): AcpData {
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
