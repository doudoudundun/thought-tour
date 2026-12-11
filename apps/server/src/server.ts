import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { detectLanguage, scanCodeGraph } from "@thought-tour/code-graph";
import { computeTrajectoryDiff, distillConversationTasks, type NarratorChatInput } from "@thought-tour/narrator";
import {
  CODEX_LOG_NAME, discoverAgentSessions, DSH_LOG_NAME, loadSubagentTrajectory, parseAgentSessionFile, parseExternalConversation, readRepositoryText,
  RepositoryPathError, resolveAllowedAgentSessionPath, runAcpAgentTask, runLocalGuidedTask, runOpenCotTask
} from "@thought-tour/trace-ingest";
import {
  buildSessionOtelTrace,
  classifyStepNoise,
  compactTurnPrompt,
  computeCallHierarchy,
  DEFAULT_WINDOW_ID,
  hasSecretPathSegment,
  isSecretPathSegment,
  pruneNoiseSteps,
  reorderStepsForReading,
  WINDOW_ID_PATTERN,
  type AcpPermissionMode,
  type ActorExecutionOverride,
  type AgentSourceId,
  type ChatAttachment,
  type ChatAttachmentSource,
  type ChatMessage,
  type CodeGraph,
  type FileContentResponse,
  type ImportedConversationMessage,
  type ModelApiStyle,
  type ReasoningEffort,
  type ReviewAnnotationKind,
  type SessionForkOrigin,
  type SubagentRunSummary,
  type TourSession,
  type TourStep,
  type WorkspaceGitDiffScope
} from "@thought-tour/shared";
import { SESSION_ID } from "./session-history.js";
import { validHeaders } from "./config-store.js";
import { buildGitWalkthroughPlan } from "./git-walkthrough.js";
import { checkLatestRelease } from "./release-check.js";
import { validateGitDiffRef, WORKSPACE_GIT_DIFF_SCOPES } from "./session-net-diff.js";
import {
  browseLocalDirectory,
  DirectoryPickerError,
  pickSystemDirectory,
  pickSystemSaveFilePath,
  type PickDirectoryOptions,
  type PickDirectoryResult,
  type PickSaveFileOptions
} from "./directory-picker.js";
import { dataObject, InputError, WorkbenchState, type EffectiveAcpEndpoint, type StateOptions } from "./state.js";
import {
  normalizePathKey,
  sessionAlreadyOpenError,
  WindowManager,
  type WindowManagerOptions,
  type WindowSlot
} from "./window-manager.js";

const DEFAULT_PORT = 4318;

/** Resolves the static web bundle directory across source/ESM and bundled CJS VSIX builds. */
function resolveDefaultWebDist(): string {
  if (process.env.THOUGHT_TOUR_WEB_DIST) return process.env.THOUGHT_TOUR_WEB_DIST;
  const base = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
  const bundled = resolve(base, "../web");
  if (existsSync(resolve(bundled, "index.html"))) return bundled;
  return resolve(base, "../../web/dist");
}

const BODY_LIMIT = 64 * 1024;
const CHAT_BODY_LIMIT = 16 * 1024 * 1024;
const MAX_CHAT_ATTACHMENTS = 8;
const MAX_IMAGE_DATA_URL_BYTES = 6 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT_CHARS = 60_000;
const MAX_STORED_ATTACHMENT_TEXT_CHARS = 1_500;
const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const ATTACHMENT_SOURCES = new Set<ChatAttachmentSource>(["upload", "paste", "drop", "workspace", "left-pane", "vscode"]);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".wasm": "application/wasm"
};

export interface ServerOptions extends WindowManagerOptions {
  port?: number;
  allowedOrigins?: readonly string[];
  repoRoot?: string;
  webDist?: string;
  pickDirectory?: (options: PickDirectoryOptions) => Promise<PickDirectoryResult>;
  pickSaveFile?: (options: PickSaveFileOptions) => Promise<PickDirectoryResult>;
}

export interface ThoughtTourServer {
  server: Server;
  state: WorkbenchState;
  windows: WindowManager;
  port: number;
  url: string;
  close(): Promise<void>;
}

function extractWindowId(req: IncomingMessage, url: URL): string | undefined {
  const header = req.headers["x-thought-tour-window"] ?? req.headers["x-thoughttour-window"];
  if (typeof header === "string" && header.trim()) return header.trim();
  const query = url.searchParams.get("win");
  if (query && query.trim()) return query.trim();
  return undefined;
}

function loopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function wantsForceRefresh(url: URL): boolean {
  const value = url.searchParams.get("refresh");
  return value === "1" || value === "true";
}

function requestAllowed(req: IncomingMessage, port: number, allowedOrigins: ReadonlySet<string>): boolean {
  try {
    const host = req.headers.host;
    if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)
      || !loopback(new URL("http://" + host).hostname)) return false;
    if (req.headers.origin === undefined) return true;
    const origin = new URL(req.headers.origin);
    if (origin.origin !== req.headers.origin || !["http:", "https:"].includes(origin.protocol)) return false;
    const originPort = Number(origin.port || (origin.protocol === "https:" ? 443 : 80));
    return allowedOrigins.has(origin.origin) || (loopback(origin.hostname) && originPort === port);
  } catch { return false; }
}

async function readJson(req: IncomingMessage, limitBytes = BODY_LIMIT): Promise<Record<string, unknown>> {
  if (req.headers["content-type"] && !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"])) {
    req.resume();
    throw new InputError("Expected application/json", 415);
  }
  if (Number(req.headers["content-length"]) > limitBytes) {
    req.resume();
    throw new InputError("Request body too large", 413);
  }
  const buffers: Buffer[] = [];
  let size = 0;
  // Drain oversized bodies while dropping buffered input so the HTTP status can still be returned.
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limitBytes) buffers.push(chunk);
  }
  if (size > limitBytes) throw new InputError("Request body too large", 413);
  try { return dataObject(JSON.parse(Buffer.concat(buffers).toString("utf8"))); }
  catch { throw new InputError("A valid JSON object is required"); }
}

function requiredText(value: unknown, key: string, max = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new InputError("Invalid " + key);
  }
  return value.trim();
}

function optionalInteger(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new InputError(`Invalid ${field}: expected an integer between ${min} and ${max}`);
  }
  return value;
}

function relativeRepositoryPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\\:]/.test(value)) return;
  if (value.split("/").some((part) => !part || part === "." || part === "..") || hasSecretPathSegment(value)) return;
  return value;
}

function sensitiveName(name: string): boolean {
  return isSecretPathSegment(basename(name.trim()));
}

async function parseChatAttachments(
  raw: unknown,
  repoRoot: string,
  redact: (text: string) => string
): Promise<ChatAttachment[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new InputError("Invalid attachments: expected array");
  if (raw.length > MAX_CHAT_ATTACHMENTS) {
    throw new InputError(`Too many attachments (maximum ${MAX_CHAT_ATTACHMENTS})`);
  }
  const attachments: ChatAttachment[] = [];
  for (const entry of raw) {
    const item = dataObject(entry);
    const kind = item.kind;
    if (kind !== "image" && kind !== "file") {
      throw new InputError("Invalid attachment kind");
    }
    const name = requiredText(item.name, "attachment name", 260);
    if (/[\\/\x00-\x1f]/.test(name) || sensitiveName(name)) {
      throw new InputError("Attachment path or filename is not allowed", 403);
    }
    const id = optionalText(item.id, "attachment id", 120) ?? `att-${randomUUID().slice(0, 8)}`;
    const sourceRaw = item.source;
    let source: ChatAttachmentSource | undefined;
    if (sourceRaw !== undefined) {
      if (typeof sourceRaw !== "string" || !ATTACHMENT_SOURCES.has(sourceRaw as ChatAttachmentSource)) {
        throw new InputError("Invalid attachment source");
      }
      source = sourceRaw as ChatAttachmentSource;
    }
    const size = optionalInteger(item.size, "attachment size", 0, 20 * 1024 * 1024);

    let cleanRelPath: string | undefined;
    if (item.relPath !== undefined) {
      cleanRelPath = relativeRepositoryPath(item.relPath);
      if (!cleanRelPath) {
        throw new InputError("File is outside allowed workspace paths", 403);
      }
    }

    if (kind === "image") {
      if (typeof item.dataUrl !== "string" || item.dataUrl.length > MAX_IMAGE_DATA_URL_BYTES) {
        throw new InputError("Invalid or oversized image attachment");
      }
      const match = IMAGE_DATA_URL_RE.exec(item.dataUrl.trim());
      if (!match) {
        throw new InputError("Unsupported image attachment format");
      }
      const mimeType = match[1].toLowerCase();
      const base64Body = match[2].replace(/\s+/g, "");
      const canonicalDataUrl = `data:${mimeType};base64,${base64Body}`;
      attachments.push({
        id,
        kind: "image",
        name,
        mimeType,
        size: size ?? Math.floor((base64Body.length * 3) / 4),
        dataUrl: canonicalDataUrl,
        ...(cleanRelPath ? { relPath: cleanRelPath } : {}),
        ...(source ? { source } : {})
      });
      continue;
    }

    const startLine = optionalInteger(item.startLine, "attachment startLine", 1);
    const endLine = optionalInteger(item.endLine, "attachment endLine", 1);
    if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
      throw new InputError("Invalid attachment line range");
    }

    let rawText: string | undefined;
    if (item.textContent !== undefined) {
      if (typeof item.textContent !== "string" || item.textContent.includes("\0")) {
        throw new InputError("Invalid attachment textContent");
      }
      rawText = item.textContent;
    } else if (cleanRelPath) {
      try {
        const loaded = await readRepositoryText(repoRoot, cleanRelPath);
        const lines = loaded.content.split(/\r?\n/);
        if (startLine !== undefined || endLine !== undefined) {
          const from = Math.max(1, startLine ?? 1);
          const to = Math.min(lines.length, Math.max(from, endLine ?? lines.length));
          rawText = lines.slice(from - 1, to).join("\n");
        } else {
          rawText = loaded.content;
        }
      } catch (error) {
        if (error instanceof RepositoryPathError) {
          throw new InputError("File is outside allowed workspace paths", 403);
        }
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          throw new InputError(`Attached file not found: ${cleanRelPath}`, 404);
        }
        throw new InputError(`Unable to read attached file: ${cleanRelPath}`, 400);
      }
    }

    const redactedInput = rawText !== undefined ? redact(rawText) : undefined;
    const truncatedInput = Math.max(rawText?.length ?? 0, redactedInput?.length ?? 0) > MAX_ATTACHMENT_TEXT_CHARS;
    const redactedText = redactedInput?.slice(0, MAX_ATTACHMENT_TEXT_CHARS);
    const mimeType =
      typeof item.mimeType === "string" && item.mimeType.trim()
        ? item.mimeType.trim().slice(0, 120)
        : "text/plain";
    attachments.push({
      id,
      kind: "file",
      name,
      mimeType,
      size: size ?? (redactedText !== undefined ? Buffer.byteLength(redactedText, "utf8") : 0),
      ...(cleanRelPath ? { relPath: cleanRelPath } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(redactedText !== undefined ? { textContent: redactedText } : {}),
      ...(truncatedInput ? { truncated: true } : {}),
      ...(source ? { source } : {})
    });
  }
  return attachments;
}

