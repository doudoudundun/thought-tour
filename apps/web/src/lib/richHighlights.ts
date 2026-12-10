import { isNoisePath, type CodeGraph, type SymbolKind, type TourStep } from "@thought-tour/shared";
import {
  basename,
  dedupeStrings,
  hasIdentifierMatch,
  isExactPathLeftBoundaryChar,
  isIdentChar,
  isTokenBoundaryChar
} from "./textHelpers.js";

export interface CodeHoverTarget {
  file: string;
  line: number;
  endLine?: number;
  term: string;
  kind: "symbol" | "field" | "file" | "term" | "line";
  preferDiff?: boolean;
}

export interface RichTextSegment {
  text: string;
  file?: string;
  hoverTarget?: CodeHoverTarget;
  kind?: "symbol" | "field" | "file" | "term" | "line";
  /** Concise non-scrolling hover explanation (symbol role, definition location, or usage excerpt). */
  gloss?: string;
}

export interface ScannableTextBlocks {
  lead?: string;
  points: string[];
}

export interface RichHighlightOptions {
  candidateFiles: string[];
  targetFile?: string | null;
  graph?: CodeGraph | null;
  fileContent?: string | null;
  focusRange?: { startLine: number; endLine: number };
}

function stripLeadingBullet(raw: string): string {
  return raw.replace(/^(?:[-•*]\s+|\d+[.)、]\s*)/, "").trim();
}

function splitAtTopLevelDelimiters(text: string, delimiters: Set<string>): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "（") {
      depth++;
    } else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0 && delimiters.has(ch)) {
      const slice = stripLeadingBullet(text.slice(start, i));
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = stripLeadingBullet(text.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

function findTopLevelLeadColon(clause: string): number {
  let depth = 0;
  for (let i = 0; i < clause.length && i <= 34; i++) {
    const ch = clause[i];
    if (ch === "(" || ch === "（") depth++;
    else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      if (ch === "：") return i;
      if (ch === ":") {
        const prev = clause[i - 1] ?? "";
        const next = clause[i + 1] ?? "";
        if (!/\d/.test(prev) && !/\d/.test(next) && next !== "/") {
          return i;
        }
      }
    }
  }
  return -1;
}

function splitLongClauseAtPascalCase(clause: string, maxPoints = 5): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (ch === "(" || ch === "（") depth++;
    else if (ch === ")" || ch === "）") {
      if (depth > 0) depth--;
    } else if (depth === 0 && (ch === "，" || ch === ",")) {
      let j = i + 1;
      while (j < clause.length && clause[j] === " ") j++;
      if (/^[A-Z][A-Za-z0-9_]*[a-z]/.test(clause.slice(j))) {
        const seg = stripLeadingBullet(clause.slice(start, i));
        if (seg) parts.push(seg);
        start = j;
        if (parts.length >= maxPoints - 1) break;
      }
    }
  }
  const tail = stripLeadingBullet(clause.slice(start));
  if (tail) parts.push(tail);
  return parts.length > 1 ? parts.slice(0, maxPoints) : [clause];
}

/** Break dense step narration prose into an optional short lead line plus scannable bullet points. */
export function formatScannablePoints(text: string): ScannableTextBlocks {
  const normalized = text.trim();
  if (!normalized) return { points: [] };

  const clauses = splitAtTopLevelDelimiters(normalized, new Set(["\n", "；", ";", "。"]));
  if (!clauses.length) return { points: [] };

  let lead: string | undefined;
  const first = clauses[0];
  const colonIdx = findTopLevelLeadColon(first);
  if (colonIdx > 0) {
    const prefix = first.slice(0, colonIdx).trim();
    const rest = stripLeadingBullet(first.slice(colonIdx + 1));
    if (prefix.length <= 34 && rest && (clauses.length >= 2 || rest.length > 36)) {
      lead = prefix;
      clauses[0] = rest;
    }
  }

  let points = clauses.filter(Boolean);
  if (points.length === 1 && points[0].length > 110) {
    points = splitLongClauseAtPascalCase(points[0], 5);
  }

  return { lead, points };
}

