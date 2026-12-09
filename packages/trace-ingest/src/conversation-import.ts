import { basename, extname } from "node:path";
import type {
  CodeGraph,
  ConversationFileFormat,
  ImportedConversationMessage
} from "@thought-tour/shared";

export interface ParsedExternalConversation {
  fileName: string;
  format: ConversationFileFormat;
  title: string;
  messages: ImportedConversationMessage[];
  referencedFiles: string[];
  compactTranscript: string;
}

type Data = Record<string, unknown>;

const MAX_TURN_CHARS = 8_000;
const MAX_REASONING_CHARS = 4_000;
const MAX_TRANSCRIPT_CHARS = 24_000;
const MAX_STORED_MESSAGES = 80;

function asObject(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
}

function cleanText(raw: string, maxChars = MAX_TURN_CHARS): string {
  const cleaned = raw
    .replace(/\0/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{120,}/g, "[base64-image-omitted]")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head - 32;
  return `${cleaned.slice(0, head)}\n...[truncated ${cleaned.length - maxChars} chars]...\n${cleaned.slice(-tail)}`;
}

function normalizeRole(raw: unknown): "user" | "assistant" | "system" | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "user" || v === "human" || v === "you" || v === "me" || v === "用户" || v === "我" || v === "提问" || v === "问") {
    return "user";
  }
  if (
    v === "assistant" ||
    v === "model" ||
    v === "gemini" ||
    v === "ai" ||
    v === "claude" ||
    v === "chatgpt" ||
    v === "kimi" ||
    v === "codex" ||
    v === "bot" ||
    v === "助手" ||
    v === "模型" ||
    v === "回答" ||
    v === "答"
  ) {
    return "assistant";
  }
  if (v === "system" || v === "developer" || v === "系统") {
    return "system";
  }
  return undefined;
}

function flattenContent(value: unknown): { text: string; reasoning: string } {
  const texts: string[] = [];
  const reasonings: string[] = [];

  const visit = (node: unknown) => {
    if (typeof node === "string") {
      if (node.trim()) texts.push(node.trim());
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Data;
    const kind = typeof obj.type === "string" ? obj.type.toLowerCase() : "";
    if (kind === "thinking" || kind === "reasoning") {
      const thought = typeof obj.thinking === "string"
        ? obj.thinking
        : typeof obj.text === "string"
          ? obj.text
          : typeof obj.summary === "string"
            ? obj.summary
            : "";
      if (thought.trim()) reasonings.push(thought.trim());
      return;
    }
    if (kind === "tool_use" || kind === "function_call") {
      const name = typeof obj.name === "string" ? obj.name : "tool";
      const input = obj.input ?? obj.arguments;
      const preview = typeof input === "string" ? input.slice(0, 140) : JSON.stringify(input ?? {}).slice(0, 140);
      texts.push(`[工具调用 ${name}: ${preview}]`);
      return;
    }
    if (kind === "tool_result" || kind === "function_call_output") {
      return;
    }
    if (typeof obj.text === "string" && obj.text.trim()) {
      texts.push(obj.text.trim());
      return;
    }
    if (typeof obj.content === "string" && obj.content.trim()) {
      texts.push(obj.content.trim());
      return;
    }
    if (Array.isArray(obj.parts)) {
      visit(obj.parts);
      return;
    }
    if (Array.isArray(obj.content)) {
      visit(obj.content);
    }
  };

  visit(value);
  return {
    text: texts.join("\n").trim(),
    reasoning: reasonings.join("\n").trim()
  };
}

function pushMessage(
  out: ImportedConversationMessage[],
  role: "user" | "assistant" | "system",
  rawContent: string,
  rawReasoning?: string,
  timestamp?: string
) {
  const content = cleanText(rawContent);
  const reasoning = rawReasoning ? cleanText(rawReasoning, MAX_REASONING_CHARS) : undefined;
  if (!content && !reasoning) return;
  const body = content || "[仅包含推理过程]";
  const prev = out[out.length - 1];
  if (prev && prev.role === role && prev.content === body) return;
  out.push({
    role,
    content: body,
    ...(reasoning ? { reasoning } : {}),
    ...(timestamp ? { timestamp } : {})
  });
}

function parseJsonlRecords(raw: string): Data[] | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const records: Data[] = [];
  let parsedCount = 0;
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as Data);
        parsedCount++;
      }
    } catch {
      // Allow occasional partial/trailing noise lines in logs.
    }
  }
  return parsedCount >= Math.max(2, Math.floor(lines.length * 0.5)) ? records : null;
}

