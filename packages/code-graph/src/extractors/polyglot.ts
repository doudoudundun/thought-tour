import type { SymbolInfo, SymbolKind } from "@thought-tour/shared";
import {
  extractParenSignature,
  findBlockEndLine,
  findEnclosingFn,
  hasBraceBody,
  mask,
  MAX_NATIVE_SYMBOLS,
  type ExtractedImport,
  type ExtractedImportBinding,
  type ExtractedSymbolRef,
  type FileMetadata
} from "./helpers.js";

const POLYGLOT_CONTROL_WORDS = new Set([
  "if", "else", "for", "while", "switch", "case", "return", "guard", "defer",
  "catch", "try", "throw", "throws", "new", "function", "class", "struct",
  "enum", "protocol", "actor", "extension", "mixin", "trait", "interface",
  "module", "def", "end", "do", "yield", "async", "await", "import", "export",
  "require", "require_relative", "include", "use", "namespace", "echo", "print"
]);

export function extractSwiftMetadata(content: string): FileMetadata {
  const cleaned = content.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    mask
  );

  const imports: ExtractedImport[] = [];
  const importRe = /^[ \t]*(?:@testable[ \t]+)?import[ \t]+(?:(?:class|struct|enum|protocol|func|var|let|typealias)[ \t]+)?([A-Za-z_][A-Za-z0-9_.]*)/gm;
  for (const m of cleaned.matchAll(importRe)) {
    const spec = m[1];
    const lastSeg = spec.split(".").pop() || spec;
    imports.push({
      specifier: spec,
      kind: "import",
      bindings: [{ localName: lastSeg, importedName: "*" }]
    });
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const typeRe =
    /^[ \t]*(?:@[A-Za-z_][A-Za-z0-9_()]*(?:\s+)*)*(?:(public|open|internal|fileprivate|private)[ \t]+)?(?:final[ \t]+)?(class|struct|enum|protocol|actor|extension|typealias)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const fnRe =
    /^[ \t]*(?:@[A-Za-z_][A-Za-z0-9_()]*(?:\s+)*)*(?:(public|open|internal|fileprivate|private)[ \t]+)?(?:(?:static|class|override|mutating|nonmutating|final|convenience|required|async)[ \t]+)*func[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;

  let braceDepth = 0;
  const typeStack: Array<{ name: string; depth: number }> = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const activeType = typeStack[typeStack.length - 1];

    const typeMatch = typeRe.exec(line);
    if (typeMatch) {
      const vis = typeMatch[1];
      const kw = typeMatch[2];
      const name = typeMatch[3];
      const exported = vis !== "private" && vis !== "fileprivate";
      const hasBody = kw !== "typealias" && hasBraceBody(lines, i);
      const endLine = hasBody ? findBlockEndLine(lines, i) : i + 1;
      if (kw !== "extension") {
        const kind: SymbolKind =
          kw === "protocol" ? "interface" : kw === "typealias" || kw === "enum" ? "type" : "class";
        symbols.push({ name, kind, startLine: i + 1, endLine, exported, signature: kw });
      }
      if (hasBody) {
        typeStack.push({ name, depth: braceDepth });
      }
    } else {
      const fnMatch = fnRe.exec(line);
      if (fnMatch) {
        const vis = fnMatch[1];
        const name = fnMatch[2];
        const exported = vis !== "private" && vis !== "fileprivate";
        const sig = extractParenSignature(lines, i);
        const endLine = hasBraceBody(lines, i) ? findBlockEndLine(lines, i) : i + 1;
        symbols.push({
          name: activeType ? `${activeType.name}.${name}` : name,
          kind: activeType ? "method" : "function",
          startLine: i + 1,
          endLine,
          exported,
          ...(sig ? { signature: sig } : {})
        });
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (typeStack.length > 0 && typeStack[typeStack.length - 1].depth >= braceDepth) {
          typeStack.pop();
        }
      }
    }
  }

  const symbolRefs: ExtractedSymbolRef[] = [];
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?[ \t]*\(/g;
  for (let i = 0; i < lines.length && symbolRefs.length < 240; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:@testable[ \t]+)?import\b/.test(line) || fnRe.test(line)) continue;
    const lineNum = i + 1;
    const enclosingSymbol = findEnclosingFn(symbols, lineNum);
    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(line)) !== null) {
      const localName = m[1];
      if (POLYGLOT_CONTROL_WORDS.has(localName)) continue;
      const memberName = m[2];
      symbolRefs.push({
        localName,
        ...(memberName ? { memberName } : {}),
        ...(enclosingSymbol ? { enclosingSymbol } : {}),
        kind: "call",
        line: lineNum
      });
      if (symbolRefs.length >= 240) break;
    }
  }

  return {
    imports,
    symbols,
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
}

