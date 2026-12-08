import type { LanguageKind } from "@thought-tour/shared";

export type ChatMdInline =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "code"; text: string }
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

export type ChatMdBlock =
  | { type: "heading"; level: 1 | 2 | 3; inlines: ChatMdInline[] }
  | { type: "code"; language: LanguageKind; rawLang: string; code: string; closed: boolean }
  | { type: "bullet"; inlines: ChatMdInline[] }
  | { type: "numbered"; num: string; inlines: ChatMdInline[] }
  | { type: "hr" }
  | { type: "paragraph"; inlines: ChatMdInline[] };

export interface ChatMarkdownContext {
  knownFiles?: ReadonlySet<string>;
  stepCount?: number;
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

function resolveKnownFile(
  rawPath: string,
  knownFiles?: ReadonlySet<string>
): string | undefined {
  if (!knownFiles?.size) return undefined;
  const cleaned = rawPath.replace(/^\.\//, "");
  if (knownFiles.has(cleaned)) return cleaned;
  return undefined;
}

const INLINE_FILE_EXPR =
  /^(\.?\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*(?:\.[A-Za-z0-9]{1,8}))(?:[:#](?:L)?(\d+)(?:-(?:L)?(\d+))?)?$/;

function parsePlainTextWithRefs(
  text: string,
  ctx: ChatMarkdownContext
): ChatMdInline[] {
  if (!text) return [];
  const pattern =
    /((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8}(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?)|(?<![A-Za-z0-9_])(?:#(\d{1,3})(?![0-9A-Fa-f_])|第\s*(\d{1,3})\s*步|\b[Ss]tep\s+#?(\d{1,3})\b)/g;

  const out: ChatMdInline[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    const raw = match[0];

    if (match[1]) {
      // Candidate file reference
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

export function parseChatInlines(
  line: string,
  ctx: ChatMarkdownContext = {}
): ChatMdInline[] {
  const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  const out: ChatMdInline[] = [];

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const inner = part.slice(1, -1).trim();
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
          continue;
        }
      }
      const stepMatch = /^(?:#(\d{1,3})|第\s*(\d{1,3})\s*步|[Ss]tep\s+#?(\d{1,3}))$/.exec(
        inner
      );
      if (stepMatch && ctx.stepCount) {
        const num = Number(stepMatch[1] ?? stepMatch[2] ?? stepMatch[3]);
        if (num >= 1 && num <= ctx.stepCount) {
          out.push({ type: "stepRef", stepIndex: num - 1, label: inner });
          continue;
        }
      }
      out.push({ type: "code", text: part.slice(1, -1) });
      continue;
    }

    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      out.push({ type: "bold", text: part.slice(2, -2) });
      continue;
    }

    out.push(...parsePlainTextWithRefs(part, ctx));
  }

  return out;
}

/**
 * Parse chat Markdown including fenced code blocks (even while unclosed during SSE streaming)
 * and interactive file/step references.
 */
export function parseChatMarkdown(
  content: string,
  ctx: ChatMarkdownContext = {}
): ChatMdBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: ChatMdBlock[] = [];
  let inCode = false;
  let fenceMarker = "";
  let rawLang = "";
  let codeLines: string[] = [];

  for (const line of lines) {
    if (!inCode) {
      const fenceOpen = /^\s*(```+|~~~+)\s*([^\s`~]*)\s*$/.exec(line);
      if (fenceOpen) {
        inCode = true;
        fenceMarker = fenceOpen[1][0];
        rawLang = fenceOpen[2] ?? "";
        codeLines = [];
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (/^---+$/.test(trimmed)) {
        blocks.push({ type: "hr" });
        continue;
      }

      const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
      if (heading) {
        blocks.push({
          type: "heading",
          level: heading[1].length as 1 | 2 | 3,
          inlines: parseChatInlines(heading[2], ctx)
        });
        continue;
      }

      if (/^[-*•]\s+/.test(trimmed)) {
        blocks.push({
          type: "bullet",
          inlines: parseChatInlines(trimmed.replace(/^[-*•]\s+/, ""), ctx)
        });
        continue;
      }

      const numbered = /^(\d+[.)])\s+(.*)$/.exec(trimmed);
      if (numbered) {
        blocks.push({
          type: "numbered",
          num: numbered[1],
          inlines: parseChatInlines(numbered[2], ctx)
        });
        continue;
      }

      blocks.push({
        type: "paragraph",
        inlines: parseChatInlines(trimmed, ctx)
      });
    } else {
      const closeRe = new RegExp(`^\\s*${fenceMarker}{3,}\\s*$`);
      if (closeRe.test(line)) {
        blocks.push({
          type: "code",
          language: normalizeCodeFenceLang(rawLang),
          rawLang: rawLang || "text",
          code: codeLines.join("\n"),
          closed: true
        });
        inCode = false;
        fenceMarker = "";
        rawLang = "";
        codeLines = [];
      } else {
        codeLines.push(line);
      }
    }
  }

  if (inCode) {
    blocks.push({
      type: "code",
      language: normalizeCodeFenceLang(rawLang),
      rawLang: rawLang || "text",
      code: codeLines.join("\n"),
      closed: false
    });
  }

  return blocks;
}
