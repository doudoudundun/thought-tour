import type { SymbolInfo } from "@thought-tour/shared";

export interface ExtractedImportBinding {
  localName: string;
  importedName: string;
  isTypeOnly?: boolean;
}

export interface ExtractedImport {
  specifier: string;
  fallback?: string;
  kind: "import" | "export" | "require";
  bindings?: ExtractedImportBinding[];
}

export interface ExtractedSymbolRef {
  localName: string;
  memberName?: string;
  enclosingSymbol?: string;
  kind: "call" | "type" | "reference";
  line: number;
}

export interface FileMetadata {
  imports: ExtractedImport[];
  symbols: SymbolInfo[];
  symbolRefs?: ExtractedSymbolRef[];
  packageName?: string;
}

export const MAX_SIGNATURE_LEN = 120;
export const MAX_NATIVE_SYMBOLS = 40;

export function collapseSignature(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SIGNATURE_LEN) return collapsed;
  return collapsed.slice(0, MAX_SIGNATURE_LEN - 1) + "…";
}

export function mask(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

export function findBlockEndLine(lines: readonly string[], startIndex: number): number {
  let braces = 0;
  let parens = 0;
  let seenOpenBrace = false;

  for (let j = startIndex; j < Math.min(lines.length, startIndex + 1200); j++) {
    const line = lines[j];
    for (const ch of line) {
      if (ch === "(") parens++;
      else if (ch === ")") parens = Math.max(0, parens - 1);
      else if (ch === "{") {
        braces++;
        seenOpenBrace = true;
      } else if (ch === "}") {
        braces--;
        if (seenOpenBrace && braces <= 0) {
          return j + 1;
        }
      }
    }
    if (!seenOpenBrace && parens === 0 && j > startIndex) {
      return startIndex + 1;
    }
    if (!seenOpenBrace && parens === 0 && !line.trimEnd().endsWith(")")) {
      const next = lines[j + 1]?.trimStart() ?? "";
      if (!next.startsWith("{")) {
        return j + 1;
      }
    }
  }
  return startIndex + 1;
}

export function extractParenSignature(lines: readonly string[], startIndex: number): string | undefined {
  let collected = "";
  let depth = 0;
  let started = false;
  for (let j = startIndex; j < Math.min(lines.length, startIndex + 8); j++) {
    for (const ch of lines[j]) {
      if (!started) {
        if (ch === "(") {
          started = true;
          depth = 1;
          collected += ch;
        }
      } else {
        collected += ch;
        if (ch === "(") depth++;
        else if (ch === ")") {
          depth--;
          if (depth === 0) {
            return collapseSignature(collected);
          }
        }
      }
    }
    if (started) collected += " ";
  }
  return undefined;
}

export function hasBraceBody(lines: readonly string[], startIndex: number): boolean {
  let parens = 0;
  for (let j = startIndex; j < Math.min(lines.length, startIndex + 5); j++) {
    for (const ch of lines[j]) {
      if (ch === "(") parens++;
      else if (ch === ")") parens = Math.max(0, parens - 1);
      else if (ch === ";" && parens === 0) return false;
      else if (ch === "{" && parens === 0) return true;
    }
  }
  return false;
}

export function findEnclosingFn(symbols: readonly SymbolInfo[], lineNum: number): string | undefined {
  let best: SymbolInfo | undefined;
  for (const s of symbols) {
    if (s.kind !== "function" && s.kind !== "method") continue;
    if (lineNum >= s.startLine && lineNum <= s.endLine) {
      if (!best || s.endLine - s.startLine <= best.endLine - best.startLine) best = s;
    }
  }
  return best?.name;
}