export function extractDartMetadata(content: string): FileMetadata {
  const cleaned = content.replace(
    /"""[\s\S]*?"""|'''[\s\S]*?'''|r?"(?:\\.|[^"\\\r\n])*"|r?'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    mask
  );

  const imports: ExtractedImport[] = [];
  const directiveRe =
    /^[ \t]*(import|export|part)[ \t]+['"]([^'"\r\n]+)['"](?:[ \t]+(?:deferred[ \t]+)?as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?(?:[ \t]+show[ \t]+([^;\r\n]+))?[^;]*;/gm;
  for (const m of content.matchAll(directiveRe)) {
    const dirKind = m[1] === "export" ? "export" : "import";
    const spec = m[2].trim();
    if (!spec || spec.startsWith("dart:")) continue;
    const alias = m[3];
    const showList = m[4]
      ? m[4]
          .split(",")
          .map((s) => s.trim())
          .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))
      : [];
    const bindings: ExtractedImportBinding[] = [];
    if (alias) {
      bindings.push({ localName: alias, importedName: "*" });
    }
    for (const sym of showList) {
      bindings.push({ localName: sym, importedName: sym });
    }
    if (!bindings.length) {
      const stem = spec.split("/").pop()?.replace(/\.dart$/i, "") || spec;
      bindings.push({ localName: stem, importedName: "*" });
    }
    imports.push({ specifier: spec, kind: dirKind, bindings });
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const typeRe =
    /^[ \t]*(?:(?:abstract|base|interface|final|sealed|mixin)[ \t]+)*(class|mixin|enum|extension|typedef)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const fnRe =
    /^[ \t]*(?:@[A-Za-z_][A-Za-z0-9_()]*(?:\s+)*)*(?:(?:static|external|factory|async)[ \t]+)*(?:[A-Za-z_][A-Za-z0-9_<>?, \t]*[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\([^)]*\)[ \t]*(?:async\*?|sync\*)?[ \t]*(?:\{|=>)/;

  let braceDepth = 0;
  const typeStack: Array<{ name: string; depth: number }> = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const activeType = typeStack[typeStack.length - 1];

    const typeMatch = typeRe.exec(line);
    if (typeMatch) {
      const kw = typeMatch[1];
      const name = typeMatch[2];
      const hasBody = kw !== "typedef" && hasBraceBody(lines, i);
      const endLine = hasBody ? findBlockEndLine(lines, i) : i + 1;
      const kind: SymbolKind = kw === "typedef" || kw === "enum" ? "type" : "class";
      symbols.push({
        name,
        kind,
        startLine: i + 1,
        endLine,
        exported: !name.startsWith("_"),
        signature: kw
      });
      if (hasBody) typeStack.push({ name, depth: braceDepth });
    } else {
      const fnMatch = fnRe.exec(line);
      if (fnMatch) {
        const name = fnMatch[1];
        if (!POLYGLOT_CONTROL_WORDS.has(name) && name !== activeType?.name) {
          const isMethod = Boolean(activeType);
          const isTopLevel = !activeType && braceDepth === 0;
          if (isMethod || isTopLevel) {
            const sig = extractParenSignature(lines, i);
            const endLine = hasBraceBody(lines, i) ? findBlockEndLine(lines, i) : i + 1;
            symbols.push({
              name: isMethod ? `${activeType!.name}.${name}` : name,
              kind: isMethod ? "method" : "function",
              startLine: i + 1,
              endLine,
              exported: !name.startsWith("_"),
              ...(sig ? { signature: sig } : {})
            });
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (typeStack.length > 0 && typeStack[typeStack.length - 1].depth >= braceDepth) {
          typeStack.pop();
        }
      }
    }
  }

  const symbolRefs: ExtractedSymbolRef[] = [];
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?[ \t]*\(/g;
  for (let i = 0; i < lines.length && symbolRefs.length < 240; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:import|export|part)\b/.test(line)) continue;
    const lineNum = i + 1;
    const enclosingSymbol = findEnclosingFn(symbols, lineNum);
    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(line)) !== null) {
      const localName = m[1];
      if (POLYGLOT_CONTROL_WORDS.has(localName)) continue;
      const memberName = m[2];
      symbolRefs.push({
        localName,
        ...(memberName ? { memberName } : {}),
        ...(enclosingSymbol ? { enclosingSymbol } : {}),
        kind: "call",
        line: lineNum
      });
      if (symbolRefs.length >= 240) break;
    }
  }

  return {
    imports,
    symbols,
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
}