function parseFromJsonlRecords(records: Data[]): {
  format: ConversationFileFormat;
  messages: ImportedConversationMessage[];
  title?: string;
} {
  const hasClaude = records.some((r) => (r.type === "user" || r.type === "assistant") && r.message && typeof r.message === "object");
  const hasCodex = records.some((r) => r.type === "response_item" || r.type === "event_msg" || r.type === "turn.completed" || r.type === "item.completed");
  const hasDsh = records.some((r) => typeof r.type === "string" && ["user", "assistant/chunk", "reasoning", "reasoning-chunks", "text-chunks", "tool_result"].includes(r.type));

  const format: ConversationFileFormat = hasClaude
    ? "jsonl-claude"
    : hasCodex
      ? "jsonl-codex"
      : hasDsh
        ? "jsonl-dsh"
        : "json-chat";

  const messages: ImportedConversationMessage[] = [];
  let title: string | undefined;

  for (const rec of records) {
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;

    if (format === "jsonl-claude") {
      if (rec.isMeta === true) continue;
      if (rec.type === "user" || rec.type === "assistant") {
        const msg = asObject(rec.message);
        const role = normalizeRole(msg.role) ?? (rec.type === "user" ? "user" : "assistant");
        const { text, reasoning } = flattenContent(msg.content);
        if (role === "user" && /^<(?:local-command-caveat|command-name|system-reminder)>/i.test(text)) continue;
        pushMessage(messages, role, text, reasoning, ts);
      }
      continue;
    }

    if (format === "jsonl-codex") {
      if (rec.type === "response_item") {
        const payload = asObject(rec.payload);
        if (payload.type === "message") {
          const role = normalizeRole(payload.role) ?? "assistant";
          const { text, reasoning } = flattenContent(payload.content);
          pushMessage(messages, role, text, reasoning, ts);
        }
      } else if (rec.type === "event_msg") {
        const payload = asObject(rec.payload);
        if (payload.type === "user_message" && typeof payload.message === "string") {
          pushMessage(messages, "user", payload.message, undefined, ts);
        } else if (payload.type === "agent_message" && typeof payload.message === "string") {
          pushMessage(messages, "assistant", payload.message, undefined, ts);
        }
      } else if (rec.type === "item.completed") {
        const item = asObject(rec.item);
        if (item.type === "agent_message" && typeof item.text === "string") {
          pushMessage(messages, "assistant", item.text, undefined, ts);
        } else if (item.type === "reasoning" && typeof item.text === "string") {
          pushMessage(messages, "assistant", "", item.text, ts);
        }
      }
      continue;
    }

    if (typeof rec.title === "string" && rec.title.trim() && !title) {
      title = rec.title.trim();
    }
    const role = normalizeRole(rec.role ?? rec.sender ?? rec.type);
    if (role) {
      const { text, reasoning } = flattenContent(rec.content ?? rec.text ?? rec.message);
      const explicitReasoning = typeof rec.reasoning === "string" ? rec.reasoning : reasoning;
      pushMessage(messages, role, text, explicitReasoning, ts);
    } else if (typeof rec.type === "string" && rec.type === "user" && typeof rec.content === "string") {
      pushMessage(messages, "user", rec.content, undefined, ts);
    }
  }

  return { format, messages, title };
}

