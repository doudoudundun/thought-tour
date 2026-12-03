import ts from "typescript";
import type { LanguageKind, SymbolInfo, SymbolKind } from "@thought-tour/shared";

export interface ExtractedImport {
  specifier: string;
  fallback?: string;
  kind: "import" | "export" | "require";
}

export interface FileMetadata {
  imports: ExtractedImport[];
  symbols: SymbolInfo[];
}

function getLineNumber(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  return (
    modifiers?.some(
      (mod) =>
        mod.kind === ts.SyntaxKind.ExportKeyword ||
        mod.kind === ts.SyntaxKind.DefaultKeyword
    ) ?? false
  );
}

function scriptKindForFile(relPath: string): ts.ScriptKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function extractTsJsMetadata(relPath: string, content: string): FileMetadata {
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(relPath)
  );

  const imports: ExtractedImport[] = [];
  const symbols: SymbolInfo[] = [];

  function pushSymbol(name: string, kind: SymbolKind, node: ts.Node, exported: boolean): void {
    const startLine = getLineNumber(sourceFile, node.getStart(sourceFile));
    const endLine = getLineNumber(sourceFile, node.getEnd());
    symbols.push({ name, kind, startLine, endLine, exported });
  }

  function visit(node: ts.Node, topLevel: boolean): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, kind: "import" });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({ specifier: node.moduleSpecifier.text, kind: "export" });
    } else if (ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      imports.push({ specifier: node.moduleReference.expression.text, kind: "require" });
    } else if (ts.isCallExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        imports.push({ specifier: node.arguments[0].text, kind: "require" });
      } else if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        imports.push({ specifier: node.arguments[0].text, kind: "import" });
      }
    }

    if (topLevel) {
      if (ts.isFunctionDeclaration(node) && node.name) {
        pushSymbol(node.name.text, "function", node, hasExportModifier(node));
      } else if (ts.isClassDeclaration(node) && node.name) {
        pushSymbol(node.name.text, "class", node, hasExportModifier(node));
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            pushSymbol(
              `${node.name.text}.${member.name.text}`,
              "method",
              member,
              hasExportModifier(node)
            );
          }
        }
      } else if (ts.isInterfaceDeclaration(node)) {
        pushSymbol(node.name.text, "interface", node, hasExportModifier(node));
      } else if (ts.isTypeAliasDeclaration(node)) {
        pushSymbol(node.name.text, "type", node, hasExportModifier(node));
      } else if (ts.isVariableStatement(node)) {
        const exported = hasExportModifier(node);
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            if (
              ts.isArrowFunction(decl.initializer) ||
              ts.isFunctionExpression(decl.initializer)
            ) {
              pushSymbol(decl.name.text, "function", node, exported);
            } else if (exported) {
              pushSymbol(decl.name.text, "const", node, true);
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, false));
  }

  for (const statement of sourceFile.statements) {
    visit(statement, true);
  }

  return { imports, symbols };
}