const TERM_STOPWORDS = new Set([
  "http",
  "https",
  "json",
  "html",
  "css",
  "ws",
  "api",
  "llm",
  "cli",
  "url",
  "id",
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "void",
  "any",
  "unknown",
  "never",
  "object",
  "type",
  "interface",
  "class",
  "enum",
  "const",
  "let",
  "var",
  "function",
  "return",
  "import",
  "export",
  "from",
  "async",
  "await",
  "new",
  "this",
  "if",
  "else",
  "for",
  "of",
  "in",
  "as",
  "is"
]);

function isRichIdentStart(ch: string | undefined): boolean {
  if (!ch) return false;
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function findLineInRange(
  fileLines: string[],
  term: string,
  startLine: number,
  endLine: number,
  preferDecl = false
): number | undefined {
  if (!fileLines.length || !term) return undefined;
  const minLine = Math.max(1, startLine);
  const maxLine = Math.min(fileLines.length, endLine);
  let fallbackLine: number | undefined;
  for (let ln = minLine; ln <= maxLine; ln++) {
    const lineText = fileLines[ln - 1];
    if (!hasIdentifierMatch(lineText, term, 1)) continue;
    if (!preferDecl) return ln;
    const decl = /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??:/.exec(lineText);
    if (decl?.[1] === term) return ln;
    fallbackLine ??= ln;
  }
  return fallbackLine;
}

/** Tokenize prose into clickable files and hover-interactive symbols/fields mapped to exact code lines. */
export function tokenizeRichHighlights(
  text: string,
  options: RichHighlightOptions
): RichTextSegment[] {
  if (!text) return [];

  const uniqueFiles = dedupeStrings(options.candidateFiles);
  const baseCount = new Map<string, number>();
  for (const file of uniqueFiles) {
    const base = basename(file);
    baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
  }
  const fileMap = new Map<string, string>();
  for (const file of uniqueFiles) {
    const base = basename(file);
    if (base.includes(".") && base.length >= 4 && baseCount.get(base) === 1) {
      fileMap.set(base, file);
    }
  }
  for (const file of uniqueFiles) {
    fileMap.set(file, file);
  }
  const fileTokens = [...fileMap.entries()]
    .map(([token, file]) => ({ token, file, isExact: token.includes("/") }))
    .sort((a, b) => b.token.length - a.token.length || Number(b.isExact) - Number(a.isExact));

  const targetFile = options.targetFile || undefined;
  const targetNode =
    targetFile && options.graph
      ? options.graph.nodes.find((node) => node.id === targetFile)
      : undefined;
  type LocalSymbolEntry = NonNullable<typeof targetNode>["symbols"][number];
  const symbolsByName = new Map<string, LocalSymbolEntry[]>();
  for (const sym of targetNode?.symbols ?? []) {
    const bucket = symbolsByName.get(sym.name);
    if (bucket) bucket.push(sym);
    else symbolsByName.set(sym.name, [sym]);
  }
  for (const bucket of symbolsByName.values()) {
    if (bucket.length > 1) {
      bucket.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
    }
  }

  const parseNearbyLineHint = (
    tokenStart: number,
    tokenEnd: number
  ): { startLine: number; endLine: number } | undefined => {
    const after = text.slice(tokenEnd, Math.min(text.length, tokenEnd + 22));
    const afterMatch = /^[\s()（）]*:?L(\d+)(?:\s*[-–~—]\s*(\d+))?/.exec(after);
    if (afterMatch) {
      const startLine = Number(afterMatch[1]);
      const endLine = afterMatch[2] ? Number(afterMatch[2]) : startLine;
      if (Number.isFinite(startLine) && startLine >= 1) {
        return { startLine, endLine: Math.max(startLine, endLine) };
      }
    }
    const before = text.slice(Math.max(0, tokenStart - 26), tokenStart);
    const beforeMatch = /L(\d+)(?:\s*[-–~—]\s*(\d+))?[\s（(\-–:：]*$/.exec(before);
    if (beforeMatch) {
      const startLine = Number(beforeMatch[1]);
      const endLine = beforeMatch[2] ? Number(beforeMatch[2]) : startLine;
      if (Number.isFinite(startLine) && startLine >= 1) {
        return { startLine, endLine: Math.max(startLine, endLine) };
      }
    }
    return undefined;
  };

  const rangeDistance = (
    sym: { startLine: number; endLine: number },
    range: { startLine: number; endLine: number }
  ): number => {
    if (sym.endLine >= range.startLine && sym.startLine <= range.endLine) return 0;
    return sym.endLine < range.startLine
      ? range.startLine - sym.endLine
      : sym.startLine - range.endLine;
  };

  let enclosingContainerCtx: LocalSymbolEntry | undefined =
    targetNode && options.focusRange
      ? targetNode.symbols.find(
          (sym) =>
            (sym.kind === "class" || sym.kind === "interface") &&
            sym.endLine >= options.focusRange!.startLine &&
            sym.startLine <= options.focusRange!.endLine
        )
      : undefined;
  let enclosingExplicit = false;

  const resolveLocalSymbol = (
    name: string,
    tokenStart: number,
    tokenEnd: number
  ): LocalSymbolEntry | undefined => {
    const candidates = symbolsByName.get(name);
    if (!candidates?.length) return undefined;
    if (candidates.length === 1) return candidates[0];

    const lineHint = parseNearbyLineHint(tokenStart, tokenEnd);
    const focus = options.focusRange;
    const container = enclosingContainerCtx;

    let best = candidates[0];
    let bestScore = -Infinity;
    for (const sym of candidates) {
      let score = 0;
      if (lineHint) {
        const dist = rangeDistance(sym, lineHint);
        if (dist === 0) {
          score += 1000 - Math.abs(sym.startLine - lineHint.startLine) * 0.01;
        } else {
          score -= Math.min(500, dist);
        }
      }
      if (
        container &&
        container !== sym &&
        sym.startLine >= container.startLine &&
        sym.endLine <= container.endLine
      ) {
        score += enclosingExplicit ? 600 : 250;
      }
      if (focus) {
        const dist = rangeDistance(sym, focus);
        if (dist === 0) {
          score += 200;
          if (sym.startLine >= focus.startLine && sym.startLine <= focus.endLine) {
            score += 40;
          }
        } else {
          score -= Math.min(180, dist * 0.15);
        }
      }
      // Small deterministic tie-breaker favoring earlier declaration
      score -= sym.startLine * 1e-6;
      if (score > bestScore) {
        bestScore = score;
        best = sym;
      }
    }
    return best;
  };

  // Cross-file symbol definition map for concise hover glosses on domain types/classes (e.g. EventBus, AdbRunner).
  const upstreamFiles = new Set<string>();
  if (targetFile && options.graph) {
    for (const edge of options.graph.edges) {
      if (edge.source === targetFile) upstreamFiles.add(edge.target);
    }
  }
  const crossFileSymbolMap = new Map<
    string,
    { file: string; startLine: number; endLine: number; kind: SymbolKind; signature?: string; score: number }
  >();
  if (options.graph) {
    for (const gNode of options.graph.nodes) {
      if (gNode.id === targetFile || isNoisePath(gNode.id)) continue;
      const isUpstream = upstreamFiles.has(gNode.id);
      for (const sym of gNode.symbols) {
        if (sym.name.length < 3) continue;
        const score = (isUpstream ? 10 : 0) + (sym.kind === "class" || sym.kind === "interface" ? 4 : sym.exported ? 2 : 0);
        const existing = crossFileSymbolMap.get(sym.name);
        if (!existing || score > existing.score) {
          crossFileSymbolMap.set(sym.name, {
            file: gNode.id,
            startLine: sym.startLine,
            endLine: sym.endLine,
            kind: sym.kind,
            signature: sym.signature,
            score
          });
        }
      }
    }
  }

  const SPECIAL_METHOD_GLOSS: Record<string, string> = {
    __init__: "类构造方法（初始化实例状态）",
    __enter__: "上下文管理器入口钩子",
    __exit__: "上下文管理器退出清理钩子",
    __call__: "对象可调用入口",
    constructor: "类构造方法（初始化实例状态）"
  };

  const formatSymbolKindCn = (kind: SymbolKind): string => {
    switch (kind) {
      case "class": return "类";
      case "interface": return "接口";
      case "type": return "类型";
      case "function": return "函数";
      case "method": return "方法";
      case "const": return "常量";
      default: return "符号";
    }
  };

  const fileLines = options.fileContent ? options.fileContent.split(/\r?\n/) : [];
  const lineSnippetAt = (lineNo?: number): string | undefined => {
    if (!lineNo || lineNo < 1 || lineNo > fileLines.length) return undefined;
    const raw = fileLines[lineNo - 1]?.trim();
    if (!raw) return undefined;
    return raw.length > 72 ? `${raw.slice(0, 69)}…` : raw;
  };
  const buildLocalSymbolGloss = (sym: { name: string; kind: SymbolKind; startLine: number; endLine: number; signature?: string }): string => {
    const special = SPECIAL_METHOD_GLOSS[sym.name];
    const role = special ?? `${formatSymbolKindCn(sym.kind)} ${sym.name}`;
    const sig = sym.signature ? ` · ${sym.signature.slice(0, 72)}` : "";
    const loc = targetFile ? `${basename(targetFile)}:L${sym.startLine}${sym.endLine > sym.startLine ? `–${sym.endLine}` : ""}` : `L${sym.startLine}`;
    return `${role}（${loc}${sig}）· 点击在代码区跳转并高亮`;
  };
  const buildFieldGloss = (term: string, refLine: number): string => {
    const cross = crossFileSymbolMap.get(term);
    if (cross) {
      const sig = cross.signature ? ` · ${cross.signature.slice(0, 68)}` : "";
      return `${formatSymbolKindCn(cross.kind)} ${term} · 定义于 ${cross.file}:L${cross.startLine}${sig} · 当前文件 L${refLine} 引用 · 点击跳转并高亮`;
    }
    const special = SPECIAL_METHOD_GLOSS[term];
    const excerpt = lineSnippetAt(refLine);
    const detail = special ?? (excerpt ? `L${refLine}: ${excerpt}` : `${targetFile ? basename(targetFile) : ""}:L${refLine}`);
    return `${term} · ${detail} · 点击在代码区跳转并高亮`;
  };
  const declaredFieldNames = new Set<string>();
  for (const line of fileLines) {
    const m = /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??:/.exec(line);
    if (m?.[1]) declaredFieldNames.add(m[1]);
  }

  const findIdentifierLine = (
    term: string,
    preferRange?: { startLine: number; endLine: number }
  ): number | undefined => {
    if (!fileLines.length) return undefined;
    const preferDecl = declaredFieldNames.has(term);
    if (preferRange) {
      const hit = findLineInRange(
        fileLines,
        term,
        preferRange.startLine,
        preferRange.endLine,
        preferDecl
      );
      if (hit !== undefined) return hit;
    }
    if (options.focusRange) {
      const hit = findLineInRange(
        fileLines,
        term,
        options.focusRange.startLine,
        options.focusRange.endLine,
        preferDecl
      );
      if (hit !== undefined) return hit;
    }
    return findLineInRange(fileLines, term, 1, fileLines.length, preferDecl);
  };

  const segments: RichTextSegment[] = [];
  let plainStart = 0;
  let pos = 0;
  let lastFileMention: { file: string; endPos: number } | undefined;
  let activeSymbolCtx =
    targetNode && options.focusRange
      ? targetNode.symbols.find(
          (sym) =>
            sym.endLine >= options.focusRange!.startLine &&
            sym.startLine <= options.focusRange!.endLine
        )
      : undefined;

  const pushPlainUpTo = (end: number) => {
    if (end > plainStart) {
      segments.push({ text: text.slice(plainStart, end) });
    }
  };

  while (pos < text.length) {
    // 1. File paths / distinctive unique basenames (with optional :line or :Lstart–end suffix)
    let matchedFile: { token: string; file: string } | null = null;
    for (const candidate of fileTokens) {
      if (pos + candidate.token.length > text.length) continue;
      if (!text.startsWith(candidate.token, pos)) continue;
      const leftChar = pos > 0 ? text[pos - 1] : undefined;
      const rightChar =
        pos + candidate.token.length < text.length
          ? text[pos + candidate.token.length]
          : undefined;
      const leftOk = candidate.isExact
        ? isExactPathLeftBoundaryChar(leftChar)
        : isTokenBoundaryChar(leftChar);
      if (leftOk && isTokenBoundaryChar(rightChar)) {
        matchedFile = { token: candidate.token, file: candidate.file };
        break;
      }
    }
    if (matchedFile) {
      const afterFilePos = pos + matchedFile.token.length;
      const colonLineMatch = /^:L?(\d{1,6})(?:\s*[-–~—]\s*L?(\d{1,6}))?(?![A-Za-z0-9_$])/.exec(
        text.slice(afterFilePos)
      );
      pushPlainUpTo(pos);
      if (colonLineMatch) {
        const startLine = Number(colonLineMatch[1]);
        const endLine = colonLineMatch[2]
          ? Math.max(startLine, Number(colonLineMatch[2]))
          : startLine;
        const fullText = matchedFile.token + colonLineMatch[0];
        const rangeStr = endLine > startLine ? `L${startLine}–${endLine}` : `L${startLine}`;
        segments.push({
          text: fullText,
          file: matchedFile.file,
          kind: "file",
          gloss: `点击跳转到 ${matchedFile.file}:${rangeStr}`,
          hoverTarget:
            startLine >= 1 && startLine <= 200_000
              ? {
                  file: matchedFile.file,
                  line: startLine,
                  endLine,
                  term: "",
                  kind: "line"
                }
              : undefined
        });
        pos = afterFilePos + colonLineMatch[0].length;
      } else {
        segments.push({
          text: matchedFile.token,
          file: matchedFile.file,
          kind: "file"
        });
        pos = afterFilePos;
      }
      lastFileMention = { file: matchedFile.file, endPos: pos };
      plainStart = pos;
      continue;
    }

    // 1.5 Standalone line / line-range references (`L151–179`, `L298`, `第 151–179 行`)
    const ch = text[pos];
    const prev = pos > 0 ? text[pos - 1] : undefined;
    if ((ch === "L" && !isIdentChar(prev)) || ch === "第") {
      const slice = text.slice(pos);
      const lineMatch =
        ch === "L"
          ? /^L(\d{1,6})(?:\s*[-–~—]\s*L?(\d{1,6}))?(?![A-Za-z0-9_$])/.exec(slice)
          : /^第\s*(\d{1,6})(?:\s*[-–~—至到]\s*(\d{1,6}))?\s*行/.exec(slice);
      if (lineMatch) {
        const startLine = Number(lineMatch[1]);
        const endLine = lineMatch[2]
          ? Math.max(startLine, Number(lineMatch[2]))
          : startLine;
        const between =
          lastFileMention && pos >= lastFileMention.endPos && pos - lastFileMention.endPos <= 6
            ? text.slice(lastFileMention.endPos, pos)
            : undefined;
        const resolvedFile =
          between !== undefined && /^[\s(（:：,，]*$/.test(between)
            ? lastFileMention!.file
            : targetFile;
        if (resolvedFile && startLine >= 1 && startLine <= 200_000) {
          const rangeStr = endLine > startLine ? `L${startLine}–${endLine}` : `L${startLine}`;
          const excerpt = resolvedFile === targetFile ? lineSnippetAt(startLine) : undefined;
          pushPlainUpTo(pos);
          segments.push({
            text: lineMatch[0],
            kind: "line",
            gloss: excerpt
              ? `点击跳转到 ${basename(resolvedFile)}:${rangeStr} · ${excerpt}`
              : `点击跳转到 ${resolvedFile}:${rangeStr}`,
            hoverTarget: {
              file: resolvedFile,
              line: startLine,
              endLine,
              term: "",
              kind: "line"
            }
          });
          pos += lineMatch[0].length;
          plainStart = pos;
          continue;
        }
      }
    }

    // 2/3/4. Identifiers & dotted Symbol.member
    if (isRichIdentStart(ch) && !isIdentChar(prev)) {
      let end = pos + 1;
      while (end < text.length && isIdentChar(text[end])) end++;
      const word = text.slice(pos, end);

      // 2. Dotted Symbol.member
      if (
        text[end] === "." &&
        isRichIdentStart(text[end + 1]) &&
        symbolsByName.has(word)
      ) {
        let memberEnd = end + 2;
        while (memberEnd < text.length && isIdentChar(text[memberEnd])) memberEnd++;
        const member = text.slice(end + 1, memberEnd);
        const sym = resolveLocalSymbol(word, pos, end)!;
        activeSymbolCtx = sym;
        if (sym.kind === "class" || sym.kind === "interface") {
          enclosingContainerCtx = sym;
          enclosingExplicit = true;
        }
        const memberSymbol = symbolsByName
          .get(member)
          ?.find(
            (candidate) =>
              candidate.startLine >= sym.startLine && candidate.endLine <= sym.endLine
          );
        const memberLine = memberSymbol
          ? memberSymbol.startLine
          : targetFile
            ? (findLineInRange(fileLines, member, sym.startLine, sym.endLine, true) ??
                sym.startLine)
            : undefined;
        pushPlainUpTo(pos);
        segments.push({
          text: `${word}.${member}`,
          kind: "field",
          gloss: memberSymbol
            ? buildLocalSymbolGloss(memberSymbol)
            : memberLine !== undefined
              ? buildFieldGloss(member, memberLine)
              : undefined,
          hoverTarget:
            targetFile && memberLine !== undefined
              ? {
                  file: targetFile,
                  line: memberLine,
                  endLine: memberSymbol?.endLine ?? memberLine,
                  term: member,
                  kind: memberSymbol ? "symbol" : "field"
                }
              : undefined
        });
        pos = memberEnd;
        plainStart = pos;
        continue;
      }

      // 3. Known symbol from graph
      if (word.length >= 2 && symbolsByName.has(word)) {
        const sym = resolveLocalSymbol(word, pos, end)!;
        activeSymbolCtx = sym;
        if (sym.kind === "class" || sym.kind === "interface") {
          enclosingContainerCtx = sym;
          enclosingExplicit = true;
        }
        pushPlainUpTo(pos);
        segments.push({
          text: word,
          kind: "symbol",
          gloss: buildLocalSymbolGloss(sym),
          hoverTarget: targetFile
            ? {
                file: targetFile,
                line: sym.startLine,
                endLine: sym.endLine,
                term: sym.name,
                kind: "symbol"
              }
            : undefined
        });
        pos = end;
        plainStart = pos;
        continue;
      }

      // 4. Standalone field/property/identifier in target file (or cross-file CodeGraph symbol)
      if (
        targetFile &&
        fileLines.length > 0 &&
        (word.length >= 2 || declaredFieldNames.has(word)) &&
        !/^L\d+$/.test(word) &&
        !TERM_STOPWORDS.has(word.toLowerCase())
      ) {
        let foundLine = activeSymbolCtx
          ? findLineInRange(
              fileLines,
              word,
              activeSymbolCtx.startLine,
              activeSymbolCtx.endLine,
              true
            )
          : undefined;

        if (
          foundLine === undefined &&
          word.length >= 4 &&
          (/[a-z][A-Z]/.test(word) ||
            /^[A-Z][A-Za-z0-9]+$/.test(word) ||
            word.includes("_") ||
            declaredFieldNames.has(word))
        ) {
          foundLine = findIdentifierLine(
            word,
            activeSymbolCtx
              ? { startLine: activeSymbolCtx.startLine, endLine: activeSymbolCtx.endLine }
              : undefined
          );
        }

        if (foundLine !== undefined) {
          pushPlainUpTo(pos);
          segments.push({
            text: word,
            kind: "field",
            gloss: buildFieldGloss(word, foundLine),
            hoverTarget: {
              file: targetFile,
              line: foundLine,
              endLine: foundLine,
              term: word,
              kind: "field"
            }
          });
          pos = end;
          plainStart = pos;
          continue;
        }
      }

      // 5. Cross-file CodeGraph symbol mentioned in narration even when current file excerpt isn't loaded yet
      if (word.length >= 3 && crossFileSymbolMap.has(word)) {
        const cross = crossFileSymbolMap.get(word)!;
        const sig = cross.signature ? ` · ${cross.signature.slice(0, 68)}` : "";
        pushPlainUpTo(pos);
        segments.push({
          text: word,
          kind: "symbol",
          gloss: `${formatSymbolKindCn(cross.kind)} ${word} · 定义于 ${cross.file}:L${cross.startLine}${sig} · 点击打开定义位置并高亮`,
          hoverTarget: {
            file: cross.file,
            line: cross.startLine,
            endLine: cross.endLine,
            term: word,
            kind: "symbol"
          }
        });
        pos = end;
        plainStart = pos;
        continue;
      }

      pos = end;
      continue;
    }

    pos += 1;
  }

  pushPlainUpTo(text.length);
  return segments.length ? segments : [{ text }];
}
