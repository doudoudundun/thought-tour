import type { SymbolInfo, SymbolKind } from "@thought-tour/shared";
import {
  extractParenSignature,
  findBlockEndLine,
  hasBraceBody,
  mask,
  MAX_NATIVE_SYMBOLS,
  type ExtractedImport,
  type ExtractedImportBinding,
  type ExtractedSymbolRef,
  type FileMetadata
} from "./helpers.js";

const RUST_CONTROL_KEYWORDS = new Set([
  "if", "else", "match", "for", "while", "loop", "return", "break", "continue",
  "where", "unsafe", "async", "move", "in", "as", "ref", "mut", "let", "const",
  "static", "pub", "crate", "super", "self", "Self", "impl", "trait", "struct",
  "enum", "type", "fn", "mod", "use", "extern", "dyn", "true", "false"
]);

function expandRustUseTree(prefix: string, body: string): Array<{ path: string; alias?: string }> {
  const out: Array<{ path: string; alias?: string }> = [];
  const trimmed = body.trim();
  if (!trimmed) return out;

  // Split top-level comma-separated segments respecting nested `{ ... }`.
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = trimmed.slice(start).trim();
  if (tail) parts.push(tail);

  for (const part of parts) {
    if (!part) continue;
    const braceIdx = part.indexOf("{");
    if (braceIdx >= 0 && part.endsWith("}")) {
      const subPrefix = part.slice(0, braceIdx).replace(/::\s*$/, "").trim();
      const inner = part.slice(braceIdx + 1, -1);
      const joinedPrefix = prefix && subPrefix ? `${prefix}::${subPrefix}` : prefix || subPrefix;
      out.push(...expandRustUseTree(joinedPrefix, inner));
      continue;
    }
    const asMatch = /^(.+?)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(part);
    const rawTarget = (asMatch ? asMatch[1] : part).trim();
    const alias = asMatch ? asMatch[2] : undefined;
    if (rawTarget === "self") {
      if (prefix) out.push({ path: prefix, ...(alias ? { alias } : {}) });
    } else {
      const fullPath = prefix ? `${prefix}::${rawTarget}` : rawTarget;
      out.push({ path: fullPath, ...(alias ? { alias } : {}) });
    }
  }
  return out;
}

