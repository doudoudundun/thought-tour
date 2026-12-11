import type { LanguageKind } from "@thought-tour/shared";

export type ChatMdInline =
  | { type: "text"; text: string }
  | { type: "bold"; children: ChatMdInline[] }
  | { type: "italic"; children: ChatMdInline[] }
  | { type: "strike"; children: ChatMdInline[] }
  | { type: "code"; text: string }
  | { type: "link"; label: string; url: string }
  | {
      type: "fileRef";
      relPath: string;
      line?: number;
      endLine?: number;
      label: string;
      inCode?: boolean;
    }
  | {
      type: "stepRef";
      stepIndex: number;
      label: string;
    };

export type ChatMdTableAlign = "left" | "center" | "right";

export type ChatMdBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: ChatMdInline[] }
  | { type: "code"; language: LanguageKind; rawLang: string; code: string; closed: boolean }
  | { type: "blockquote"; blocks: ChatMdBlock[] }
  | { type: "table"; headers: ChatMdInline[][]; alignments: ChatMdTableAlign[]; rows: ChatMdInline[][][] }
  | { type: "bullet"; indent: number; checked?: boolean; inlines: ChatMdInline[] }
  | { type: "numbered"; indent: number; num: string; inlines: ChatMdInline[] }
  | { type: "hr" }
  | { type: "paragraph"; inlines: ChatMdInline[] };

export interface ChatMarkdownContext {
  knownFiles?: ReadonlySet<string>;
  stepCount?: number;
  repoRoot?: string;
}

const FENCE_LANG_MAP: Record<string, LanguageKind> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  py: "python",
  python: "python",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  java: "java",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  "c++": "cpp",
  cs: "csharp",
  csharp: "csharp",
  "c#": "csharp",
  swift: "swift",
  dart: "dart",
  php: "php",
  phtml: "php",
  rb: "ruby",
  ruby: "ruby",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  svg: "html",
  xml: "html",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown"
};

export function normalizeCodeFenceLang(raw: string): LanguageKind {
  const key = raw.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return FENCE_LANG_MAP[key] ?? "other";
}

function normalizeSlashPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function stripLeadingSlashesOnWindowsDrive(pathStr: string): string {
  return /^\/+[A-Za-z]:\//.test(pathStr) ? pathStr.replace(/^\/+/, "") : pathStr;
}