function compactAttachmentsForMessage(attachments: readonly ChatAttachment[]): ChatAttachment[] | undefined {
  if (!attachments.length) return undefined;
  return attachments.map((att) => {
    if (att.kind === "image" || !att.textContent || att.textContent.length <= MAX_STORED_ATTACHMENT_TEXT_CHARS) {
      return att;
    }
    return {
      ...att,
      textContent: att.textContent.slice(0, MAX_STORED_ATTACHMENT_TEXT_CHARS),
      truncated: true
    };
  });
}

function summarizeAttachmentsFallbackTask(attachments: readonly ChatAttachment[], channel: "actor" | "narrator"): string {
  const hasImage = attachments.some((a) => a.kind === "image");
  const hasFile = attachments.some((a) => a.kind === "file");
  const target = hasImage && hasFile ? "图片和文件上下文" : hasImage ? "图片" : "文件上下文";
  return channel === "actor"
    ? `请结合我附带的${target}完成代码探索与分析。`
    : `请结合我附带的${target}进行拆解与解答。`;
}

const REASONING_EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);

function optionalText(value: unknown, field: string, max = 4096): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    throw new InputError("Invalid " + field);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new InputError("Invalid " + field);
  return value;
}

function optionalReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !REASONING_EFFORTS.has(value as ReasoningEffort)) {
    throw new InputError("Invalid reasoningEffort");
  }
  return value as ReasoningEffort;
}

function parseActorOverride(raw: unknown): ActorExecutionOverride | undefined {
  if (raw === undefined || raw === null) return undefined;
  const obj = dataObject(raw);
  const source = obj.source;
  if (source !== "acp" && source !== "dsh" && source !== "manual") {
    throw new InputError("Invalid actorOverride source");
  }
  const perm = obj.acpPermissionMode;
  if (perm !== undefined && perm !== "read-only" && perm !== "approve-reads" && perm !== "yolo") {
    throw new InputError("Invalid acpPermissionMode");
  }
  let acpArgs: string[] | undefined;
  if (obj.acpArgs !== undefined) {
    if (!Array.isArray(obj.acpArgs) || obj.acpArgs.length > 32) {
      throw new InputError("Invalid actorOverride acpArgs");
    }
    acpArgs = obj.acpArgs.map((item) => {
      if (typeof item !== "string" || item.length > 512) throw new InputError("Invalid acpArgs entry");
      return item.trim();
    }).filter(Boolean);
  }
  return {
    source,
    acpAgentId: optionalText(obj.acpAgentId, "acpAgentId", 64),
    acpCommand: optionalText(obj.acpCommand, "acpCommand", 512),
    acpArgs,
    acpPermissionMode: perm as AcpPermissionMode | undefined,
    dshProviderId: optionalText(obj.dshProviderId, "dshProviderId", 256),
    model: optionalText(obj.model, "model", 256)
  };
}

function parseImportedMessages(raw: unknown): ImportedConversationMessage[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 40) {
    throw new InputError("Invalid recentMessages");
  }
  const out: ImportedConversationMessage[] = [];
  for (const item of raw.slice(-20)) {
    const obj = dataObject(item);
    const role = obj.role;
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    if (typeof obj.content !== "string" || !obj.content.trim()) continue;
    out.push({
      role,
      content: obj.content.replace(/\0/g, "").slice(0, 6_000),
      ...(typeof obj.reasoning === "string" && obj.reasoning.trim()
        ? { reasoning: obj.reasoning.replace(/\0/g, "").slice(0, 2_000) }
        : {}),
      ...(typeof obj.timestamp === "string" ? { timestamp: obj.timestamp } : {})
    });
  }
  return out;
}

function actorResult(steps: readonly TourStep[]): Pick<ChatMessage, "content" | "reasoning" | "stepRange"> {
  const latest = [...steps].reverse();
  const summary = latest.find((step) => step.actionKind === "summary" && step.assistantText)?.assistantText;
  const plan = latest.find((step) => step.toolName === "propose_edit")?.toolOutputPreview;
  const evidence = steps.slice(-5).map((step) => step.toolSummary).join("\n");
  return {
    content: (summary || plan || evidence || "No exploration steps were recorded.").slice(0, 8_000),
    reasoning: latest.find((step) => step.rawReasoning)?.rawReasoning.slice(0, 4_000),
    stepRange: steps.length ? { from: steps[0].index, to: steps[steps.length - 1].index } : undefined
  };
}

function priorExploration(session: TourSession): string {
  if (!session.steps.length && !session.turns?.length) return "";
  const dossier = session.dossier;
  const subGoals = dossier?.subGoals?.slice(0, 6).map((g) => `[${g.status}] ${g.title}`).join("; ");
  const gaps = dossier?.coverageGaps?.slice(0, 4).map((g) => `${g.area}: ${g.reason}`).join("; ");
  const pivots = dossier?.structuredPivots?.slice(0, 4).map((p) => `#${p.stepIndex + 1} ${p.summary}`).join("; ");
  const turnLines = (session.turns ?? []).slice(-6).map((turn) => {
    const span =
      turn.startStep !== undefined && turn.endStep !== undefined
        ? `#${turn.startStep + 1}–#${turn.endStep + 1}`
        : "";
    return `Turn ${turn.turnIndex}${span ? ` (${span})` : ""}: ${turn.prompt.slice(0, 160)}`;
  });
  return [
    dossier?.goal || session.task,
    dossier?.summary,
    turnLines.length > 1 ? `Previous conversation turns:\n${turnLines.join("\n")}` : "",
    subGoals ? `Sub-goals: ${subGoals}` : "",
    gaps ? `Coverage gaps: ${gaps}` : "",
    pivots ? `Pivots: ${pivots}` : "",
    dossier?.keyFiles.slice(0, 8).map(({ file }) => file).join(", "),
    ...session.steps.slice(-8).map((step) => [
      `Step ${step.index + 1}`,
      step.turnIndex ? `Turn ${step.turnIndex}` : "",
      step.primaryFile,
      (step.narrator.whatFound || step.toolSummary).slice(0, 260)
    ].filter(Boolean).join(" · "))
  ].filter(Boolean).join("\n");
}

async function narratorFile(repoRoot: string, relPath: string, focusLine?: number): Promise<NarratorChatInput["currentFile"]> {
  try {
    const file = await readRepositoryText(repoRoot, relPath);
    const lines = file.content.split(/\r?\n/);
    const focus = Math.min(lines.length, focusLine ?? 1);
    const first = Math.max(1, Math.min(focus - 45, lines.length - 119));
    const last = Math.min(lines.length, first + 119);
    const snippet = lines.slice(first - 1, last).map((line) => line.slice(0, 1000));
    let size = snippet.reduce((total, line) => total + line.length + 1, 0);
    let start = 0;
    let end = snippet.length;
    while (size > 10_000) {
      if (focus - first - start > first + end - 1 - focus) size -= snippet[start++].length + 1;
      else size -= snippet[--end].length + 1;
    }
    return { relPath: file.relPath, startLine: first + start, focusLine: focus, content: snippet.slice(start, end).join("\n") };
  } catch {
    // Dissection can proceed from the trace if the path is unsafe or the file is unavailable.
    return undefined;
  }
}

async function workspace(path: string): Promise<CodeGraph> {
  try { return await scanCodeGraph(path); }
  catch { throw new InputError("Workspace directory is unavailable", 400); }
}

async function isExistingDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() === true;
}

async function resolvePickerInitialDir(requested: unknown, fallback?: string): Promise<string | undefined> {
  const candidate = optionalText(requested, "initialDir");
  if (candidate) {
    if (await isExistingDirectory(candidate)) return candidate;
    const parent = dirname(candidate);
    if (parent && parent !== candidate && await isExistingDirectory(parent)) return parent;
  }
  if (fallback && await isExistingDirectory(fallback)) return fallback;
  return undefined;
}

async function agentSessionPath(
  path: string,
  state: WorkbenchState
): Promise<{ canonical: string; agent: AgentSourceId }> {
  const resolved = await resolveAllowedAgentSessionPath(path, state.agentHomes);
  if (!resolved) throw new InputError("Session log is unavailable", 404);
  return resolved;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

async function subagentLogPath(state: WorkbenchState, session: TourSession, run: SubagentRunSummary): Promise<string> {
  if (typeof run.logPath !== "string" || !isAbsolute(run.logPath)) {
    throw new InputError("Subagent log path is not allowed", 403);
  }
  const canonical = await realpath(run.logPath).catch(() => "");
  if (!canonical) throw new InputError("Subagent log is unavailable", 404);
  const file = await lstat(canonical).catch(() => null);
  const name = basename(canonical);
  const homes = state.agentHomes;
  let root: string | undefined;
  let logNameAllowed = false;
  switch (run.logFormat) {
    case "dsh-session":
      root = homes.dshHome && join(homes.dshHome, "sessions");
      logNameAllowed = DSH_LOG_NAME.test(name);
      break;
    case "claude-subagents":
      root = homes.claudeHome && join(homes.claudeHome, "projects");
      logNameAllowed = /^agent-[a-z0-9_-]+\.jsonl$/i.test(name) && basename(dirname(canonical)) === "subagents";
      break;
    case "codex-rollout":
      root = homes.codexHome && join(homes.codexHome, "sessions");
      logNameAllowed = CODEX_LOG_NAME.test(name);
      break;
  }
  if (!file?.isFile() || file.nlink !== 1 || !logNameAllowed) {
    throw new InputError("Subagent log path is not allowed", 403);
  }
  const allowed = (dir: string) => inside(dir, canonical) && Boolean(relativeRepositoryPath(relative(dir, canonical).split(sep).join("/")));
  const knownRoot = root && await realpath(root).catch(() => "");
  const parent = session.dshLogPath && await realpath(session.dshLogPath).catch(() => "");
  if (parent !== canonical) {
    if (knownRoot && inside(knownRoot, canonical)) {
      if (allowed(knownRoot)) return canonical;
    } else if (parent && !dirname(parent).split(sep).some(sensitiveName)
      && (await lstat(parent).catch(() => null))?.isFile() && allowed(dirname(parent))) {
      return canonical;
    }
  }
  throw new InputError("Subagent log path is not allowed", 403);
}

async function serveWeb(
  pathname: string,
  root: string,
  res: ServerResponse,
  state: WorkbenchState,
  headOnly = false
): Promise<boolean> {
  const canonical = await realpath(root).catch(() => "");
  if (!canonical) return false;
  let urlPath: string;
  try { urlPath = decodeURIComponent(pathname); }
  catch { throw new InputError("Invalid URL path"); }
  if (urlPath.includes("\0") || urlPath.includes("\\")) throw new InputError("Invalid URL path");
  const requested = resolve(canonical, "." + urlPath);
  if (requested !== canonical && !inside(canonical, requested)) throw new InputError("Forbidden path", 403);
  const isAssetRequest = urlPath.startsWith("/assets/") || Boolean(extname(urlPath));
  const candidates = isAssetRequest ? [requested] : [requested, resolve(canonical, "index.html")];
  for (const candidate of candidates) {
    const filePath = await realpath(candidate).catch(() => "");
    if (!filePath || !inside(canonical, filePath) || !(await stat(filePath).catch(() => null))?.isFile()) continue;
    const type = Object.hasOwn(MIME, extname(filePath)) ? MIME[extname(filePath)] : "application/octet-stream";
    const cacheControl =
      basename(filePath) === "index.html" || type.startsWith("text/html")
        ? "no-store"
        : urlPath.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
    const content = headOnly ? undefined : await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff"
    });
    if (headOnly) {
      res.end();
    } else {
      res.end(type.includes("charset") || type === "image/svg+xml" ? state.redact(content!.toString("utf8")) : content);
    }
    return true;
  }
  return false;
}