export function extractRustMetadata(content: string): FileMetadata {
  // Mask raw strings r#"..."#, regular strings, char literals (not lifetimes), and comments while preserving newlines.
  const cleaned = content.replace(
    /b?r(#*)"[\s\S]*?"\1|b?"(?:\\.|[^"\\\r\n])*"|b?'(?:\\.|[^'\\\r\n])'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    mask
  );

  const imports: ExtractedImport[] = [];
  const importsBySpec = new Map<string, ExtractedImport>();
  const pushRustImport = (
    specifier: string,
    kind: "import" | "export",
    binding?: ExtractedImportBinding,
    fallback?: string
  ) => {
    const key = `${kind}:${specifier}:${fallback ?? ""}`;
    let existing = importsBySpec.get(key);
    if (!existing) {
      existing = {
        specifier,
        ...(fallback ? { fallback } : {}),
        kind,
        ...(binding ? { bindings: [binding] } : {})
      };
      importsBySpec.set(key, existing);
      imports.push(existing);
      return;
    }
    if (binding) {
      existing.bindings ??= [];
      if (!existing.bindings.some((b) => b.localName === binding.localName && b.importedName === binding.importedName)) {
        existing.bindings.push(binding);
      }
    }
  };

  // `mod foo;` declarations link directly to sibling module files (`foo.rs` or `foo/mod.rs`).
  const modDeclRe = /^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*;/gm;
  for (const match of cleaned.matchAll(modDeclRe)) {
    const modName = match[1];
    pushRustImport(`self::${modName}`, "import", { localName: modName, importedName: "*" });
  }

  // `use ...;` and `pub use ...;` statements (including multiline braced groups).
  const useRe = /^[ \t]*(pub(?:\([^)]*\))?[ \t]+)?use[ \t]+([\s\S]*?);/gm;
  for (const match of cleaned.matchAll(useRe)) {
    const isReexport = Boolean(match[1]);
    const tree = match[2].replace(/\s+/g, " ").trim();
    const expanded = expandRustUseTree("", tree);
    for (const item of expanded) {
      const normalized = item.path.replace(/^::/, "");
      const segments = normalized.split("::").filter(Boolean);
      if (segments.length < 2) continue;
      const last = segments[segments.length - 1];
      const parent = segments.slice(0, -1).join("::");
      const localName = item.alias && item.alias !== "_" ? item.alias : last === "*" ? segments[segments.length - 2] : last;
      const binding: ExtractedImportBinding | undefined =
        item.alias === "_"
          ? undefined
          : last === "*"
            ? { localName, importedName: "*" }
            : { localName, importedName: last };
      // Specifier points to the module path (e.g. `crate::config`) with fallback to full path if `last` is itself a submodule.
      pushRustImport(parent, isReexport ? "export" : "import", binding, last !== "*" ? normalized : undefined);
    }
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const rsTypeRe =
    /^[ \t]*(pub(?:\([^)]*\))?[ \t]+)?(?:unsafe[ \t]+)?(struct|enum|trait|type)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const rsImplRe =
    /^[ \t]*(?:unsafe[ \t]+)?impl(?:<[^>]*>)?[ \t]+(?:(?:[A-Za-z_][A-Za-z0-9_:<>]*)[ \t]+for[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)\b/;
  const rsFnRe =
    /^[ \t]*(pub(?:\([^)]*\))?[ \t]+)?(?:(?:default|const|async|unsafe|extern(?:\s+"[^"]*")?)[ \t]+)*fn[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const rsConstRe =
    /^[ \t]*(pub(?:\([^)]*\))?[ \t]+)?(?:const|static(?:[ \t]+mut)?)[ \t]+([A-Z_][A-Z0-9_]*)[ \t]*:/;
  const rsMacroRe = /^[ \t]*macro_rules![ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;

  let braceDepth = 0;
  const implStack: Array<{ name: string; depth: number }> = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const activeImpl = implStack[implStack.length - 1];

    const implMatch = rsImplRe.exec(line);
    if (implMatch && hasBraceBody(lines, i)) {
      implStack.push({ name: implMatch[1], depth: braceDepth });
    } else {
      const fnMatch = rsFnRe.exec(line);
      if (fnMatch) {
        const exported = Boolean(fnMatch[1]);
        const name = fnMatch[2];
        const sig = extractParenSignature(lines, i);
        const isMethod = Boolean(activeImpl);
        const endLine = hasBraceBody(lines, i) ? findBlockEndLine(lines, i) : i + 1;
        symbols.push({
          name: isMethod ? `${activeImpl.name}.${name}` : name,
          kind: isMethod ? "method" : "function",
          startLine: i + 1,
          endLine,
          exported,
          ...(sig ? { signature: sig } : {})
        });
      } else {
        const typeMatch = rsTypeRe.exec(line);
        if (typeMatch) {
          const exported = Boolean(typeMatch[1]);
          const kw = typeMatch[2];
          const name = typeMatch[3];
          const kind: SymbolKind =
            kw === "trait" ? "interface" : kw === "struct" ? "class" : "type";
          const hasBody = kw !== "type" && hasBraceBody(lines, i);
          symbols.push({
            name,
            kind,
            startLine: i + 1,
            endLine: hasBody ? findBlockEndLine(lines, i) : i + 1,
            exported,
            signature: kw
          });
        } else if (!activeImpl) {
          const constMatch = rsConstRe.exec(line);
          if (constMatch) {
            symbols.push({
              name: constMatch[2],
              kind: "const",
              startLine: i + 1,
              endLine: i + 1,
              exported: Boolean(constMatch[1]),
              signature: "const"
            });
          } else {
            const macroMatch = rsMacroRe.exec(line);
            if (macroMatch) {
              symbols.push({
                name: macroMatch[1],
                kind: "function",
                startLine: i + 1,
                endLine: findBlockEndLine(lines, i),
                exported: true,
                signature: "macro_rules!"
              });
            }
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (implStack.length > 0 && implStack[implStack.length - 1].depth >= braceDepth) {
          implStack.pop();
        }
      }
    }
  }

  // Extract symbol references for imported identifiers so Rust participates in symbolEdges & Call Hierarchy.
  const importedNames = new Set<string>();
  for (const imp of imports) {
    for (const binding of imp.bindings ?? []) {
      importedNames.add(binding.localName);
    }
  }

  const symbolRefs: ExtractedSymbolRef[] = [];
  if (importedNames.size > 0) {
    const fnRanges = symbols.filter((s) => s.kind === "function" || s.kind === "method");
    const findEnclosing = (lineNum: number): string | undefined => {
      let best: SymbolInfo | undefined;
      for (const s of fnRanges) {
        if (lineNum >= s.startLine && lineNum <= s.endLine) {
          if (!best || s.endLine - s.startLine <= best.endLine - best.startLine) best = s;
        }
      }
      return best?.name;
    };

    const refRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:::([A-Za-z_][A-Za-z0-9_]*))?\b/g;
    for (let i = 0; i < lines.length && symbolRefs.length < 300; i++) {
      const line = lines[i];
      if (/^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:use|mod)\b/.test(line)) continue;
      const lineNum = i + 1;
      const enclosingSymbol = findEnclosing(lineNum);
      refRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = refRe.exec(line)) !== null) {
        const localName = m[1];
        if (!importedNames.has(localName) || RUST_CONTROL_KEYWORDS.has(localName)) continue;
        const memberName = m[2];
        const after = line.slice(m.index + m[0].length).trimStart();
        const kind: ExtractedSymbolRef["kind"] = after.startsWith("(")
          ? "call"
          : /^[A-Z]/.test(memberName ?? localName)
            ? "type"
            : "reference";
        symbolRefs.push({
          localName,
          ...(memberName ? { memberName } : {}),
          ...(enclosingSymbol ? { enclosingSymbol } : {}),
          kind,
          line: lineNum
        });
        if (symbolRefs.length >= 300) break;
      }
    }
  }

  return {
    imports,
    symbols,
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
}