function resolveKnownFile(rawPath: string, knownFiles?: ReadonlySet<string>): string | undefined {
  if (!knownFiles?.size) return undefined;
  const cleaned = rawPath.replace(/^\.\//, "");
  if (knownFiles.has(cleaned)) return cleaned;
  return undefined;
}

function findLongestKnownSuffix(normalizedTarget: string, knownFiles?: ReadonlySet<string>): string | undefined {
  if (!knownFiles?.size) return undefined;
  const clean = normalizeSlashPath(normalizedTarget).replace(/^\.\//, "");
  if (knownFiles.has(clean)) return clean;
  const lower = clean.toLowerCase();
  let best: string | undefined;
  for (const candidate of knownFiles) {
    const suffix = "/" + candidate.toLowerCase();
    if (lower.endsWith(suffix) && (!best || candidate.length > best.length)) {
      best = candidate;
    }
  }
  return best;
}

const INLINE_FILE_EXPR =
  /^(\.?\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*(?:\.[A-Za-z0-9]{1,8}))(?:[:#](?:L)?(\d+)(?:-(?:L)?(\d+))?)?$/;

function parsePlainTextWithRefs(text: string, ctx: ChatMarkdownContext): ChatMdInline[] {
  if (!text) return [];
  const pattern =
    /((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8}(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?)|(?<![A-Za-z0-9_])(?:#(\d{1,3})(?![0-9A-Fa-f_])|第\s*(\d{1,3})\s*步|\b[Ss]tep\s+#?(\d{1,3})\b)/g;

  const out: ChatMdInline[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    const raw = match[0];

    if (match[1]) {
      const full = match[1];
      const lineStr = match[2] ?? match[4];
      const endLineStr = match[3] ?? match[5];
      const pathOnly = full.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
      const relPath = resolveKnownFile(pathOnly, ctx.knownFiles);
      if (relPath) {
        if (idx > lastIndex) out.push({ type: "text", text: text.slice(lastIndex, idx) });
        out.push({
          type: "fileRef",
          relPath,
          line: lineStr ? Number(lineStr) : undefined,
          endLine: endLineStr ? Number(endLineStr) : undefined,
          label: raw
        });
        lastIndex = idx + raw.length;
      }
      continue;
    }

    const stepNumStr = match[6] ?? match[7] ?? match[8];
    if (stepNumStr && ctx.stepCount && ctx.stepCount > 0) {
      const stepNum = Number(stepNumStr);
      if (stepNum >= 1 && stepNum <= ctx.stepCount) {
        if (idx > lastIndex) out.push({ type: "text", text: text.slice(lastIndex, idx) });
        out.push({ type: "stepRef", stepIndex: stepNum - 1, label: raw });
        lastIndex = idx + raw.length;
      }
    }
  }

  if (lastIndex < text.length) {
    out.push({ type: "text", text: text.slice(lastIndex) });
  }
  return out;
}

function appendPlainTextWithRefs(out: ChatMdInline[], buffer: string, ctx: ChatMarkdownContext): void {
  if (!buffer) return;
  for (const node of parsePlainTextWithRefs(buffer, ctx)) {
    const prev = out[out.length - 1];
    if (node.type === "text" && prev?.type === "text") {
      prev.text += node.text;
    } else {
      out.push(node);
    }
  }
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseLineSuffix(text: string): { pathPart: string; line?: number; endLine?: number } {
  const hashMatch = /^(.*?)(?:#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?)$/i.exec(text);
  if (hashMatch) {
    return {
      pathPart: hashMatch[1],
      line: Number(hashMatch[2]),
      ...(hashMatch[3] ? { endLine: Number(hashMatch[3]) } : {})
    };
  }
  // Distinguish trailing :line[-endLine] from Windows drive C:/...
  const colonMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(text);
  if (colonMatch && !/^[A-Za-z]$/.test(colonMatch[1])) {
    return {
      pathPart: colonMatch[1],
      line: Number(colonMatch[2]),
      ...(colonMatch[3] ? { endLine: Number(colonMatch[3]) } : {})
    };
  }
  return { pathPart: text };
}

function resolveFileLinkTarget(
  rawLabel: string,
  rawUrl: string,
  ctx: ChatMarkdownContext
): ChatMdInline | null {
  const trimmedUrl = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmedUrl)) {
    const cleanLabel = rawLabel.trim().replace(/^`+|`+$/g, "") || trimmedUrl;
    return { type: "link", label: cleanLabel, url: trimmedUrl };
  }

  const trimmedLabel = rawLabel.trim();
  const inCode = trimmedLabel.startsWith("`") && trimmedLabel.endsWith("`") && trimmedLabel.length > 2;
  const cleanLabel = (inCode ? trimmedLabel.slice(1, -1).trim() : trimmedLabel) || trimmedUrl;

  const isLocalUri =
    /^file:\/\//i.test(trimmedUrl) ||
    /^vscode:\/\/file\//i.test(trimmedUrl) ||
    /^[A-Za-z]:[/\\]/.test(trimmedUrl) ||
    trimmedUrl.startsWith("/") ||
    Boolean(resolveKnownFile(parseLineSuffix(trimmedUrl).pathPart, ctx.knownFiles));

  if (!isLocalUri) {
    return null;
  }

  let normalized = trimmedUrl;
  if (/^vscode:\/\/file\//i.test(normalized)) {
    normalized = normalized.replace(/^vscode:\/\/file\//i, "/");
  } else if (/^file:\/\//i.test(normalized)) {
    normalized = normalized.replace(/^file:\/\/localhost/i, "").replace(/^file:\/\//i, "");
  }

  const urlParsed = parseLineSuffix(safeDecodeUri(normalized).replace(/\\/g, "/"));
  const labelParsed = parseLineSuffix(cleanLabel.replace(/\\/g, "/"));
  const urlPath = stripLeadingSlashesOnWindowsDrive(urlParsed.pathPart);
  const cleanUrlPath = normalizeSlashPath(urlPath);
  const line = urlParsed.line ?? labelParsed.line;
  const endLine = urlParsed.endLine ?? labelParsed.endLine;

  let relPath: string | undefined;
  if (ctx.repoRoot?.trim()) {
    const normRoot = normalizeSlashPath(stripLeadingSlashesOnWindowsDrive(ctx.repoRoot.trim()));
    if (cleanUrlPath.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) {
      relPath = cleanUrlPath.slice(normRoot.length + 1);
    } else if (cleanUrlPath.toLowerCase() === normRoot.toLowerCase()) {
      relPath = ".";
    }
  }

  if (!relPath) {
    relPath = findLongestKnownSuffix(cleanUrlPath, ctx.knownFiles);
  }
  if (!relPath) {
    relPath = findLongestKnownSuffix(labelParsed.pathPart, ctx.knownFiles);
  }
  if (!relPath) {
    if (!/^[A-Za-z]:\//.test(cleanUrlPath) && !cleanUrlPath.startsWith("/")) {
      relPath = cleanUrlPath.replace(/^\.\//, "");
    } else {
      relPath = cleanUrlPath;
    }
  }

  return {
    type: "fileRef",
    relPath,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    label: cleanLabel,
    ...(inCode ? { inCode: true } : {})
  };
}

function matchMarkdownLink(
  input: string,
  startIdx: number
): { label: string; url: string; nextIdx: number } | null {
  if (input[startIdx] !== "[") return null;
  // Parse [label] allowing inline backticks and non-nested brackets
  let i = startIdx + 1;
  let inTicks = false;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      inTicks = !inTicks;
      i += 1;
      continue;
    }
    if (!inTicks && ch === "]") {
      break;
    }
    if (!inTicks && ch === "[") {
      return null;
    }
    i += 1;
  }
  if (i >= input.length || input[i] !== "]" || input[i + 1] !== "(") return null;
  const label = input.slice(startIdx + 1, i);
  let urlStart = i + 2;
  if (!label.trim()) return null;

  // Support <url> form inside (...)
  if (input[urlStart] === "<") {
    const closeAngle = input.indexOf(">", urlStart + 1);
    if (closeAngle > urlStart && input[closeAngle + 1] === ")") {
      return {
        label,
        url: input.slice(urlStart + 1, closeAngle),
        nextIdx: closeAngle + 2
      };
    }
  }

  let depth = 1;
  let j = urlStart;
  while (j < input.length && depth > 0) {
    const ch = input[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      return null;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
    j += 1;
  }
  if (depth !== 0 || j <= urlStart) return null;
  return {
    label,
    url: input.slice(urlStart, j),
    nextIdx: j + 1
  };
}

function findClosingDelimiter(input: string, startIdx: number, delim: string): number {
  let i = startIdx;
  while (i < input.length) {
    if (input[i] === "\\") {
      i += 2;
      continue;
    }
    if (input[i] === "`") {
      const endTick = input.indexOf("`", i + 1);
      if (endTick > i) {
        i = endTick + 1;
        continue;
      }
    }
    if (input.startsWith(delim, i)) {
      const inner = input.slice(startIdx, i);
      if (inner && !/^\s/.test(inner) && !/\s$/.test(inner)) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

export function parseChatInlines(
  line: string,
  ctx: ChatMarkdownContext = {},
  depth = 0
): ChatMdInline[] {
  if (!line) return [];
  const out: ChatMdInline[] = [];
  let plainBuffer = "";
  let i = 0;

  const flushPlain = () => {
    if (plainBuffer) {
      appendPlainTextWithRefs(out, plainBuffer, ctx);
      plainBuffer = "";
    }
  };

  while (i < line.length) {
    const ch = line[i];

    // Escaped markdown character
    if (ch === "\\" && i + 1 < line.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(line[i + 1])) {
      plainBuffer += line[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      const closeTick = line.indexOf("`", i + 1);
      if (closeTick > i + 1) {
        flushPlain();
        const rawCode = line.slice(i + 1, closeTick);
        const inner = rawCode.trim();
        const fileMatch = INLINE_FILE_EXPR.exec(inner);
        if (fileMatch) {
          const relPath = resolveKnownFile(fileMatch[1], ctx.knownFiles);
          if (relPath) {
            out.push({
              type: "fileRef",
              relPath,
              line: fileMatch[2] ? Number(fileMatch[2]) : undefined,
              endLine: fileMatch[3] ? Number(fileMatch[3]) : undefined,
              label: inner,
              inCode: true
            });
            i = closeTick + 1;
            continue;
          }
        }
        const stepMatch = /^(?:#(\d{1,3})|第\s*(\d{1,3})\s*步|[Ss]tep\s+#?(\d{1,3}))$/.exec(inner);
        if (stepMatch && ctx.stepCount) {
          const num = Number(stepMatch[1] ?? stepMatch[2] ?? stepMatch[3]);
          if (num >= 1 && num <= ctx.stepCount) {
            out.push({ type: "stepRef", stepIndex: num - 1, label: inner });
            i = closeTick + 1;
            continue;
          }
        }
        out.push({ type: "code", text: rawCode });
        i = closeTick + 1;
        continue;
      }
    }

    // Markdown link [label](url) -> fileRef or external http(s) link
    if (ch === "[") {
      const link = matchMarkdownLink(line, i);
      if (link) {
        const resolved = resolveFileLinkTarget(link.label, link.url, ctx);
        if (resolved) {
          flushPlain();
          out.push(resolved);
          i = link.nextIdx;
          continue;
        }
      }
    }

    if (depth < 4) {
      // Strikethrough ~~...~~
      if (line.startsWith("~~", i)) {
        const closeStrike = findClosingDelimiter(line, i + 2, "~~");
        if (closeStrike > i + 2) {
          flushPlain();
          out.push({
            type: "strike",
            children: parseChatInlines(line.slice(i + 2, closeStrike), ctx, depth + 1)
          });
          i = closeStrike + 2;
          continue;
        }
      }

      // Bold **...** or __...__
      if (line.startsWith("**", i)) {
        const closeBold = findClosingDelimiter(line, i + 2, "**");
        if (closeBold > i + 2) {
          flushPlain();
          out.push({
            type: "bold",
            children: parseChatInlines(line.slice(i + 2, closeBold), ctx, depth + 1)
          });
          i = closeBold + 2;
          continue;
        }
      }

      if (
        line.startsWith("__", i) &&
        (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))
      ) {
        const closeBold = findClosingDelimiter(line, i + 2, "__");
        if (
          closeBold > i + 2 &&
          (closeBold + 2 >= line.length || !/[A-Za-z0-9_]/.test(line[closeBold + 2]))
        ) {
          flushPlain();
          out.push({
            type: "bold",
            children: parseChatInlines(line.slice(i + 2, closeBold), ctx, depth + 1)
          });
          i = closeBold + 2;
          continue;
        }
      }

      // Italic *...* (single delimiter; avoid consuming ** which wasn't closed)
      if (ch === "*" && !line.startsWith("**", i)) {
        let closeStar = -1;
        let searchFrom = i + 1;
        while (searchFrom < line.length) {
          const found = findClosingDelimiter(line, searchFrom, "*");
          if (found < 0) break;
          if (line.startsWith("**", found)) {
            searchFrom = found + 2;
            continue;
          }
          closeStar = found;
          break;
        }
        if (closeStar > i + 1 && !/^\s/.test(line.slice(i + 1, closeStar))) {
          flushPlain();
          out.push({
            type: "italic",
            children: parseChatInlines(line.slice(i + 1, closeStar), ctx, depth + 1)
          });
          i = closeStar + 1;
          continue;
        }
      }

      // Italic _..._ bounded outside identifiers so snake_case_names stay intact
      if (ch === "_" && !line.startsWith("__", i) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
        const closeUnder = findClosingDelimiter(line, i + 1, "_");
        if (
          closeUnder > i + 1 &&
          (closeUnder + 1 >= line.length || !/[A-Za-z0-9_]/.test(line[closeUnder + 1])) &&
          !/^\s/.test(line.slice(i + 1, closeUnder))
        ) {
          flushPlain();
          out.push({
            type: "italic",
            children: parseChatInlines(line.slice(i + 1, closeUnder), ctx, depth + 1)
          });
          i = closeUnder + 1;
          continue;
        }
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

function splitTableRow(line: string): string[] | null {
  if (!line.includes("|")) return null;
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length) {
      if (trimmed[i + 1] === "|") {
        current += "|";
        i += 1;
        continue;
      }
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells.length >= 2 || line.trim().startsWith("|") ? cells : null;
}

function parseTableAlignments(separatorLine: string): ChatMdTableAlign[] | null {
  const cells = splitTableRow(separatorLine);
  if (!cells?.length) return null;
  const alignments: ChatMdTableAlign[] = [];
  for (const rawCell of cells) {
    const cell = rawCell.replace(/\s+/g, "");
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function measureIndentLevel(leadingWhitespace: string): number {
  let spaces = 0;
  for (const ch of leadingWhitespace) {
    spaces += ch === "\t" ? 2 : 1;
  }
  return Math.min(3, Math.floor(spaces / 2));
}

function isBlockStarter(line: string, nextLine: string | undefined): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^\s*(```+|~~~+)/.test(line)) return true;
  if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) return true;
  if (/^ {0,3}#{1,6}\s+/.test(trimmed)) return true;
  if (/^ {0,3}>\s?/.test(trimmed)) return true;
  if (/^\s*[-*+•]\s+/.test(line)) return true;
  if (/^\s*\d{1,4}[.)]\s+/.test(line)) return true;
  if (nextLine !== undefined && splitTableRow(line) && parseTableAlignments(nextLine)) return true;
  return false;
}

/**
 * Parses GFM-style chat Markdown including h1-h6 headings, tables, blockquotes,
 * indented/task lists, closed & streaming fenced code blocks, and clickable file/step refs.
 */
export function parseChatMarkdown(
  content: string,
  ctx: ChatMarkdownContext = {}
): ChatMdBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: ChatMdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fenceOpen = /^\s*(```+|~~~+)\s*([^\s`~]*)\s*$/.exec(line);
    if (fenceOpen) {
      const fenceMarker = fenceOpen[1][0];
      const rawLang = fenceOpen[2] ?? "";
      const closeRe = new RegExp(`^\\s*${fenceMarker}{3,}\\s*$`);
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({
        type: "code",
        language: normalizeCodeFenceLang(rawLang),
        rawLang: rawLang || "text",
        code: codeLines.join("\n"),
        closed
      });
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading h1..h6
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        inlines: parseChatInlines(heading[2], ctx)
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^ {0,3}>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qLine = lines[i].trim();
        if (!/^>/.test(qLine)) break;
        quoteLines.push(qLine.replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseChatMarkdown(quoteLines.join("\n"), ctx)
      });
      continue;
    }

    // GFM table
    if (i + 1 < lines.length) {
      const headerCells = splitTableRow(line);
      const alignments = headerCells ? parseTableAlignments(lines[i + 1]) : null;
      if (headerCells && alignments) {
        const colCount = Math.max(headerCells.length, alignments.length);
        const normAlignments: ChatMdTableAlign[] = Array.from(
          { length: colCount },
          (_, idx) => alignments[idx] ?? "left"
        );
        const headers = Array.from({ length: colCount }, (_, idx) =>
          parseChatInlines(headerCells[idx] ?? "", ctx)
        );
        const rows: ChatMdInline[][][] = [];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i];
          if (!rowLine.trim() || !rowLine.includes("|")) break;
          if (isBlockStarter(rowLine, lines[i + 1])) break;
          const rowCells = splitTableRow(rowLine);
          if (!rowCells) break;
          rows.push(
            Array.from({ length: colCount }, (_, idx) => parseChatInlines(rowCells[idx] ?? "", ctx))
          );
          i += 1;
        }
        blocks.push({ type: "table", headers, alignments: normAlignments, rows });
        continue;
      }
    }

    // Bullet / task list
    const bullet = /^(\s*)([-*+•])\s+(.*)$/.exec(line);
    if (bullet) {
      const indent = measureIndentLevel(bullet[1]);
      let bodyText = bullet[3].trim();
      let checked: boolean | undefined;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(bodyText);
      if (task) {
        checked = task[1].toLowerCase() === "x";
        bodyText = task[2];
      }
      blocks.push({
        type: "bullet",
        indent,
        ...(checked !== undefined ? { checked } : {}),
        inlines: parseChatInlines(bodyText, ctx)
      });
      i += 1;
      continue;
    }

    // Numbered list
    const numbered = /^(\s*)(\d{1,4}[.)])\s+(.*)$/.exec(line);
    if (numbered) {
      blocks.push({
        type: "numbered",
        indent: measureIndentLevel(numbered[1]),
        num: numbered[2],
        inlines: parseChatInlines(numbered[3].trim(), ctx)
      });
      i += 1;
      continue;
    }

    // Paragraph (join soft-wrapped plain lines cleanly without splitting CJK needlessly)
    const paraParts: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (!next.trim() || isBlockStarter(next, lines[i + 1])) break;
      const prevChunk = paraParts[paraParts.length - 1];
      const nextChunk = next.trim();
      const needsSpace =
        prevChunk &&
        nextChunk &&
        /[A-Za-z0-9`*_)\].,:;!?]$/.test(prevChunk) &&
        /^[A-Za-z0-9`*_([\[]/.test(nextChunk);
      paraParts[paraParts.length - 1] = prevChunk + (needsSpace ? " " : "") + nextChunk;
      i += 1;
    }
    blocks.push({
      type: "paragraph",
      inlines: parseChatInlines(paraParts.join(""), ctx)
    });
  }

  return blocks;
}