function extractChatGptMapping(mappingRaw: unknown): ImportedConversationMessage[] {
  const mapping = asObject(mappingRaw);
  const nodes = Object.values(mapping).map((v) => asObject(v));
  if (!nodes.length) return [];

  const root = nodes.find((n) => !n.parent) ?? nodes[0];
  const visited = new Set<string>();
  const out: ImportedConversationMessage[] = [];
  const queue: Data[] = [root];

  while (queue.length) {
    const node = queue.shift()!;
    const id = typeof node.id === "string" ? node.id : "";
    if (id && visited.has(id)) continue;
    if (id) visited.add(id);

    const msg = asObject(node.message);
    const author = asObject(msg.author);
    const role = normalizeRole(author.role);
    const contentObj = asObject(msg.content);
    const { text, reasoning } = flattenContent(contentObj.parts ?? contentObj.text ?? msg.content);
    if (role && role !== "system" && text) {
      pushMessage(out, role, text, reasoning);
    }

    const children = Array.isArray(node.children) ? node.children : [];
    for (const childId of children) {
      if (typeof childId === "string" && mapping[childId]) {
        queue.push(asObject(mapping[childId]));
      }
    }
  }
  return out;
}

function parseFromJsonObject(parsed: unknown): {
  messages: ImportedConversationMessage[];
  title?: string;
} {
  const messages: ImportedConversationMessage[] = [];
  let title: string | undefined;

  if (Array.isArray(parsed)) {
    if (parsed.length && asObject(parsed[0]).mapping) {
      const conv = asObject(parsed[0]);
      title = typeof conv.title === "string" ? conv.title : undefined;
      return { title, messages: extractChatGptMapping(conv.mapping) };
    }
    for (const entry of parsed) {
      const obj = asObject(entry);
      const role = normalizeRole(obj.role ?? obj.sender ?? obj.author ?? obj.type);
      const { text, reasoning } = flattenContent(obj.content ?? obj.text ?? obj.parts ?? obj.message);
      if (role && text) {
        pushMessage(messages, role, text, typeof obj.reasoning === "string" ? obj.reasoning : reasoning);
      }
    }
    return { messages, title };
  }

  const obj = asObject(parsed);
  if (typeof obj.title === "string" && obj.title.trim()) title = obj.title.trim();

  if (obj.mapping && typeof obj.mapping === "object") {
    return { title, messages: extractChatGptMapping(obj.mapping) };
  }

  if (Array.isArray(obj.actorMessages) && obj.actorMessages.length) {
    for (const item of obj.actorMessages) {
      const m = asObject(item);
      const role = normalizeRole(m.role) ?? "assistant";
      const text = typeof m.content === "string" ? m.content : "";
      const reasoning = typeof m.reasoning === "string" ? m.reasoning : undefined;
      pushMessage(messages, role, text, reasoning, typeof m.timestamp === "string" ? m.timestamp : undefined);
    }
    return { title: title || (typeof obj.task === "string" ? obj.task : undefined), messages };
  }

  // Fallback for ThoughtTour saved session JSON that has `steps`/`task`/`dossier` without `actorMessages`.
  if (Array.isArray(obj.steps) && obj.steps.length && typeof obj.task === "string" && obj.task.trim()) {
    pushMessage(messages, "user", obj.task.trim(), undefined, typeof obj.createdAt === "string" ? obj.createdAt : undefined);
    const dossierObj = asObject(obj.dossier);
    const summaryParts: string[] = [];
    if (typeof dossierObj.summary === "string" && dossierObj.summary.trim()) {
      summaryParts.push(dossierObj.summary.trim());
    }
    for (const rawStep of obj.steps.slice(-12)) {
      const st = asObject(rawStep);
      const narr = asObject(st.narrator);
      const found = typeof narr.whatFound === "string" ? narr.whatFound.trim() : "";
      const file = typeof st.primaryFile === "string" ? st.primaryFile : "";
      const line = [file, found || (typeof st.toolSummary === "string" ? st.toolSummary : "")].filter(Boolean).join(": ");
      if (line) summaryParts.push(`- ${line.slice(0, 220)}`);
    }
    if (summaryParts.length) {
      pushMessage(messages, "assistant", summaryParts.join("\n"), undefined, typeof obj.updatedAt === "string" ? obj.updatedAt : undefined);
    }
    return { title: title || obj.task.trim().slice(0, 120), messages };
  }

  const list = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.history)
      ? obj.history
      : Array.isArray(obj.conversation)
        ? obj.conversation
        : [];
  for (const entry of list) {
    const m = asObject(entry);
    const role = normalizeRole(m.role ?? m.sender ?? m.author ?? m.type);
    const { text, reasoning } = flattenContent(m.content ?? m.text ?? m.parts ?? m.message);
    const extraThoughts = typeof m.thoughts === "string"
      ? m.thoughts
      : Array.isArray(m.thoughts)
        ? m.thoughts.map((t) => {
            if (typeof t === "string") return t;
            const rec = asObject(t);
            return [rec.subject, rec.description, rec.text, rec.thought].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(": ");
          }).filter(Boolean).join("\n")
        : undefined;
    if (role && (text || extraThoughts)) {
      pushMessage(
        messages,
        role,
        text,
        typeof m.reasoning === "string" ? m.reasoning : (extraThoughts || reasoning),
        typeof m.timestamp === "string" ? m.timestamp : undefined
      );
    }
  }
  return { title, messages };
}