export function extractPhpMetadata(content: string): FileMetadata {
  const cleaned = content.replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|#[^\r\n]*/g,
    mask
  );

  const nsMatch = /^[ \t]*namespace[ \t]+([A-Za-z_][A-Za-z0-9_\\]*)[ \t]*[;{]/m.exec(cleaned);
  const packageName = nsMatch ? nsMatch[1].replace(/\\+/g, ".") : undefined;

  const imports: ExtractedImport[] = [];
  const useRe = /^[ \t]*use[ \t]+(?:(?:function|const)[ \t]+)?\\?([A-Za-z_][A-Za-z0-9_\\]*)(?:[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?[ \t]*;/gm;
  for (const m of cleaned.matchAll(useRe)) {
    const fqcn = m[1].replace(/\\+/g, ".");
    const lastSeg = fqcn.split(".").pop() || fqcn;
    const localName = m[2] || lastSeg;
    imports.push({
      specifier: fqcn,
      kind: "import",
      bindings: [{ localName, importedName: lastSeg }]
    });
  }

  const reqRe = /\b(?:require|require_once|include|include_once)\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"\r\n]+)['"]\s*\)?/g;
  for (const m of content.matchAll(reqRe)) {
    const rawSpec = m[1].trim().replace(/^\//, "./");
    if (rawSpec) {
      imports.push({ specifier: rawSpec, kind: "require" });
    }
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const typeRe =
    /^[ \t]*(?:(?:final|abstract|readonly)[ \t]+)*(class|interface|trait|enum)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const fnRe =
    /^[ \t]*(?:(public|protected|private)[ \t]+)?(?:(?:static|final|abstract)[ \t]+)*function[ \t]+&?([A-Za-z_][A-Za-z0-9_]*)\b/;

  let braceDepth = 0;
  const typeStack: Array<{ name: string; depth: number }> = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const activeType = typeStack[typeStack.length - 1];

    const typeMatch = typeRe.exec(line);
    if (typeMatch) {
      const kw = typeMatch[1];
      const name = typeMatch[2];
      const hasBody = hasBraceBody(lines, i);
      const endLine = hasBody ? findBlockEndLine(lines, i) : i + 1;
      const kind: SymbolKind = kw === "interface" ? "interface" : kw === "enum" ? "type" : "class";
      symbols.push({ name, kind, startLine: i + 1, endLine, exported: true, signature: kw });
      if (hasBody) typeStack.push({ name, depth: braceDepth });
    } else {
      const fnMatch = fnRe.exec(line);
      if (fnMatch) {
        const vis = fnMatch[1];
        const name = fnMatch[2];
        const sig = extractParenSignature(lines, i);
        const endLine = hasBraceBody(lines, i) ? findBlockEndLine(lines, i) : i + 1;
        symbols.push({
          name: activeType ? `${activeType.name}.${name}` : name,
          kind: activeType ? "method" : "function",
          startLine: i + 1,
          endLine,
          exported: vis !== "private",
          ...(sig ? { signature: sig } : {})
        });
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (typeStack.length > 0 && typeStack[typeStack.length - 1].depth >= braceDepth) {
          typeStack.pop();
        }
      }
    }
  }

  const importedNames = new Set<string>();
  for (const imp of imports) {
    for (const b of imp.bindings ?? []) importedNames.add(b.localName);
  }
  const symbolRefs: ExtractedSymbolRef[] = [];
  if (importedNames.size > 0) {
    const refRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:::([A-Za-z_][A-Za-z0-9_]*))?\b/g;
    for (let i = 0; i < lines.length && symbolRefs.length < 240; i++) {
      const line = lines[i];
      if (/^[ \t]*(?:use|namespace)\b/.test(line)) continue;
      const lineNum = i + 1;
      const enclosingSymbol = findEnclosingFn(symbols, lineNum);
      refRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = refRe.exec(line)) !== null) {
        const localName = m[1];
        if (!importedNames.has(localName) || POLYGLOT_CONTROL_WORDS.has(localName)) continue;
        const memberName = m[2];
        const after = line.slice(m.index + m[0].length).trimStart();
        symbolRefs.push({
          localName,
          ...(memberName ? { memberName } : {}),
          ...(enclosingSymbol ? { enclosingSymbol } : {}),
          kind: after.startsWith("(") ? "call" : "type",
          line: lineNum
        });
        if (symbolRefs.length >= 240) break;
      }
    }
  }

  return {
    imports,
    symbols,
    ...(packageName ? { packageName } : {}),
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
}