export async function startServer(options: ServerOptions = {}): Promise<ThoughtTourServer> {
  const allowedOrigins = new Set([
    ...(options.allowedOrigins ?? []),
    ...(process.env.THOUGHT_TOUR_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean)
  ]);
  const instanceId = process.env.THOUGHT_TOUR_INSTANCE_ID;
  let boundPort = 0;
  const webDistDir = options.webDist ?? resolveDefaultWebDist();
  const manager = await WindowManager.create(options);
  const defaultState = manager.defaultState;
  if (options.repoRoot) await defaultState.setGraph(await workspace(options.repoRoot));
  let activePickerAbort: AbortController | null = null;
  let closing = false;

  function writeJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(manager.hub.safe(payload)));
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "Content-Length": body.length
    });
    res.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, payload: unknown) => writeJson(res, status, payload);
    if (!requestAllowed(req, boundPort, allowedOrigins)) return json(403, { error: "Only local requests are allowed" });
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Vary", "Origin");
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (method === "OPTIONS" && path.startsWith("/api/")) {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Thought-Tour-Window, X-ThoughtTour-Window"
      });
      res.end();
      return;
    }
    if ((method === "GET" || method === "HEAD") && !/^\/(?:api|ws)(?:\/|$)/.test(path)) {
      if (await serveWeb(path, webDistDir, res, defaultState, method === "HEAD")) return;
      return json(404, { error: "Not found" });
    }
    if (method === "GET" && path === "/api/health") return json(200, { ok: true, instanceId });
    if (method === "GET" && path === "/api/meta/update") {
      return json(200, await checkLatestRelease({ force: wantsForceRefresh(url) }));
    }
    if (method === "GET" && path === "/api/windows") {
      return json(200, { windows: manager.listWindows(), maxWindows: manager.maxWindows });
    }
    if (method === "POST" && path === "/api/windows") {
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const windowId = optionalText(body.windowId, "windowId", 48);
      const repoRoot = optionalText(body.repoRoot, "repoRoot", 4096);
      const sessionId = optionalText(body.sessionId, "sessionId", 120);
      const reuseRepo = optionalBoolean(body.reuseRepo, "reuseRepo");
      const syncSession = body.sync === undefined ? true : optionalBoolean(body.sync, "sync");
      if (sessionId && !SESSION_ID.test(sessionId)) throw new InputError("Invalid session ID");
      const created = await manager.createWindow({
        windowId,
        repoRoot,
        sessionId,
        reuseRepo,
        syncSession,
        scanWorkspace: workspace
      });
      return json(200, created);
    }
    const windowRoute = /^\/api\/windows\/([^/]+)$/.exec(path);
    if (windowRoute && method === "DELETE") {
      let targetId: string;
      try { targetId = decodeURIComponent(windowRoute[1]); }
      catch { throw new InputError("Invalid window ID"); }
      const windows = await manager.closeWindow(targetId);
      return json(200, { ok: true, windows });
    }

    const slot: WindowSlot = await manager.resolve(extractWindowId(req, url), { createIfMissing: true });
    const state = slot.state;
    if (method === "GET" && path === "/api/state") {
      await Promise.all([state.refreshProviders(wantsForceRefresh(url)), state.refreshSkills()]);
      return json(200, state.snapshot());
    }
    if (method === "GET" && path === "/api/skills") {
      await state.refreshSkills();
      return json(200, { skills: state.skillSummaries() });
    }
    if (method === "GET" && path === "/api/telemetry") {
      return json(200, { telemetry: state.session?.telemetry ?? null });
    }
    if (method === "GET" && path === "/api/session/otel") {
      if (!state.session) throw new InputError("No active session", 404);
      return json(200, buildSessionOtelTrace(state.session));
    }
    if (method === "GET" && path === "/api/memory") {
      const query = optionalText(url.searchParams.get("query") ?? undefined, "query", 512);
      const fileParam = optionalText(url.searchParams.get("file") ?? undefined, "file", 512);
      const focusFiles = fileParam ? fileParam.split(",").map((f) => f.trim()).filter(Boolean) : undefined;
      return json(200, await state.recallRepoMemory(query, focusFiles));
    }
    if (method === "POST" && path === "/api/memory/distill") {
      return json(200, await state.distillActiveSessionMemory());
    }
    const memoryEntry = /^\/api\/memory\/([^/]+)$/.exec(path);
    if (memoryEntry && method === "DELETE") {
      let id: string;
      try { id = decodeURIComponent(memoryEntry[1]); }
      catch { throw new InputError("Invalid memory ID"); }
      if (!/^[a-zA-Z0-9_-]{4,80}$/.test(id)) throw new InputError("Invalid memory ID");
      const deleted = await state.deleteRepoMemory(id);
      if (!deleted) throw new InputError("Memory entry not found", 404);
      return json(200, { ok: true, id });
    }
    if (path === "/api/config") {
      if (method === "POST") {
        const body = await readJson(req);
        await state.update(body.config ?? body);
      } else if (method === "GET") await state.refreshProviders(wantsForceRefresh(url));
      else throw new InputError("Method not allowed", 405);
      return json(200, state.configResponse());
    }
    if (method === "POST" && path === "/api/providers/models") {
      const body = await readJson(req);
      const source = body.source;
      if (source !== "dsh" && source !== "manual" && source !== "acp") {
        throw new InputError("Invalid provider source");
      }
      const dshProviderId = optionalText(body.dshProviderId, "dshProviderId", 256);
      const acpAgentId = optionalText(body.acpAgentId, "acpAgentId", 64);
      const acpCommand = optionalText(body.acpCommand, "acpCommand", 512);
      let acpArgs: string[] | undefined;
      if (body.acpArgs !== undefined) {
        if (!Array.isArray(body.acpArgs) || body.acpArgs.length > 32) {
          throw new InputError("Invalid acpArgs");
        }
        acpArgs = body.acpArgs.map((item) => {
          if (typeof item !== "string" || item.length > 512) throw new InputError("Invalid acpArgs entry");
          return item.trim();
        }).filter(Boolean);
      }
      const baseUrl = optionalText(body.baseUrl, "baseUrl", 2048);
      const apiKey = optionalText(body.apiKey, "apiKey", 4096);
      const rawStyle = optionalText(body.apiStyle, "apiStyle", 64);
      const apiStyle = rawStyle === undefined ? undefined : (rawStyle as ModelApiStyle);
      if (
        apiStyle !== undefined &&
        apiStyle !== "openai-completions" &&
        apiStyle !== "openai-responses" &&
        apiStyle !== "anthropic-messages"
      ) {
        throw new InputError("Invalid API style");
      }
      const roleRaw = optionalText(body.role, "role", 32);
      if (roleRaw !== undefined && roleRaw !== "actor" && roleRaw !== "narrator") {
        throw new InputError("Invalid role");
      }
      return json(
        200,
        await state.fetchProviderModels({
          source,
          dshProviderId,
          acpAgentId,
          acpCommand,
          acpArgs,
          baseUrl,
          apiKey,
          apiStyle,
          headers: body.headers === undefined ? undefined : validHeaders(body.headers) ?? null,
          role: roleRaw
        })
      );
    }
    if (method === "GET" && path === "/api/files") {
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const { searchParams } = url;
      if (searchParams.has("path") || searchParams.has("relPath")) {
        throw new InputError("The file list covers the selected workspace");
      }
      const response = await state.workspaceFiles(graph).catch(() => {
        throw new InputError("Workspace directory is unavailable", 404);
      });
      return json(200, response);
    }
    if (method === "GET" && path === "/api/file") {
      const graph = state.graph;
      const relPath = requiredText(url.searchParams.get("relPath"), "relPath");
      const safeRelPath = relativeRepositoryPath(relPath);
      if (!safeRelPath) throw new InputError("File is outside allowed workspace paths", 403);
      if (!graph) {
        const snap = state.getImportedFileSnapshot(safeRelPath);
        if (snap) {
          const response: FileContentResponse = {
            relPath: safeRelPath,
            absPath: safeRelPath,
            language: detectLanguage(safeRelPath),
            content: snap.content,
            totalLines: snap.totalLines
          };
          return json(200, response);
        }
        throw new InputError("Select a workspace first", 409);
      }
      try {
        await state.refreshProviders();
        const file = await readRepositoryText(graph.repoRoot, relPath);
        const response: FileContentResponse = {
          ...file, language: detectLanguage(file.relPath),
          totalLines: file.content ? file.content.split(/\r?\n/).length : 0
        };
        return json(200, response);
      } catch (error) {
        if (error instanceof RepositoryPathError) throw new InputError("File is outside allowed workspace paths", 403);
        const snap = state.getImportedFileSnapshot(safeRelPath);
        if (snap) {
          const response: FileContentResponse = {
            relPath: safeRelPath,
            absPath: safeRelPath,
            language: detectLanguage(safeRelPath),
            content: snap.content,
            totalLines: snap.totalLines
          };
          return json(200, response);
        }
        throw new InputError("File is unavailable or is not supported text", 404);
      }
    }
    if (method === "GET" && (path === "/api/agent/sessions" || path === "/api/dsh/sessions")) {
      await state.refreshProviders();
      const includeEmpty = url.searchParams.get("includeEmpty") === "true";
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000)) throw new InputError("Invalid limit");
      const rawAgents = url.searchParams.get("agent");
      const allowedAgents = new Set<AgentSourceId>(["dsh", "claude-code", "codex", "gemini-cli"]);
      const agents = rawAgents
        ? rawAgents.split(",").map((item) => item.trim()).filter(Boolean) as AgentSourceId[]
        : undefined;
      if (agents?.some((item) => !allowedAgents.has(item))) throw new InputError("Invalid agent filter");
      return json(200, { sessions: await discoverAgentSessions(state.agentHomes, { agents, includeEmpty, limit }) });
    }
    if (method === "GET" && path === "/api/graph/call-hierarchy") {
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const rawFile = url.searchParams.get("file");
      const file = relativeRepositoryPath(rawFile);
      if (!file) throw new InputError("File is outside allowed workspace paths", 403);
      const symbol = requiredText(url.searchParams.get("symbol"), "symbol", 256);
      const rawDepth = url.searchParams.get("depth");
      const maxDepth = rawDepth === null ? 3 : Number(rawDepth);
      if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 5) {
        throw new InputError("Invalid depth");
      }
      return json(200, computeCallHierarchy(graph, file, symbol, { maxDepth }));
    }
    if (method === "GET" && path === "/api/sessions") {
      return json(200, { sessions: await state.listSavedSessions() });
    }
    if (method === "GET" && path === "/api/sessions/search") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 256);
      const repoRoot = optionalText(url.searchParams.get("repoRoot") ?? undefined, "repoRoot", 4096);
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 20 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new InputError("Invalid limit");
      return json(200, await state.searchSavedSessions(q, { repoRoot, limit }));
    }
    const savedSessionDiff = /^\/api\/sessions\/([^/]+)\/diff$/.exec(path);
    if (savedSessionDiff && method === "GET") {
      let candidateId: string;
      try { candidateId = decodeURIComponent(savedSessionDiff[1]); }
      catch { throw new InputError("Invalid session ID"); }
      if (!SESSION_ID.test(candidateId)) throw new InputError("Invalid session ID");
      const rawCompareTo = url.searchParams.get("compareTo");
      const compareTo = rawCompareTo && rawCompareTo.trim() ? rawCompareTo.trim() : undefined;
      if (compareTo && !SESSION_ID.test(compareTo)) throw new InputError("Invalid compareTo session ID");
      const candidate = await state.loadSessionSnapshot(candidateId);
      if (!candidate) throw new InputError("Saved session not found", 404);
      const baselineId = compareTo || candidate.forkOrigin?.parentSessionId;
      if (!baselineId) throw new InputError("No baseline session to compare against", 400);
      const baseline = await state.loadSessionSnapshot(baselineId);
      if (!baseline) throw new InputError("Baseline session not found", 404);
      return json(200, { diff: computeTrajectoryDiff(baseline, candidate, state.graph) });
    }
    const savedSessionOtel = /^\/api\/sessions\/([^/]+)\/otel$/.exec(path);
    if (savedSessionOtel && method === "GET") {
      let targetId: string;
      try { targetId = decodeURIComponent(savedSessionOtel[1]); }
      catch { throw new InputError("Invalid session ID"); }
      if (!SESSION_ID.test(targetId)) throw new InputError("Invalid session ID");
      const target = await state.loadSessionSnapshot(targetId);
      if (!target) throw new InputError("Saved session not found", 404);
      return json(200, buildSessionOtelTrace(target));
    }
    const savedSession = /^\/api\/sessions\/([^/]+)(\/load)?$/.exec(path);
    if (savedSession && method === "POST" && savedSession[2]) {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
        throw new InputError("An operation is already running", 409);
      }
      slot.workspaceBusy = true;
      try {
        const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
        const body = hasBody ? await readJson(req) : {};
        if (!hasBody) req.resume();
        const sync = body.sync === undefined ? true : optionalBoolean(body.sync, "sync");
        return json(200, await state.loadSavedSession(savedSession[1], { sync }));
      } finally {
        slot.workspaceBusy = false;
      }
    }
    if (savedSession && method === "DELETE" && !savedSession[2]) {
      await state.deleteSavedSession(savedSession[1]);
      return json(200, { ok: true });
    }
    if (method === "POST" && path === "/api/tour/git-diff") {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
        throw new InputError("An operation is already running", 409);
      }
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      slot.workspaceBusy = true;
      try {
        const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
        const body = hasBody ? await readJson(req) : {};
        if (!hasBody) req.resume();
        const rawScope = optionalText(body.scope, "scope", 32) ?? "worktree";
        if (!WORKSPACE_GIT_DIFF_SCOPES.has(rawScope as WorkspaceGitDiffScope)) {
          throw new InputError("Invalid git diff scope");
        }
        const scope = rawScope as WorkspaceGitDiffScope;
        const rawRef = optionalText(body.ref, "ref", 128);
        const ref = scope === "ref" ? validateGitDiffRef(rawRef) ?? undefined : undefined;
        if (scope === "ref" && !ref) throw new InputError("Invalid git diff ref");
        const title = optionalText(body.title, "title", 120);
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 40);
        const diffResp = await state.getWorkspaceGitDiff({ scope, ref });
        if (!diffResp.available || !diffResp.diff?.files.length) {
          throw new InputError(diffResp.reason || "当前 Git 范围内没有可用的代码改动", 409);
        }
        const plan = buildGitWalkthroughPlan(graph, diffResp, { title, maxSteps });
        const session = await state.newSession(
          {
            title: plan.title,
            task: plan.task,
            repoRoot: graph.repoRoot,
            sourceKind: "git-diff",
            status: "completed"
          },
          plan.steps
        );
        state.refreshDossier(session);
        return json(200, { session, summary: plan.summary });
      } finally {
        slot.workspaceBusy = false;
      }
    }
    if (method === "POST" && path === "/api/session/import-html") {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
        throw new InputError("An operation is already running", 409);
      }
      slot.workspaceBusy = true;
      try {
        const body = await readJson(req, CHAT_BODY_LIMIT);
        const html = requiredText(body.html, "html", CHAT_BODY_LIMIT);
        const filename = optionalText(body.filename, "filename", 260);
        await state.refreshProviders();
        const result = await state.importInteractiveHtml(html, { filename });
        return json(200, result);
      } finally {
        slot.workspaceBusy = false;
      }
    }
    if (method === "POST" && path === "/api/export/save-html") {
      if (activePickerAbort) {
        throw new InputError("系统文件对话框已打开，请先在弹窗中完成或取消操作", 409);
      }
      const body = await readJson(req, CHAT_BODY_LIMIT);
      const html = requiredText(body.html, "html", CHAT_BODY_LIMIT);
      const rawFilename = optionalText(body.filename, "filename", 200) ?? "thought-tour-walkthrough.html";
      const safeName = basename(rawFilename).replace(/[\\/:*?"<>|\0]/g, "-") || "thought-tour-walkthrough.html";
      const defaultFilename = /\.html?$/i.test(safeName) ? safeName : `${safeName}.html`;
      const abortController = new AbortController();
      activePickerAbort = abortController;
      req.setTimeout(0);
      res.setTimeout(0);
      const onClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      req.once("aborted", onClose);
      res.once("close", onClose);
      try {
        const picker = options.pickSaveFile ?? pickSystemSaveFilePath;
        const picked = await picker({
          defaultFilename,
          initialDir: state.graph?.repoRoot,
          title: "导出离线交互式 HTML 导览",
          signal: abortController.signal
        });
        if (closing || res.writableEnded) return;
        if (picked.canceled || !picked.path) {
          return json(200, { canceled: true });
        }
        const targetPath = /\.html?$/i.test(picked.path) ? picked.path : `${picked.path}.html`;
        await writeFile(targetPath, html, "utf8");
        return json(200, { savedPath: targetPath, canceled: false });
      } catch (err) {
        if (err instanceof DirectoryPickerError) {
          return json(err.statusCode, { error: err.message, ...(err.code ? { code: err.code } : {}) });
        }
        throw err;
      } finally {
        req.off("aborted", onClose);
        res.off("close", onClose);
        if (activePickerAbort === abortController) activePickerAbort = null;
      }
    }
    if (method === "POST" && path === "/api/session/reviews") {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      const body = await readJson(req);
      const file = relativeRepositoryPath(body.file);
      if (!file) throw new InputError("File is outside allowed workspace paths", 403);
      const startLine = optionalInteger(body.startLine, "startLine", 1);
      const endLine = optionalInteger(body.endLine, "endLine", 1) ?? startLine;
      if (startLine === undefined || endLine === undefined || endLine < startLine) {
        throw new InputError("Invalid review line range");
      }
      const kindRaw = optionalText(body.kind, "kind", 32) ?? "risk";
      if (!["bug", "risk", "question", "suggestion"].includes(kindRaw)) {
        throw new InputError("Invalid review kind");
      }
      const comment = requiredText(body.comment, "comment", 8_000);
      const codeSnippet = optionalText(body.codeSnippet, "codeSnippet", 8_000);
      const stepIndex = optionalInteger(body.stepIndex, "stepIndex", 0, 10_000);
      return json(
        200,
        state.addReviewAnnotation(session, {
          file,
          startLine,
          endLine,
          kind: kindRaw as ReviewAnnotationKind,
          comment,
          codeSnippet,
          stepIndex
        })
      );
    }
    const reviewToggleMatch = /^\/api\/session\/reviews\/([^/]+)\/toggle$/.exec(path);
    if (reviewToggleMatch && method === "POST") {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      let id: string;
      try { id = decodeURIComponent(reviewToggleMatch[1]); }
      catch { throw new InputError("Invalid review ID"); }
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const resolved = body.resolved === undefined ? undefined : optionalBoolean(body.resolved, "resolved");
      return json(200, { reviewAnnotations: state.toggleReviewAnnotation(session, id, resolved) });
    }
    const reviewDeleteMatch = /^\/api\/session\/reviews\/([^/]+)$/.exec(path);
    if (reviewDeleteMatch && method === "DELETE") {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      let id: string;
      try { id = decodeURIComponent(reviewDeleteMatch[1]); }
      catch { throw new InputError("Invalid review ID"); }
      return json(200, { reviewAnnotations: state.deleteReviewAnnotation(session, id) });
    }
    if (method === "GET" && path === "/api/workspace/browse") {
      const dirParam = url.searchParams.get("dir");
      const showHidden = url.searchParams.get("showHidden") === "true";
      try {
        const result = await browseLocalDirectory({
          dir: dirParam ?? undefined,
          fallbackDir: state.graph?.repoRoot,
          showHidden
        });
        return json(200, result);
      } catch (err) {
        if (err instanceof DirectoryPickerError) {
          return json(err.statusCode, { error: err.message });
        }
        throw err;
      }
    }
    if (method === "POST" && path === "/api/workspace/pick") {
      if (activePickerAbort) {
        throw new InputError("系统文件夹选择窗口已打开，请先在弹窗中完成或取消选择", 409);
      }
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const initialDir = await resolvePickerInitialDir(body.initialDir, state.graph?.repoRoot);
      const abortController = new AbortController();
      activePickerAbort = abortController;
      req.setTimeout(0);
      res.setTimeout(0);
      const onClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      req.once("aborted", onClose);
      res.once("close", onClose);
      try {
        const picker = options.pickDirectory ?? pickSystemDirectory;
        const result = await picker({
          initialDir,
          title: "选择本地代码库目录",
          signal: abortController.signal
        });
        if (closing || res.writableEnded) return;
        return json(200, result);
      } catch (err) {
        if (err instanceof DirectoryPickerError) {
          return json(err.statusCode, {
            error: err.message,
            ...(err.code ? { code: err.code } : {})
          });
        }
        throw err;
      } finally {
        req.off("aborted", onClose);
        res.off("close", onClose);
        if (activePickerAbort === abortController) activePickerAbort = null;
      }
    }
    if (method === "POST" && (path === "/api/workspace/scan" || path === "/api/agent/import" || path === "/api/dsh/import")) {
      const body = await readJson(req);
      const isImport = path === "/api/agent/import" || path === "/api/dsh/import";
      const openInNewWindow = isImport ? Boolean(optionalBoolean(body.openInNewWindow, "openInNewWindow")) : false;

      if (!openInNewWindow && (slot.workspaceBusy || slot.startingTask)) {
        throw new InputError("A workspace operation is already in progress", 409);
      }

      if (path === "/api/workspace/scan") {
        slot.workspaceBusy = true;
        try {
          await state.refreshProviders(false);
          const graph = await workspace(requiredText(body.repoRoot, "repoRoot"));
          if (closing) throw new InputError("Server is closing", 503);
          await state.setGraph(graph);
          return json(200, { graph });
        } finally {
          slot.workspaceBusy = false;
        }
      }

      const liveWatch = body.liveWatch === undefined ? true : body.liveWatch;
      if (typeof liveWatch !== "boolean") throw new InputError("Invalid liveWatch");
      const forceNew = optionalBoolean(body.forceNew, "forceNew");
      const override = body.repoRootOverride === undefined || body.repoRootOverride === ""
        ? undefined : requiredText(body.repoRootOverride, "repoRootOverride");

      // Reserve busy synchronously before any await when importing into the current window.
      let reservedCurrentSlot = false;
      if (!openInNewWindow) {
        slot.workspaceBusy = true;
        reservedCurrentSlot = true;
      }

      let targetSlot = slot;
      let createdFreshWindow = false;
      let releaseLogClaim: (() => void) | undefined;
      try {
        const { canonical: logPath, agent } = await agentSessionPath(requiredText(body.logPath, "logPath"), state);
        const logPathKey = normalizePathKey(logPath);

        // Prevent opening the same external log or its saved session in two different windows simultaneously.
        // Only explicit forceNew bypasses the single-owner lock; repoRootOverride still respects ownership.
        if (!forceNew) {
          const logOwner = manager.findLogPathOwner(logPath, openInNewWindow ? undefined : slot.id);
          if (logOwner) {
            throw sessionAlreadyOpenError(logOwner, logOwner.sessionId ?? "");
          }
          const savedList = await state.listSavedSessions();
          const existingSaved = savedList.find(
            (item) => item.dshLogPath && normalizePathKey(item.dshLogPath) === logPathKey
          );
          if (existingSaved?.openInWindowId && (openInNewWindow || existingSaved.openInWindowId !== slot.id)) {
            const owner = manager.findSessionOwner(existingSaved.id);
            if (owner) {
              throw sessionAlreadyOpenError(owner, existingSaved.id);
            }
          }
        }

        if (openInNewWindow) {
          const created = await manager.createWindow();
          const resolvedNew = manager.getSlot(created.window.id);
          if (!resolvedNew) throw new InputError("Failed to create workspace window", 500);
          targetSlot = resolvedNew;
          targetSlot.workspaceBusy = true;
          createdFreshWindow = true;
        }

        const targetState = targetSlot.state;
        if (!forceNew) {
          releaseLogClaim = manager.claimLogPath(logPath, targetSlot.id);
        }
        await targetState.refreshProviders(true);

        // Reuse existing active or saved session for the same logPath by default,
        // preserving already-narrated steps, pinned notes, and dissection chat history.
        if (!forceNew && !override) {
          if (targetState.session?.dshLogPath && normalizePathKey(targetState.session.dshLogPath) === logPathKey) {
            const syncResult = await targetState.syncExternalSessionLog(targetState.session, { startWatch: liveWatch });
            return json(200, {
              session: targetState.session,
              graph: targetState.graph,
              resumed: true,
              windowId: targetSlot.id,
              window: manager.summarize(targetSlot),
              windows: manager.listWindows(),
              ...syncResult
            });
          }
          const savedList = await targetState.listSavedSessions();
          const existingSaved = savedList.find(
            (item) => item.dshLogPath && normalizePathKey(item.dshLogPath) === logPathKey
          );
          if (existingSaved) {
            await targetState.loadSavedSession(existingSaved.id, { sync: false });
            const syncResult = targetState.session
              ? await targetState.syncExternalSessionLog(targetState.session, { startWatch: liveWatch })
              : { syncedCount: 0, filteredCount: 0, watching: false };
            return json(200, {
              session: targetState.session,
              graph: targetState.graph,
              resumed: true,
              windowId: targetSlot.id,
              window: manager.summarize(targetSlot),
              windows: manager.listWindows(),
              ...syncResult
            });
          }
        }

        const initialGraphHint = override
          ? (targetState.graph?.repoRoot === override ? targetState.graph : undefined)
          : targetState.graph;
        let { meta, steps, userPrompts, turns, subagentRuns } = await parseAgentSessionFile(logPath, initialGraphHint, agent)
          .catch(() => { throw new InputError("Could not parse agent session log", 422); });
        const graph = override
          ? (targetState.graph?.repoRoot === override ? targetState.graph : await workspace(override))
          : meta.cwd && isAbsolute(meta.cwd)
            ? (targetState.graph?.repoRoot === meta.cwd ? targetState.graph : await workspace(meta.cwd).catch(() => null))
            : null;
        const importGraph = graph ?? (!meta.cwd ? targetState.graph : null);
        if (importGraph && importGraph !== initialGraphHint && importGraph.repoRoot !== initialGraphHint?.repoRoot) {
          ({ meta, steps, userPrompts, turns, subagentRuns } = await parseAgentSessionFile(logPath, importGraph, agent)
            .catch(() => { throw new InputError("Could not parse agent session log", 422); }));
        }
        if (closing) throw new InputError("Server is closing", 503);
        await targetState.setGraph(importGraph);
        const sourceKind = agent === "dsh"
          ? (liveWatch ? "dsh-live" : "dsh-replay")
          : (liveWatch ? "agent-live" : "agent-replay");
        const prunedImport = pruneNoiseSteps(steps);
        const readingImport = reorderStepsForReading(prunedImport.steps);
        const session = await targetState.newSession({
          title: meta.title, task: userPrompts[0] || meta.title, repoRoot: importGraph?.repoRoot ?? meta.cwd,
          sourceKind, agentSource: agent, status: liveWatch ? "watching" : "completed",
          actorModel: meta.model, dshLogPath: logPath,
          ...(turns?.length ? { turns } : {}),
          ...(subagentRuns?.length ? { subagentRuns } : {}),
          seenRawStepIds: steps.map((s) => s.id),
          ...(prunedImport.removedCount > 0
            ? {
                filteredNoiseCount: prunedImport.removedCount,
                filteredNoiseBreakdown: prunedImport.removedByReason,
                filteredNoiseSteps: prunedImport.removedSteps
              }
            : {})
        }, readingImport.steps, userPrompts);
        targetState.syncExternalActorMessages(session, session.steps, turns);
        if (session.steps.length) {
          targetState.refreshDossier(session);
        }
        if (liveWatch) {
          targetState.attachExternalWatcher(session, logPath, agent, importGraph, steps);
        }
        return json(200, {
          session,
          graph: targetState.graph,
          windowId: targetSlot.id,
          window: manager.summarize(targetSlot),
          windows: manager.listWindows()
        });
      } catch (error) {
        if (createdFreshWindow) {
          await manager.closeWindow(targetSlot.id).catch(() => undefined);
        }
        throw error;
      } finally {
        if (reservedCurrentSlot) slot.workspaceBusy = false;
        if (createdFreshWindow) targetSlot.workspaceBusy = false;
        releaseLogClaim?.();
      }
    }
    function startActorBackgroundRun(params: {
      session: TourSession;
      task: string;
      turnIndex: number;
      turnPrompt?: string;
      graph: CodeGraph;
      endpoint: Awaited<ReturnType<WorkbenchState["endpoint"]>>;
      acpEndpoint?: EffectiveAcpEndpoint | null;
      assistantMessage: ChatMessage;
      maxSteps?: number;
      priorMessages?: Array<{ role: "user" | "assistant"; content: string }>;
      priorExploredSummary?: string;
      forkPrefixSteps?: readonly TourStep[];
      forkGuidance?: string;
      repoMemoryContext?: string;
      attachments?: readonly ChatAttachment[];
    }): void {
      const { session, task, turnIndex, turnPrompt, graph, endpoint, acpEndpoint, assistantMessage } = params;
      const controller = new AbortController();
      state.abort = controller;
      const turnSteps: TourStep[] = [];
      const cleanTurnPrompt = compactTurnPrompt(turnPrompt ?? task, 240) || undefined;
      const input = {
        task,
        repoRoot: graph.repoRoot,
        graph,
        signal: controller.signal,
        maxSteps: params.maxSteps,
        priorMessages: params.priorMessages,
        priorExploredSummary: params.priorExploredSummary,
        stepOffset: session.steps.length,
        ...(params.attachments?.length ? { attachments: params.attachments } : {}),
        ...(params.repoMemoryContext ? { repoMemoryContext: params.repoMemoryContext } : {}),
        ...(params.forkPrefixSteps !== undefined ? { forkPrefixSteps: params.forkPrefixSteps } : {}),
        ...(params.forkGuidance !== undefined ? { forkGuidance: params.forkGuidance } : {}),
        onStep: (rawStep: TourStep) => {
          if (controller.signal.aborted || state.session !== session) return;
          const step: TourStep = {
            ...rawStep,
            turnIndex,
            ...(cleanTurnPrompt ? { turnPrompt: cleanTurnPrompt } : {})
          };
          const noise = classifyStepNoise(step, turnSteps);
          if (noise) {
            state.recordFilteredNoise(session, step, noise);
            return;
          }
          const stored = state.addStep(session, step);
          if (stored) turnSteps.push(stored);
        }
      };
      const run = acpEndpoint
        ? runAcpAgentTask({
          ...input,
          agentId: acpEndpoint.agentId,
          command: acpEndpoint.command,
          args: acpEndpoint.args,
          transport: acpEndpoint.transport,
          model: acpEndpoint.model,
          permissionMode: acpEndpoint.permissionMode,
          sessionPool: state.acpSessionPool,
          sessionHandleKey: session.id,
          redact: state.redact,
          onTelemetry: (entry) => {
            state.recordTelemetry(session, entry);
          },
          onDelta: ({ textDelta, reasoningDelta }) => {
            if (!controller.signal.aborted) {
              state.appendChatDelta(session, "actor", assistantMessage.id, { contentDelta: textDelta, reasoningDelta });
            }
          }
        })
        : endpoint
          ? runOpenCotTask({
            ...input, endpoint, redact: state.redact,
            onTelemetry: (entry) => {
              state.recordTelemetry(session, entry);
            },
            onDelta: ({ textDelta, reasoningDelta }) => {
              if (!controller.signal.aborted) {
                state.appendChatDelta(session, "actor", assistantMessage.id, { contentDelta: textDelta, reasoningDelta });
              }
            }
          })
          : runLocalGuidedTask(input);
      function finish(error?: string) {
        if (closing || state.session !== session) return;
        const result = actorResult(turnSteps);
        if (controller.signal.aborted) error = "Actor turn stopped";
        state.updateChatMessage(session, "actor", assistantMessage.id, {
          ...result, content: error || result.content, status: error ? "error" : "ready"
        });
        if (!controller.signal.aborted) {
          state.setStatus(session, error ? "error" : "completed", error);
          state.refreshDossier(session);
        } else if (session.status === "stopped" && turnSteps.length) state.refreshDossier(session);
      }
      void run.then(() => finish(), (error) => {
        const detail = error instanceof Error ? state.redact(error.message) : "";
        const rawCause = error instanceof Error
          ? (error.cause instanceof Error
              ? error.cause.message
              : typeof error.cause === "object" && error.cause !== null && "code" in error.cause
                ? String((error.cause as { code?: unknown }).code ?? "")
                : "")
          : "";
        const cause = rawCause ? state.redact(rawCause) : "";
        if (detail) console.error("[actor]", cause ? `${detail} (${cause})` : detail);
        const status = /\(HTTP \d{3}\)/.exec(detail)?.[0];
        finish(
          acpEndpoint
            ? `ACP Agent (${acpEndpoint.agentId ?? acpEndpoint.command}) 无法完成任务${detail ? `: ${detail.slice(0, 180)}` : ""}`
            : endpoint
              ? `The actor endpoint could not complete the task${status ? " " + status : ""}`
              : "The local explorer could not complete the task"
        );
      }).finally(() => {
        if (state.abort === controller) state.abort = undefined;
      }).catch(() => undefined);
    }

    if (method === "POST" && path === "/api/conversations/distill") {
      const body = await readJson(req, 8 * 1024 * 1024);
      const fileName = optionalText(body.fileName, "fileName", 256) ?? "conversation.txt";
      const content = requiredText(body.content, "content", 6_000_000);
      const extraInstruction = optionalText(body.extraInstruction, "extraInstruction", 4_000);
      const useLlm = body.useLlm !== false;
      const parsed = parseExternalConversation(content, fileName, state.graph);
      await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
      const llmConfig = useLlm ? await state.narratorConfig() : undefined;
      const plan = await distillConversationTasks(
        {
          parsed,
          graph: state.graph,
          extraInstruction,
          language: state.configResponse().config.narrator.language
        },
        llmConfig
      );
      return json(200, state.safe({ plan }));
    }
    if (method === "POST" && path === "/api/conversations/handoff") {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
        throw new InputError("An operation is already running", 409);
      }
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++slot.taskTicket;
      slot.startingTask = true;
      try {
        const body = await readJson(req, 512 * 1024);
        const prompt = requiredText(body.prompt, "prompt", 32_000);
        const title = optionalText(body.title, "title", 200) ?? (prompt.split(/\r?\n/, 1)[0].slice(0, 120) || "导入对话任务交接");
        const summary = optionalText(body.summary, "summary", 8_000);
        const recentMessages = parseImportedMessages(body.recentMessages);
        const mode = body.mode === undefined ? "auto" : body.mode;
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided" && mode !== "acp-agent") {
          throw new InputError("Invalid task mode");
        }
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 60);
        const actorOverride = parseActorOverride(body.actorOverride);
        const persistAsDefault = optionalBoolean(body.persistAsDefault, "persistAsDefault");
        const continueCurrent = optionalBoolean(body.continueCurrentSession, "continueCurrentSession");

        await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
        if (persistAsDefault && actorOverride) {
          await state.update({
            actor: {
              source: actorOverride.source,
              ...(actorOverride.acpAgentId ? { acpAgentId: actorOverride.acpAgentId } : {}),
              ...(actorOverride.acpCommand !== undefined ? { acpCommand: actorOverride.acpCommand } : {}),
              ...(actorOverride.acpArgs !== undefined ? { acpArgs: actorOverride.acpArgs } : {}),
              ...(actorOverride.acpPermissionMode ? { acpPermissionMode: actorOverride.acpPermissionMode } : {}),
              ...(actorOverride.dshProviderId ? { dshProviderId: actorOverride.dshProviderId } : {}),
              ...(actorOverride.model !== undefined ? { model: actorOverride.model } : {})
            }
          });
        }

        const acpEndpoint = mode === "local-guided" || mode === "open-cot-api"
          ? null
          : actorOverride
            ? state.resolveAcpOverride(actorOverride)
            : state.resolveAcpEndpoint("actor");
        if (mode === "acp-agent" && !acpEndpoint) throw new InputError("Configure an ACP actor agent first", 409);
        const endpoint = mode === "local-guided" || acpEndpoint
          ? null
          : actorOverride
            ? await state.resolveApiOverride(actorOverride)
            : await state.endpoint("actor");
        if (mode === "open-cot-api" && !endpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== slot.taskTicket) throw new InputError("Task start was cancelled", 409);

        const sourceKind = acpEndpoint ? "acp-agent" : endpoint ? "open-cot-api" : "local-guided";
        const actorModel = acpEndpoint
          ? (acpEndpoint.model || `${acpEndpoint.agentId ?? "acp"}:${acpEndpoint.command}`)
          : endpoint?.model;
        const reusableSession = continueCurrent && state.session?.repoRoot === graph.repoRoot ? state.session : null;
        const session = reusableSession ?? await state.newSession({
          title,
          task: prompt,
          repoRoot: graph.repoRoot,
          sourceKind,
          status: "running",
          actorModel
        });
        if (actorOverride) {
          state.setSessionActorOverride(session.id, actorOverride);
        }
        if (closing || ticket !== slot.taskTicket) {
          if (!reusableSession) state.setStatus(session, "stopped");
          throw new InputError("Task start was cancelled", 409);
        }

        const repoMemoryContext = endpoint || acpEndpoint ? await state.promptRepoMemoryContext(prompt) : "";
        if (closing || ticket !== slot.taskTicket) throw new InputError("Task start was cancelled", 409);
        if (reusableSession) state.startActorTurn(session, prompt, sourceKind, actorModel);

        if (summary || recentMessages.length) {
          const briefingParts = [
            summary ? `**已导入外部对话背景**：\n${summary}` : null,
            recentMessages.length ? `已同步最近 ${recentMessages.length} 轮历史消息作为上下文，后续追问将延续同一 Agent 会话继续执行。` : null
          ].filter(Boolean);
          state.appendChatMessage(session, {
            channel: "actor",
            role: "assistant",
            content: briefingParts.join("\n\n"),
            status: "ready",
            model: actorModel
          });
        }

        const turnIndex = state.nextTurnIndex(session);
        const userMessage = state.appendChatMessage(session, { channel: "actor", role: "user", content: prompt });
        const assistantMessage = state.appendChatMessage(session, {
          channel: "actor", role: "assistant", content: "", status: "pending", model: actorModel
        });
        const priorMessages = recentMessages
          .filter((m): m is { role: "user" | "assistant"; content: string } => m.role === "user" || m.role === "assistant")
          .slice(-10);
        const combinedSummary = [reusableSession ? priorExploration(reusableSession) : "", summary]
          .filter(Boolean)
          .join("\n\n") || undefined;

        json(202, { session, userMessage, assistantMessage });
        startActorBackgroundRun({
          session,
          task: prompt,
          turnIndex,
          turnPrompt: title || prompt,
          graph,
          endpoint,
          acpEndpoint,
          assistantMessage,
          maxSteps,
          priorMessages,
          priorExploredSummary: combinedSummary,
          repoMemoryContext
        });
        return;
      } finally {
        slot.startingTask = false;
      }
    }
    if (method === "POST" && (path === "/api/tasks/run" || path === "/api/chat/actor")) {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++slot.taskTicket;
      slot.startingTask = true;
      try {
        const isChat = path === "/api/chat/actor";
        const body = await readJson(req, isChat ? CHAT_BODY_LIMIT : BODY_LIMIT);
        const rawMessage = isChat
          ? (optionalText(body.message, "message", 8_000) ?? "")
          : requiredText(body.task, "task", 12_000);
        const attachments = isChat ? await parseChatAttachments(body.attachments, graph.repoRoot, state.redact) : [];
        if (isChat && !rawMessage && !attachments.length) {
          throw new InputError("Invalid message");
        }
        const task = rawMessage || summarizeAttachmentsFallbackTask(attachments, "actor");
        const storedAttachments = compactAttachmentsForMessage(attachments);
        const reset = !isChat || optionalBoolean(body.reset, "reset");
        const mode = body.mode === undefined ? "auto" : body.mode;
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided" && mode !== "acp-agent") {
          throw new InputError("Invalid task mode");
        }
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 60);
        await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
        const priorSession = !reset && state.session?.repoRoot === graph.repoRoot ? state.session : null;
        const pinnedOverride = priorSession ? state.getSessionActorOverride(priorSession.id) : undefined;
        const acpEndpoint = mode === "local-guided" || mode === "open-cot-api"
          ? null
          : pinnedOverride
            ? state.resolveAcpOverride(pinnedOverride)
            : state.resolveAcpEndpoint("actor");
        if (mode === "acp-agent" && !acpEndpoint) throw new InputError("Configure an ACP actor agent first", 409);
        const endpoint = mode === "local-guided" || acpEndpoint
          ? null
          : pinnedOverride
            ? await state.resolveApiOverride(pinnedOverride)
            : await state.endpoint("actor");
        if (mode === "open-cot-api" && !endpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== slot.taskTicket) throw new InputError("Task start was cancelled", 409);
        const sourceKind = acpEndpoint ? "acp-agent" : endpoint ? "open-cot-api" : "local-guided";
        const actorModel = acpEndpoint
          ? (acpEndpoint.model || `${acpEndpoint.agentId ?? "acp"}:${acpEndpoint.command}`)
          : endpoint?.model;
        const session = priorSession ?? await state.newSession({
          title: (rawMessage || `[附件: ${attachments.map((a) => a.name).join(", ")}]`).split(/\r?\n/, 1)[0].slice(0, 120),
          task, repoRoot: graph.repoRoot,
          sourceKind, status: "running", actorModel
        });
        if (closing || ticket !== slot.taskTicket) {
          if (!priorSession) state.setStatus(session, "stopped");
          throw new InputError("Task start was cancelled", 409);
        }
        const priorMessages = session.actorMessages?.filter(({ status }) => status !== "pending" && status !== "error")
          .slice(-10).map((msg) => ({
            role: msg.role,
            content: msg.attachments?.length
              ? `[附件: ${msg.attachments.map((a) => a.name).join(", ")}]\n${msg.content}`.trim()
              : msg.content
          }));
        const priorExploredSummary = priorExploration(session);
        const repoMemoryContext = endpoint || acpEndpoint ? await state.promptRepoMemoryContext(task) : "";
        if (closing || ticket !== slot.taskTicket) throw new InputError("Task start was cancelled", 409);
        if (priorSession) state.startActorTurn(session, task, sourceKind, actorModel);
        const turnIndex = state.nextTurnIndex(session);
        const userMessage = state.appendChatMessage(session, {
          channel: "actor",
          role: "user",
          content: rawMessage,
          ...(storedAttachments ? { attachments: storedAttachments } : {})
        });
        const assistantMessage = state.appendChatMessage(session, {
          channel: "actor", role: "assistant", content: "", status: "pending", model: actorModel
        });
        json(202, { session, userMessage, assistantMessage });
        startActorBackgroundRun({
          session,
          task,
          turnIndex,
          turnPrompt: rawMessage || task,
          graph,
          endpoint,
          acpEndpoint,
          assistantMessage,
          maxSteps,
          priorMessages,
          priorExploredSummary,
          repoMemoryContext,
          attachments
        });
        return;
      } finally {
        slot.startingTask = false;
      }
    }
    if (method === "POST" && path === "/api/session/fork") {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") throw new InputError("An operation is already running", 409);
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const ticket = ++slot.taskTicket;
      slot.startingTask = true;
      try {
        const body = await readJson(req);
        const sourceSessionId = optionalText(body.sourceSessionId, "sourceSessionId", 120);
        if (sourceSessionId && !SESSION_ID.test(sourceSessionId)) throw new InputError("Invalid sourceSessionId");
        const sourceSession = sourceSessionId
          ? await state.loadSessionSnapshot(sourceSessionId)
          : state.session ? state.safe(structuredClone(state.session)) : null;
        if (!sourceSession) {
          throw new InputError(sourceSessionId ? "Source session not found" : "No active session to fork", sourceSessionId ? 404 : 409);
        }
        if (sourceSession.repoRoot !== graph.repoRoot) {
          throw new InputError("Active workspace does not match source session repository", 409);
        }
        const forkStepIndex = optionalInteger(body.forkStepIndex, "forkStepIndex", 0, sourceSession.steps.length);
        if (forkStepIndex === undefined) throw new InputError("forkStepIndex is required");
        const guidance = optionalText(body.guidance, "guidance", 4_000);
        const mode = body.mode === undefined ? "auto" : body.mode;
        if (mode !== "auto" && mode !== "open-cot-api" && mode !== "local-guided" && mode !== "acp-agent") {
          throw new InputError("Invalid task mode");
        }
        const maxSteps = optionalInteger(body.maxSteps, "maxSteps", 1, 60);
        const actorModelOverride = optionalText(body.actorModel, "actorModel", 200);
        if (actorModelOverride && /[\x00-\x1f]/.test(actorModelOverride)) throw new InputError("Invalid actorModel");
        const reasoningEffortOverride = optionalReasoningEffort(body.reasoningEffort);

        await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
        const baseAcp = mode === "local-guided" || mode === "open-cot-api" ? null : state.resolveAcpEndpoint("actor");
        if (mode === "acp-agent" && !baseAcp) throw new InputError("Configure an ACP actor agent first", 409);
        const baseEndpoint = mode === "local-guided" || baseAcp ? null : await state.endpoint("actor");
        if (mode === "open-cot-api" && !baseEndpoint) throw new InputError("Configure the actor endpoint first", 409);
        if (closing || ticket !== slot.taskTicket) throw new InputError("Task start was cancelled", 409);

        const effectiveAcp = baseAcp
          ? {
              ...baseAcp,
              ...(actorModelOverride ? { model: actorModelOverride } : {})
            }
          : null;
        const effectiveEndpoint = baseEndpoint
          ? {
              ...baseEndpoint,
              ...(actorModelOverride ? { model: actorModelOverride } : {}),
              ...(reasoningEffortOverride ? { reasoningEffort: reasoningEffortOverride } : {})
            }
          : null;
        const sourceKind = effectiveAcp ? "acp-agent" : effectiveEndpoint ? "open-cot-api" : "local-guided";
        const actorModel = effectiveAcp
          ? (effectiveAcp.model || `${effectiveAcp.agentId ?? "acp"}:${effectiveAcp.command}`)
          : effectiveEndpoint?.model;
        const prefixSteps = structuredClone(sourceSession.steps.slice(0, forkStepIndex));
        const forkOrigin: SessionForkOrigin = {
          parentSessionId: sourceSession.id,
          parentTitle: sourceSession.title,
          forkedFromStepIndex: forkStepIndex,
          parentTotalSteps: sourceSession.steps.length,
          ...(guidance ? { guidance } : {}),
          ...(actorModelOverride ? { overrideModel: actorModelOverride } : {}),
          ...(reasoningEffortOverride ? { overrideReasoningEffort: reasoningEffortOverride } : {}),
          createdAt: new Date().toISOString()
        };
        const baseTitle = (sourceSession.title || sourceSession.task || "Untitled").replace(/^Fork #\d+\s*·\s*/, "");
        const title = `Fork #${forkStepIndex + 1} · ${baseTitle}`.slice(0, 120);
        const task = sourceSession.task || sourceSession.title || "Forked exploration";

        const session = await state.newSession({
          title,
          task,
          repoRoot: graph.repoRoot,
          sourceKind,
          status: "running",
          actorModel,
          forkOrigin
        }, prefixSteps);
        if (closing || ticket !== slot.taskTicket) {
          state.setStatus(session, "stopped");
          throw new InputError("Task start was cancelled", 409);
        }

        const userPrompt = guidance
          ? `[Fork #${forkStepIndex + 1}] ${guidance}`
          : `[Fork #${forkStepIndex + 1}] 从第 #${forkStepIndex + 1} 步重跑`;
        const userMessage = state.appendChatMessage(session, { channel: "actor", role: "user", content: userPrompt });
        const assistantMessage = state.appendChatMessage(session, {
          channel: "actor", role: "assistant", content: "", status: "pending", model: actorModel
        });

        json(202, { session, parentSessionId: sourceSession.id, userMessage, assistantMessage });
        startActorBackgroundRun({
          session,
          task,
          turnIndex: state.nextTurnIndex(session),
          turnPrompt: guidance || userPrompt,
          graph,
          endpoint: effectiveEndpoint,
          acpEndpoint: effectiveAcp,
          assistantMessage,
          maxSteps,
          forkPrefixSteps: prefixSteps,
          forkGuidance: guidance
        });
        return;
      } finally {
        slot.startingTask = false;
      }
    }
    if (method === "POST" && path === "/api/session/analyze") {
      const body = await readJson(req);
      await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
      if (slot.workspaceBusy) throw new InputError("A workspace operation is already in progress", 409);
      const skillId = body.skillId === undefined ? undefined : state.validateSkillId(body.skillId);
      const forceLlm = optionalBoolean(body.forceLlm, "forceLlm");
      const session = state.session ?? await state.ensureIdleSession(state.graph?.repoRoot ?? "");
      if (skillId) state.selectSkill(session, skillId);
      await state.analyzeSession(session, forceLlm);
      if (state.session !== session) throw new InputError("Session changed during analysis", 409);
      return json(200, { dossier: session.dossier ?? null, activeSkillId: session.activeSkillId });
    }
    if (method === "GET" && path === "/api/workspace/git-diff") {
      const rawScope = url.searchParams.get("scope")?.trim() || "worktree";
      if (!WORKSPACE_GIT_DIFF_SCOPES.has(rawScope as WorkspaceGitDiffScope)) {
        throw new InputError("Invalid git diff scope", 400);
      }
      const scope = rawScope as WorkspaceGitDiffScope;
      const rawRef = url.searchParams.get("ref") ?? undefined;
      let ref: string | undefined;
      if (scope === "ref") {
        const validated = validateGitDiffRef(rawRef);
        if (!validated) throw new InputError("Invalid git ref", 400);
        ref = validated;
      }
      return json(200, await state.getWorkspaceGitDiff({ scope, ref }));
    }
    if (method === "GET" && path === "/api/session/net-diff") {
      return json(200, await state.getSessionNetDiff());
    }
    const subagentRoute = method === "GET" ? /^\/api\/session\/subagent\/([^/]+)$/.exec(path) : null;
    if (subagentRoute) {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      let runId: string;
      try {
        runId = decodeURIComponent(subagentRoute[1]);
      } catch {
        throw new InputError("Invalid subagent run ID", 400);
      }
      const run = session.subagentRuns?.find((entry) => entry.id === runId);
      if (!run) throw new InputError("Subagent run not found", 404);
      const logPath = run.logPath === undefined ? undefined : await subagentLogPath(state, session, run);
      const result = await loadSubagentTrajectory({ ...run, logPath }, state.graph)
        .catch(() => { throw new InputError("Could not parse subagent session log", 422); });
      return json(200, result);
    }
    if (method === "GET" && path === "/api/session/audit") {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      return json(200, {
        sessionId: session.id,
        stepCount: session.steps.length,
        llmCount: session.steps.filter((s) => s.narrator.source === "llm").length,
        dossierSource: session.dossier?.source ?? null,
        audit: state.auditCurrentSession(session)
      });
    }
    if (method === "POST" && path === "/api/dossier/refresh") {
      await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      state.refreshDossier(session, { force: true });
      return json(200, { dossier: session.dossier ?? null });
    }
    if (method === "POST" && path === "/api/chat/narrator") {
      const body = await readJson(req, CHAT_BODY_LIMIT);
      await Promise.all([state.refreshProviders(true), state.refreshSkills()]);
      if (slot.workspaceBusy) throw new InputError("A workspace operation is already in progress", 409);
      const rawMessage = optionalText(body.message, "message", 8_000) ?? "";
      const skillId = body.skillId === undefined ? undefined : state.validateSkillId(body.skillId);
      const stepIndex = optionalInteger(body.stepIndex, "stepIndex", -1);
      const focusLine = optionalInteger(body.focusLine, "focusLine", 1);
      const relPath = body.relPath === undefined ? undefined : requiredText(body.relPath, "relPath");
      const graph = state.graph;
      if (!graph) throw new InputError("Select a workspace first", 409);
      const attachments = await parseChatAttachments(body.attachments, graph.repoRoot, state.redact);
      if (!rawMessage && !attachments.length) {
        throw new InputError("Invalid message");
      }
      const question = rawMessage || summarizeAttachmentsFallbackTask(attachments, "narrator");
      const storedAttachments = compactAttachmentsForMessage(attachments);
      const current = state.session?.repoRoot === graph.repoRoot ? state.session : undefined;
      const idleStep = stepIndex === 0 && !current?.steps.length;
      if (stepIndex !== undefined && stepIndex >= 0 && !idleStep && !current?.steps[stepIndex]) {
        throw new InputError("Step not found", 404);
      }
      const session = current ?? await state.ensureIdleSession(graph.repoRoot);
      if (skillId) state.selectSkill(session, skillId);
      const activeStep = session.steps[stepIndex ?? session.activeStepIndex];
      const skill = state.skill(session.activeSkillId);
      const dossier = session.dossier ?? state.analyzeInstant(session);
      const contextPath = relPath ?? activeStep?.primaryFile;
      const signal = state.narratorChatAbort.signal;
      const history = session.narratorMessages?.slice();
      const messageContext = { skillId: skill.id, contextStepIndex: activeStep?.index, contextFile: contextPath };
      const userMessage = state.appendChatMessage(session, {
        ...messageContext,
        channel: "narrator",
        role: "user",
        content: rawMessage,
        ...(storedAttachments ? { attachments: storedAttachments } : {})
      });
      const pending = state.appendChatMessage(session, { ...messageContext, channel: "narrator", role: "assistant", content: "", status: "pending" });
      const [config, currentFile] = await Promise.all([
        state.narratorConfig(session, undefined, "chat"),
        contextPath
          ? narratorFile(
              graph.repoRoot,
              contextPath,
              focusLine ?? (contextPath === activeStep?.primaryFile ? activeStep?.focusRange?.startLine : undefined)
            )
          : undefined
      ]);
      if (signal.aborted || state.session !== session) throw new InputError("Session changed during chat", 409);
      const context = state.safe({
        question,
        skill,
        dossier,
        activeStep,
        currentFile,
        history,
        recentSteps: session.steps.slice(-8),
        allSteps: session.steps
      });
      const reply = await state.narrator.chat({
        ...context,
        ...(attachments.length ? { attachments } : {}),
        graph,
        readFileLines: async (fileRelPath, startLine, endLine) => {
          try {
            const loaded = await readRepositoryText(graph.repoRoot, fileRelPath);
            const lines = loaded.content.split(/\r?\n/);
            const from = Math.max(1, Math.trunc(startLine));
            const to = Math.min(lines.length, Math.max(from, Math.trunc(endLine)));
            const body = lines
              .slice(from - 1, to)
              .map((line, i) => `${from + i}: ${line.slice(0, 500)}`)
              .join("\n");
            return state.redact(body);
          } catch {
            return null;
          }
        },
        onToolTrace: (trace) => {
          if (!signal.aborted) {
            state.appendChatToolTrace(session, "narrator", pending.id, state.safe(trace));
          }
        },
        onDelta: (delta) => {
          if (!signal.aborted) state.appendChatDelta(session, "narrator", pending.id, { contentDelta: delta });
        }
      }, config, signal);
      if (signal.aborted || state.session !== session) throw new InputError("Session changed during chat", 409);
      const assistantMessage = state.updateChatMessage(session, "narrator", pending.id, {
        content: reply.content,
        model: reply.model,
        toolTraces: reply.toolTraces,
        grounding: reply.grounding,
        status: "ready"
      });
      return json(200, { session, userMessage, assistantMessage });
    }
    if (method === "POST" && path === "/api/tasks/stop") {
      ++slot.taskTicket;
      state.stop();
      return json(200, { session: state.session });
    }
    if (method === "POST" && path === "/api/session/sync") {
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      if (!session.dshLogPath) throw new InputError("Current session is not linked to an external log file", 400);
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || Boolean(req.headers["transfer-encoding"]);
      const body = hasBody ? await readJson(req) : {};
      if (!hasBody) req.resume();
      const action = optionalText(body.action, "action", 32) ?? "watch";
      if (action !== "sync" && action !== "watch" && action !== "pause") {
        throw new InputError("Invalid sync action");
      }
      if (action === "pause") {
        state.pauseExternalWatch(session);
        return json(200, { session, syncedCount: 0, filteredCount: 0, watching: false });
      }
      const result = await state.syncExternalSessionLog(session, { startWatch: action === "watch" });
      return json(200, { session, ...result });
    }
    if (method === "POST" && path === "/api/session/reorder-reading") {
      if (slot.workspaceBusy || slot.startingTask || state.session?.status === "running") {
        throw new InputError("An operation is already running", 409);
      }
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      req.resume();
      await state.refreshProviders(true);
      const result = await state.reorderSessionForReading(session);
      return json(200, result);
    }
    if (method === "POST" && path === "/api/session/clear") {
      if (slot.workspaceBusy || slot.startingTask) throw new InputError("An operation is already in progress", 409);
      slot.workspaceBusy = true;
      try {
        await state.clearSession();
        return json(200, { ok: true, session: null });
      } finally {
        slot.workspaceBusy = false;
      }
    }
    if (method === "POST" && path === "/api/steps/narrate-batch") {
      const body = await readJson(req);
      await state.refreshProviders(true);
      const session = state.session;
      if (!session) throw new InputError("No active session", 404);
      const indices: number[] = [];
      if (body.stepIndices !== undefined) {
        if (!Array.isArray(body.stepIndices)) throw new InputError("Invalid stepIndices");
        if (body.stepIndices.length > 500) throw new InputError("Too many stepIndices");
        body.stepIndices.forEach((value, position) => {
          if (value === undefined) throw new InputError(`Invalid stepIndices[${position}]`);
          indices.push(optionalInteger(value, `stepIndices[${position}]`, 0)!);
        });
      }
      const startStep = optionalInteger(body.startStep, "startStep", 0);
      const endStep = optionalInteger(body.endStep, "endStep", 0);
      if (startStep !== undefined && endStep !== undefined && endStep < startStep) {
        throw new InputError("endStep must be greater than or equal to startStep");
      }
      if (startStep !== undefined || endStep !== undefined) {
        const start = startStep ?? 0;
        const end = Math.min(endStep ?? session.steps.length - 1, session.steps.length - 1);
        for (let index = start; index <= end; index++) indices.push(index);
      }
      if (optionalBoolean(body.allMissing, "allMissing")) {
        for (const step of session.steps) {
          if (step.narrator.source === "heuristic") indices.push(step.index);
        }
      }
      const queued = state.queueNarrationBatch(session, indices);
      return json(200, { queued, totalQueued: queued.length });
    }
    const noteStep = /^\/api\/steps\/(\d+)\/notes$/.exec(path);
    if (method === "POST" && noteStep) {
      const body = await readJson(req);
      const session = state.session;
      if (!session) throw new InputError("Step not found", 404);
      const stepIndex = Number(noteStep[1]);
      const { note, pinnedNotes } = state.pinStepNote(session, stepIndex, body as {
        content: string;
        question?: string;
        sourceMessageId?: string;
      });
      return json(200, { stepIndex, note, pinnedNotes });
    }
    const note = /^\/api\/steps\/(\d+)\/notes\/([^/]+)$/.exec(path);
    if (method === "DELETE" && note) {
      const session = state.session;
      if (!session) throw new InputError("Step not found", 404);
      const stepIndex = Number(note[1]);
      const pinnedNotes = state.unpinStepNote(session, stepIndex, note[2]);
      return json(200, { stepIndex, pinnedNotes });
    }
    const step = /^\/api\/steps\/(\d+)\/(select|narrate)$/.exec(path);
    if (method === "POST" && step) {
      const index = Number(step[1]);
      const session = state.session;
      if (!session || !session.steps[index]) throw new InputError("Step not found", 404);
      if (step[2] === "select") {
        state.select(index);
        return json(200, { activeStepIndex: session.activeStepIndex, liveFollow: session.liveFollow });
      }
      await state.refreshProviders(true);
      await state.narrate(session, index);
      return json(200, { stepIndex: index, narrator: session.steps[index].narrator });
    }
    json(404, { error: "Not found" });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      const status = error instanceof InputError ? error.status : 500;
      const message = error instanceof InputError ? error.message : "Internal server error";
      const payload = error instanceof InputError && error.details
        ? { error: message, ...error.details }
        : { error: message };
      writeJson(res, status, payload);
    });
  });
  server.requestTimeout = 120_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  server.on("upgrade", (req, socket, head) => {
    let wsUrl: URL;
    try {
      wsUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const rawWin = wsUrl.searchParams.get("win")?.trim();
    const validWin = !rawWin || WINDOW_ID_PATTERN.test(rawWin);
    if (closing || wsUrl.pathname !== "/ws" || !requestAllowed(req, boundPort, allowedOrigins) || !validWin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => wss.emit("connection", client, req));
  });
  wss.on("connection", (socket, req) => {
    const wsUrl = new URL(req.url ?? "/ws", "http://127.0.0.1");
    const winId = wsUrl.searchParams.get("win")?.trim() || DEFAULT_WINDOW_ID;

    if (manager.isRecentlyClosed(winId)) {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({
          type: "window.closed",
          windowId: winId,
          fallbackWindowId: DEFAULT_WINDOW_ID
        }));
      }
      socket.close(4100, "Window closed");
      return;
    }

    let boundSlot: WindowSlot | undefined = manager.getSlot(winId);
    let closedEarly = false;
    const queuedMessages: string[] = [];

    const handleCommand = (slot: WindowSlot, rawText: string) => {
      try {
        const command = dataObject(JSON.parse(rawText));
        const state = slot.state;
        const session = state.session;
        switch (command.type) {
          case "client.hello":
            if (command.role === "web" || command.role === "vscode") state.setClientRole(socket, command.role);
            break;
          case "nav.select":
            if (typeof command.stepIndex === "number") state.select(command.stepIndex);
            break;
          case "nav.next":
          case "nav.prev":
            if (session?.steps.length) {
              const direction = command.type === "nav.next" ? 1 : -1;
              state.select(Math.min(session.steps.length - 1, Math.max(0, session.activeStepIndex + direction)));
            }
            break;
          case "nav.liveFollow":
            if (typeof command.liveFollow === "boolean") state.follow(command.liveFollow);
            break;
          case "editor.focus": {
            const relPath = relativeRepositoryPath(command.relPath);
            if (!relPath) break;
            const startLine = optionalInteger(command.startLine, "startLine", 1);
            const endLine = optionalInteger(command.endLine, "endLine", 1);
            if (startLine !== undefined && endLine !== undefined && endLine < startLine) break;
            state.broadcast({ type: "editor.focus", relPath, startLine, endLine });
            break;
          }
        }
      } catch {
        // Ignore malformed commands.
      }
    };

    const attachSlot = (slot: WindowSlot) => {
      if (closedEarly || closing || socket.readyState !== socket.OPEN) return;
      boundSlot = slot;
      slot.lastActivityAt = Date.now();
      slot.state.clients.set(socket, null);
      slot.state.send(socket, slot.state.sessionEvent());
      slot.state.send(socket, { type: "windows.updated", windows: manager.listWindows() });
      manager.notifyWindowsChanged();
      while (queuedMessages.length > 0) {
        const next = queuedMessages.shift();
        if (next !== undefined) handleCommand(slot, next);
      }
    };

    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      closedEarly = true;
      if (boundSlot) {
        boundSlot.state.clients.delete(socket);
        boundSlot.state.broadcast({ type: "clients.status", clients: boundSlot.state.clientsStatus });
        manager.notifyWindowsChanged();
      }
    });
    socket.on("message", (raw, binary) => {
      if (binary) return;
      const text = raw.toString();
      if (boundSlot) {
        handleCommand(boundSlot, text);
      } else if (queuedMessages.length < 16) {
        queuedMessages.push(text);
      }
    });

    if (boundSlot) {
      attachSlot(boundSlot);
    } else {
      void manager.resolve(winId, { createIfMissing: true })
        .then((slot) => attachSlot(slot))
        .catch(() => {
          if (socket.readyState === socket.OPEN) {
            socket.send(JSON.stringify({
              type: "window.closed",
              windowId: winId,
              fallbackWindowId: DEFAULT_WINDOW_ID
            }));
          }
          socket.close(4100, "Window unavailable");
        });
    }
  });

  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? DEFAULT_PORT, "127.0.0.1", () => {
        server.removeListener("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("Server has no TCP address"));
        boundPort = address.port;
        accept();
      });
    });
  } catch (error) {
    wss.close();
    await manager.closeAll();
    throw error;
  }
  let closed: Promise<void> | undefined;
  return {
    server, state: defaultState, windows: manager, port: boundPort, url: "http://127.0.0.1:" + boundPort,
    close() {
      if (closed) return closed;
      closing = true;
      activePickerAbort?.abort();
      const persistence = manager.closeAll();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      const http = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
      closed = Promise.all([persistence, http]).then(() => undefined);
      server.closeAllConnections();
      return closed;
    }
  };
}

export { startServer as createThoughtTourServer };