function mask(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

function extractPythonMetadata(content: string): FileMetadata {
  const cleaned = content.replace(/("""|'{3})[\s\S]*?\1|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|#[^\r\n]*/g, mask);
  const imports: ExtractedImport[] = [];
  const symbols: SymbolInfo[] = [];
  const scopes: Array<{ indent: number; symbol: SymbolInfo }> = [];
  let continuation = 0;

  for (const match of cleaned.matchAll(/^[ \t]*(?:from[ \t]+([.\p{L}\p{N}_]+)[ \t]+)?import[ \t]*(\([\s\S]*?\)|(?:\\\r?\n|[^\r\n])*)/gmu)) {
    const parent = match[1];
    for (const item of match[2].replace(/\\\r?\n/g, "").replace(/[()]/g, "").split(",")) {
      const name = /^\s*([.\p{L}\p{N}_]+|\*)/u.exec(item)?.[1];
      if (!name) continue;
      if (!parent) imports.push({ specifier: name, kind: "import" });
      else if (name === "*") imports.push({ specifier: parent, kind: "import" });
      else imports.push({ specifier: parent + (parent.endsWith(".") ? "" : ".") + name, fallback: parent, kind: "import" });
    }
  }

  for (const [i, line] of cleaned.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const indent = [...(/^[ \t]*/.exec(line)?.[0] ?? "")].reduce((size, char) =>
      char === "\t" ? size + 8 - size % 8 : size + 1, 0);
    if (!continuation) {
      while (scopes.length && scopes.at(-1)!.indent >= indent) scopes.pop();
    }
    for (const scope of scopes) scope.symbol.endLine = i + 1;
    const definition = continuation ? null : /^\s*(async[ \t]+def|def|class)[ \t]+([\p{L}_][\p{L}\p{N}_]*)/u.exec(line);
    if (definition) {
      const symbol: SymbolInfo = {
        name: definition[2],
        kind: definition[1] === "class" ? "class" : scopes.at(-1)?.symbol.kind === "class" ? "method" : "function",
        startLine: i + 1, endLine: i + 1, exported: !definition[2].startsWith("_")
      };
      symbols.push(symbol);
      scopes.push({ indent, symbol });
    }
    for (const char of line) {
      if ("([{".includes(char)) continuation++;
      else if (")]}".includes(char)) continuation = Math.max(0, continuation - 1);
    }
  }
  return { imports, symbols };
}

function extractGoMetadata(content: string): FileMetadata {
  const imports: ExtractedImport[] = [];
  const symbols: SymbolInfo[] = [];
  const literals = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60[^\x60]*\x60|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
  const uncommented = content.replace(literals, (token) => token.startsWith("/") ? mask(token) : token);
  const code = content.replace(literals, mask);

  for (const match of code.matchAll(/^[ \t]*import\b/gm)) {
    const source = uncommented.slice(match.index + match[0].length);
    const block = /^[ \t]*\(/.exec(source);
    const tail = block ? source.slice(block[0].length) : source;
    const spec = /\s*(?:[\p{L}\p{N}_.]+[ \t]+)?(?:"((?:\\.|[^"\\\r\n])*)"|\x60([^\x60]*)\x60)[ \t]*;?/uy;
    let found: RegExpExecArray | null;
    while ((found = spec.exec(tail))) {
      imports.push({ specifier: found[1] ?? found[2], kind: "import" });
      if (!block) break;
    }
  }

  const lines = code.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const func = /^func\s+(\([^)]*\)\s+)?([\p{L}_][\p{L}\p{N}_]*)\s*(?:\[[^\]]*\]\s*)?\(/u.exec(line);
    const type = /^type\s+([\p{L}_][\p{L}\p{N}_]*)\s+(struct|interface)\s*\{/u.exec(line);
    if (!func && !type) continue;
    const name = (func ?? type)![func ? 2 : 1];
    let endLine = i + 1;
    let braces = 0;
    let parens = 0;
    let seenBody = false;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === "(") parens++;
        if (ch === ")") parens--;
        if (ch === "{") {
          braces++;
          if (parens === 0) seenBody = true;
        }
        if (ch === "}") braces--;
      }
      endLine = j + 1;
      if ((seenBody && braces <= 0) || (!seenBody && parens === 0)) break;
    }
    symbols.push({
      name,
      kind: func ? (func[1] ? "method" : "function") : type?.[2] === "interface" ? "interface" : "type",
      startLine: i + 1, endLine, exported: /^\p{Lu}/u.test(name)
    });
  }
  return { imports, symbols };
}

export function extractFileMetadata(
  relPath: string,
  language: LanguageKind,
  content: string
): FileMetadata {
  if (language === "typescript" || language === "javascript") {
    return extractTsJsMetadata(relPath, content);
  }
  if (language === "python") {
    return extractPythonMetadata(content);
  }
  if (language === "go") {
    return extractGoMetadata(content);
  }
  return { imports: [], symbols: [] };
}