export function extractRubyMetadata(content: string): FileMetadata {
  const cleaned = content.replace(
    /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|#[^\r\n]*/g,
    mask
  );

  const imports: ExtractedImport[] = [];
  const reqRe = /^[ \t]*(require_relative|require)[ \t]+(?:\([ \t]*)?['"]([^'"\r\n]+)['"]/gm;
  for (const m of content.matchAll(reqRe)) {
    const kind = m[1];
    const raw = m[2].trim();
    if (!raw) continue;
    const spec = kind === "require_relative" && !raw.startsWith(".") ? `./${raw}` : raw;
    const stem = raw.split("/").pop()?.replace(/\.rb$/i, "") || raw;
    const pascal = stem
      .split("_")
      .filter(Boolean)
      .map((s) => s[0].toUpperCase() + s.slice(1))
      .join("");
    const bindings: ExtractedImportBinding[] = [{ localName: stem, importedName: "*" }];
    if (pascal && pascal !== stem) {
      bindings.push({ localName: pascal, importedName: pascal });
    }
    imports.push({ specifier: spec, kind: "require", bindings });
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const blockStartRe = /^[ \t]*(?:class|module|def|if|unless|case|while|until|for|begin)\b/;
  const typeRe = /^[ \t]*(class|module)[ \t]+([A-Z][A-Za-z0-9_:]*)/;
  const defRe = /^[ \t]*def[ \t]+(?:self\.)?([A-Za-z_][A-Za-z0-9_?!]*)/;

  const stack: Array<{ kind: "type" | "def" | "other"; name?: string; symIdx?: number }> = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^end\b/.test(trimmed)) {
      const popped = stack.pop();
      if (popped?.symIdx !== undefined && symbols[popped.symIdx]) {
        symbols[popped.symIdx].endLine = i + 1;
      }
      continue;
    }

    const activeType = [...stack].reverse().find((s) => s.kind === "type")?.name;

    const typeMatch = typeRe.exec(line);
    if (typeMatch) {
      const name = typeMatch[2].split("::").pop() || typeMatch[2];
      const symIdx = symbols.length;
      symbols.push({
        name,
        kind: "class",
        startLine: i + 1,
        endLine: i + 1,
        exported: true,
        signature: typeMatch[1]
      });
      stack.push({ kind: "type", name, symIdx });
      continue;
    }

    const defMatch = defRe.exec(line);
    if (defMatch) {
      const name = defMatch[1];
      const sig = extractParenSignature(lines, i);
      const symIdx = symbols.length;
      symbols.push({
        name: activeType ? `${activeType}.${name}` : name,
        kind: activeType ? "method" : "function",
        startLine: i + 1,
        endLine: i + 1,
        exported: !name.startsWith("_"),
        ...(sig ? { signature: sig } : {})
      });
      if (!/;\s*end\b/.test(trimmed)) {
        stack.push({ kind: "def", name, symIdx });
      }
      continue;
    }

    if (blockStartRe.test(line) && !/;\s*end\b/.test(trimmed)) {
      stack.push({ kind: "other" });
    } else if (/\bdo\b(?:\s*\|[^|]*\|)?\s*$/.test(trimmed)) {
      stack.push({ kind: "other" });
    }
  }

  const symbolRefs: ExtractedSymbolRef[] = [];
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:(?:\.|::)([A-Za-z_][A-Za-z0-9_?!]*))?[ \t]*\(/g;
  for (let i = 0; i < lines.length && symbolRefs.length < 240; i++) {
    const line = lines[i];
    if (/^[ \t]*(?:require|require_relative|def|class|module)\b/.test(line)) continue;
    const lineNum = i + 1;
    const enclosingSymbol = findEnclosingFn(symbols, lineNum);
    callRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(line)) !== null) {
      const localName = m[1];
      if (POLYGLOT_CONTROL_WORDS.has(localName)) continue;
      const memberName = m[2];
      symbolRefs.push({
        localName,
        ...(memberName ? { memberName } : {}),
        ...(enclosingSymbol ? { enclosingSymbol } : {}),
        kind: "call",
        line: lineNum
      });
      if (symbolRefs.length >= 240) break;
    }
  }

  return {
    imports,
    symbols,
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
}