function parseFromMarkdownOrText(
  raw: string,
  isMarkdownHint: boolean
): {
  format: ConversationFileFormat;
  messages: ImportedConversationMessage[];
  title?: string;
} {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const messages: ImportedConversationMessage[] = [];
  let title: string | undefined;

  let currentRole: "user" | "assistant" | "system" | null = null;
  let buffer: string[] = [];
  let inFence = false;

  const headingRoleRe =
    /^#{1,4}\s*(?:[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\s*)?(User|You|Human|Me|Assistant|AI|Claude|ChatGPT|Kimi|Codex|Gemini|Bot|System|用户|提问|我|助手|模型|回答|系统)\b(?:\s*[:：\-·].*)?$/iu;
  const boldRoleRe =
    /^(?:>\s*)?\*\*(User|You|Human|Me|Assistant|AI|Claude|ChatGPT|Kimi|Codex|Gemini|Bot|System|用户|提问|我|助手|模型|回答|系统)\*\*\s*[:：]?\s*(.*)$/iu;
  const colonRoleRe =
    /^(User|Human|Assistant|AI|Claude|Kimi|Codex|ChatGPT|Gemini|用户|助手|我|问|答)\s*[:：]\s*(.*)$/iu;
  const tourGoalRe = /^##\s*(?:任务目标|Task|Goal)\s*$/iu;

  const flush = () => {
    if (!buffer.length) return;
    const text = buffer.join("\n").trim();
    buffer = [];
    if (!text) return;
    pushMessage(messages, currentRole ?? "user", text);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      if (!title && /^#\s+(.+)$/.test(line)) {
        const headingText = line.replace(/^#\s+/, "").trim();
        if (!headingRoleRe.test(line)) {
          title = headingText;
          continue;
        }
      }

      if (tourGoalRe.test(line)) {
        flush();
        currentRole = "user";
        continue;
      }

      const hMatch = headingRoleRe.exec(line);
      if (hMatch) {
        flush();
        currentRole = normalizeRole(hMatch[1]) ?? "user";
        continue;
      }

      const bMatch = boldRoleRe.exec(line);
      if (bMatch) {
        flush();
        currentRole = normalizeRole(bMatch[1]) ?? "user";
        if (bMatch[2]?.trim()) buffer.push(bMatch[2]);
        continue;
      }

      const cMatch = colonRoleRe.exec(line);
      if (cMatch) {
        flush();
        currentRole = normalizeRole(cMatch[1]) ?? "user";
        if (cMatch[2]?.trim()) buffer.push(cMatch[2]);
        continue;
      }
    }
    buffer.push(line);
  }
  flush();

  if (!messages.length && raw.trim()) {
    pushMessage(messages, "user", raw);
  }

  const looksMarkdown =
    isMarkdownHint ||
    /^#{1,4}\s+/m.test(raw) ||
    /```/.test(raw) ||
    /^\s*[-*]\s+\[[ xX]\]/m.test(raw);

  return {
    format: looksMarkdown ? "markdown" : "plain-text",
    messages,
    title
  };
}

function extractReferencedFiles(raw: string, graph?: CodeGraph | null): string[] {
  const normalized = raw.replace(/\\/g, "/");
  const files: string[] = [];
  const seen = new Set<string>();

  const add = (p: string) => {
    const trimmed = p.trim().replace(/^\.\//, "");
    if (!trimmed || seen.has(trimmed) || trimmed.includes("node_modules/")) return;
    seen.add(trimmed);
    files.push(trimmed);
  };

  if (graph?.nodes.length) {
    for (const node of graph.nodes) {
      if (normalized.includes(node.id)) {
        add(node.id);
        if (files.length >= 20) return files;
      }
    }
  }

  const pathRe =
    /(?:^|[\s`"'(])((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|css|scss|html|json|yaml|yml|md|sql|sh))(?=$|[\s`"',:)#])/gm;
  let match: RegExpExecArray | null;
  while ((match = pathRe.exec(normalized))) {
    const candidate = match[1];
    if (/^https?:\/\//i.test(candidate) || candidate.startsWith("/")) continue;
    add(candidate);
    if (files.length >= 20) break;
  }

  return files;
}

function buildCompactTranscript(messages: readonly ImportedConversationMessage[]): string {
  if (!messages.length) return "";
  const formatted = messages.map((m, idx) => {
    const tag = m.role === "user" ? "USER" : m.role === "assistant" ? "ASSISTANT" : "SYSTEM";
    return `[#${idx + 1} ${tag}]\n${m.content}`;
  });

  const joined = formatted.join("\n\n");
  if (joined.length <= MAX_TRANSCRIPT_CHARS) return joined;

  // Keep the opening user ask and as many recent turns as fit within budget.
  const first = formatted[0];
  const keptTail: string[] = [];
  let budget = MAX_TRANSCRIPT_CHARS - first.length - 80;
  for (let i = formatted.length - 1; i >= 1; i--) {
    const chunk = formatted[i];
    if (chunk.length + 2 > budget) break;
    keptTail.unshift(chunk);
    budget -= chunk.length + 2;
  }
  const omitted = formatted.length - 1 - keptTail.length;
  if (omitted <= 0) return [first, ...keptTail].join("\n\n");
  return `${first}\n\n...[省略中间 ${omitted} 轮历史对话]...\n\n${keptTail.join("\n\n")}`;
}

export function parseExternalConversation(
  content: string,
  fileName: string,
  graph?: CodeGraph | null
): ParsedExternalConversation {
  const raw = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const ext = extname(fileName).toLowerCase();
  const stem = basename(fileName, ext) || "imported-conversation";

  let format: ConversationFileFormat = "plain-text";
  let messages: ImportedConversationMessage[] = [];
  let explicitTitle: string | undefined;

  const trimmed = raw.trim();
  const jsonlRecords = (ext === ".jsonl" || trimmed.startsWith("{")) ? parseJsonlRecords(raw) : null;

  if (jsonlRecords) {
    const res = parseFromJsonlRecords(jsonlRecords);
    format = res.format;
    messages = res.messages;
    explicitTitle = res.title;
  } else if (ext === ".json" || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const res = parseFromJsonObject(parsed);
      format = "json-chat";
      messages = res.messages;
      explicitTitle = res.title;
    } catch {
      const res = parseFromMarkdownOrText(raw, false);
      format = res.format;
      messages = res.messages;
      explicitTitle = res.title;
    }
  } else {
    const res = parseFromMarkdownOrText(raw, ext === ".md" || ext === ".markdown");
    format = res.format;
    messages = res.messages;
    explicitTitle = res.title;
  }

  if (messages.length > MAX_STORED_MESSAGES) {
    messages = [messages[0], ...messages.slice(-(MAX_STORED_MESSAGES - 1))];
  }

  const firstUser = messages.find((m) => m.role === "user")?.content ?? "";
  const fallbackTitle = firstUser.split("\n", 1)[0].replace(/^#+\s*/, "").trim().slice(0, 100);
  const title = (explicitTitle || fallbackTitle || stem).slice(0, 120);

  return {
    fileName,
    format,
    title,
    messages,
    referencedFiles: extractReferencedFiles(raw, graph),
    compactTranscript: buildCompactTranscript(messages)
  };
}
