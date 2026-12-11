import ts from "typescript";
import type { LanguageKind, SymbolInfo, SymbolKind } from "@thought-tour/shared";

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

const MAX_SIGNATURE_LEN = 120;

function collapseSignature(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SIGNATURE_LEN) return collapsed;
  return collapsed.slice(0, MAX_SIGNATURE_LEN - 1) + "…";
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

function formatSignatureParams(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  sourceFile: ts.SourceFile
): string {
  const parts = params.map((param) => param.getText(sourceFile).replace(/\s+/g, " ").trim());
  return `(${parts.join(", ")})`;
}

function extractTsFunctionSignature(
  node: ts.SignatureDeclarationBase,
  sourceFile: ts.SourceFile,
  arrow = false
): string {
  const paramsText = formatSignatureParams(node.parameters, sourceFile);
  if (node.type) {
    const returnText = node.type.getText(sourceFile).replace(/\s+/g, " ").trim();
    return collapseSignature(`${paramsText}${arrow ? " => " : ": "}${returnText}`);
  }
  return collapseSignature(paramsText);
}

function extractTsInterfaceSignature(
  node: ts.InterfaceDeclaration,
  sourceFile: ts.SourceFile
): string {
  const members: string[] = [];
  for (const member of node.members) {
    if (member.name) {
      members.push(member.name.getText(sourceFile).replace(/\s+/g, " ").trim());
    } else if (ts.isCallSignatureDeclaration(member) || ts.isIndexSignatureDeclaration(member)) {
      members.push(member.getText(sourceFile).replace(/\s+/g, " ").trim());
    }
    if (members.length >= 6) break;
  }
  if (!members.length) return "{}";
  const more = node.members.length > 6 ? ", ..." : "";
  return collapseSignature(`{ ${members.join(", ")}${more} }`);
}

function extractTsTypeAliasSignature(
  node: ts.TypeAliasDeclaration,
  sourceFile: ts.SourceFile
): string {
  if (ts.isTypeLiteralNode(node.type)) {
    const members: string[] = [];
    for (const member of node.type.members) {
      if (member.name) {
        members.push(member.name.getText(sourceFile).replace(/\s+/g, " ").trim());
      }
      if (members.length >= 6) break;
    }
    if (members.length) {
      const more = node.type.members.length > 6 ? ", ..." : "";
      return collapseSignature(`{ ${members.join(", ")}${more} }`);
    }
  }
  return collapseSignature(node.type.getText(sourceFile));
}

function extractTsClassSignature(
  node: ts.ClassDeclaration,
  sourceFile: ts.SourceFile
): string {
  const name = node.name?.text ?? "class";
  const heritage = node.heritageClauses?.[0]?.getText(sourceFile).replace(/\s+/g, " ").trim();
  const methods: string[] = [];
  for (const member of node.members) {
    if (ts.isMethodDeclaration(member) && member.name) {
      methods.push(member.name.getText(sourceFile).replace(/\s+/g, " ").trim());
    }
    if (methods.length >= 4) break;
  }
  const head = heritage ? `class ${name} ${heritage}` : `class ${name}`;
  return collapseSignature(methods.length ? `${head} { ${methods.join(", ")} }` : head);
}

function collectBoundNames(nameNode: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
    return;
  }
  for (const el of nameNode.elements) {
    if (ts.isOmittedExpression(el)) continue;
    collectBoundNames(el.name, out);
  }
}

function collectFunctionScopeShadowed(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  body: ts.Node | undefined,
  parentShadowed: Set<string>
): Set<string> {
  const next = new Set(parentShadowed);
  for (const param of params) {
    collectBoundNames(param.name, next);
  }
  if (!body) return next;
  const scanDecls = (node: ts.Node): void => {
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassExpression(node)
    ) {
      return;
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      next.add(node.name.text);
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      collectBoundNames(node.name, next);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBoundNames(node.variableDeclaration.name, next);
    }
    ts.forEachChild(node, scanDecls);
  };
  if (ts.isBlock(body)) {
    for (const stmt of body.statements) scanDecls(stmt);
  }
  return next;
}

function isInsideTypeContext(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isTypeNode(cur) || ts.isTypeReferenceNode(cur) || ts.isExpressionWithTypeArguments(cur)) {
      if (ts.isExpressionWithTypeArguments(cur) && ts.isHeritageClause(cur.parent)) {
        return cur.parent.token === ts.SyntaxKind.ImplementsKeyword;
      }
      return true;
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCallExpression(cur)) {
      return false;
    }
    cur = cur.parent;
  }
  return false;
}

function classifyIdentifierUsage(
  usageNode: ts.Node,
  isTypeOnlyBinding?: boolean
): ExtractedSymbolRef["kind"] {
  if (isTypeOnlyBinding || isInsideTypeContext(usageNode)) {
    return "type";
  }
  const parent = usageNode.parent;
  if (parent && (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === usageNode) {
    return "call";
  }
  if (parent && ts.isTaggedTemplateExpression(parent) && parent.tag === usageNode) {
    return "call";
  }
  return "reference";
}

function isNonReferenceIdentifier(id: ts.Identifier): boolean {
  const parent = id.parent;
  if (!parent) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === id) return true;
  if (ts.isJsxAttribute(parent) && parent.name === id) return true;
  if (ts.isBindingElement(parent) && (parent.propertyName === id || parent.name === id)) return true;
  if (
    (ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === id
  ) {
    return true;
  }
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
    parent.name === id
  ) {
    return true;
  }
  if (
    (ts.isLabeledStatement(parent) ||
      ts.isBreakStatement(parent) ||
      ts.isContinueStatement(parent)) &&
    parent.label === id
  ) {
    return true;
  }
  return false;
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
  const importedBindingsByLocal = new Map<string, ExtractedImportBinding>();

  function pushSymbol(
    name: string,
    kind: SymbolKind,
    node: ts.Node,
    exported: boolean,
    signature?: string
  ): void {
    const startLine = getLineNumber(sourceFile, node.getStart(sourceFile));
    const endLine = getLineNumber(sourceFile, node.getEnd());
    symbols.push({
      name,
      kind,
      startLine,
      endLine,
      exported,
      ...(signature ? { signature } : {})
    });
  }

  function recordBinding(binding: ExtractedImportBinding): ExtractedImportBinding {
    if (!importedBindingsByLocal.has(binding.localName)) {
      importedBindingsByLocal.set(binding.localName, binding);
    }
    return binding;
  }

  function visit(node: ts.Node, topLevel: boolean): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings: ExtractedImportBinding[] = [];
      const clause = node.importClause;
      const clauseTypeOnly = Boolean(clause?.isTypeOnly);
      if (clause?.name) {
        bindings.push(recordBinding({
          localName: clause.name.text,
          importedName: "default",
          ...(clauseTypeOnly ? { isTypeOnly: true } : {})
        }));
      }
      if (clause?.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push(recordBinding({
            localName: clause.namedBindings.name.text,
            importedName: "*",
            ...(clauseTypeOnly ? { isTypeOnly: true } : {})
          }));
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            const isTypeOnly = clauseTypeOnly || spec.isTypeOnly;
            bindings.push(recordBinding({
              localName: spec.name.text,
              importedName: (spec.propertyName ?? spec.name).text,
              ...(isTypeOnly ? { isTypeOnly: true } : {})
            }));
          }
        }
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        kind: "import",
        ...(bindings.length ? { bindings } : {})
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const bindings: ExtractedImportBinding[] = [];
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const spec of node.exportClause.elements) {
          const importedName = (spec.propertyName ?? spec.name).text;
          const isTypeOnly = Boolean(node.isTypeOnly || spec.isTypeOnly);
          bindings.push({
            localName: spec.name.text,
            importedName,
            ...(isTypeOnly ? { isTypeOnly: true } : {})
          });
        }
      } else if (node.exportClause && ts.isNamespaceExport(node.exportClause)) {
        bindings.push({
          localName: node.exportClause.name.text,
          importedName: "*",
          ...(node.isTypeOnly ? { isTypeOnly: true } : {})
        });
      }
      imports.push({
        specifier: node.moduleSpecifier.text,
        kind: "export",
        ...(bindings.length ? { bindings } : {})
      });
    } else if (ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      const bindings: ExtractedImportBinding[] = [
        recordBinding({ localName: node.name.text, importedName: "*" })
      ];
      imports.push({ specifier: node.moduleReference.expression.text, kind: "require", bindings });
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
        pushSymbol(
          node.name.text,
          "function",
          node,
          hasExportModifier(node),
          extractTsFunctionSignature(node, sourceFile)
        );
      } else if (ts.isClassDeclaration(node) && node.name) {
        pushSymbol(
          node.name.text,
          "class",
          node,
          hasExportModifier(node),
          extractTsClassSignature(node, sourceFile)
        );
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            pushSymbol(
              `${node.name.text}.${member.name.text}`,
              "method",
              member,
              hasExportModifier(node),
              extractTsFunctionSignature(member, sourceFile)
            );
          }
        }
      } else if (ts.isInterfaceDeclaration(node)) {
        pushSymbol(
          node.name.text,
          "interface",
          node,
          hasExportModifier(node),
          extractTsInterfaceSignature(node, sourceFile)
        );
      } else if (ts.isTypeAliasDeclaration(node)) {
        pushSymbol(
          node.name.text,
          "type",
          node,
          hasExportModifier(node),
          extractTsTypeAliasSignature(node, sourceFile)
        );
      } else if (ts.isVariableStatement(node)) {
        const exported = hasExportModifier(node);
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            if (
              ts.isArrowFunction(decl.initializer) ||
              ts.isFunctionExpression(decl.initializer)
            ) {
              pushSymbol(
                decl.name.text,
                "function",
                node,
                exported,
                extractTsFunctionSignature(decl.initializer, sourceFile, ts.isArrowFunction(decl.initializer))
              );
            } else if (exported) {
              const sig = decl.type
                ? `: ${collapseSignature(decl.type.getText(sourceFile))}`
                : `= ${collapseSignature(decl.initializer.getText(sourceFile).slice(0, 100))}`;
              pushSymbol(decl.name.text, "const", node, true, collapseSignature(sig));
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

  const symbolRefs: ExtractedSymbolRef[] = [];
  if (importedBindingsByLocal.size > 0) {
    const dedup = new Map<string, ExtractedSymbolRef>();

    const recordRef = (ref: ExtractedSymbolRef) => {
      const key = `${ref.enclosingSymbol ?? ""}\0${ref.localName}\0${ref.memberName ?? ""}\0${ref.kind}`;
      const existing = dedup.get(key);
      if (!existing || ref.line < existing.line) {
        dedup.set(key, ref);
      }
    };

    const walkRefs = (
      node: ts.Node,
      enclosingSymbol: string | undefined,
      shadowed: Set<string>
    ): void => {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        return;
      }

      if (ts.isFunctionDeclaration(node)) {
        const nextEnclosing = node.name ? node.name.text : enclosingSymbol;
        const nextShadowed = collectFunctionScopeShadowed(node.parameters, node.body, shadowed);
        ts.forEachChild(node, (child) => walkRefs(child, nextEnclosing, nextShadowed));
        return;
      }
      if (ts.isClassDeclaration(node)) {
        const className = node.name?.text;
        const nextEnclosing = className ?? enclosingSymbol;
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
            const methodEnclosing = className ? `${className}.${member.name.text}` : member.name.text;
            const nextShadowed = collectFunctionScopeShadowed(member.parameters, member.body, shadowed);
            ts.forEachChild(member, (child) => walkRefs(child, methodEnclosing, nextShadowed));
          } else {
            walkRefs(member, nextEnclosing, shadowed);
          }
        }
        for (const clause of node.heritageClauses ?? []) {
          walkRefs(clause, nextEnclosing, shadowed);
        }
        return;
      }
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const nextShadowed = collectFunctionScopeShadowed(node.parameters, node.body, shadowed);
        ts.forEachChild(node, (child) => walkRefs(child, enclosingSymbol, nextShadowed));
        return;
      }
      if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const nextEnclosing = node.name.text;
        const nextShadowed = new Set(shadowed);
        for (const tp of node.typeParameters ?? []) nextShadowed.add(tp.name.text);
        ts.forEachChild(node, (child) => walkRefs(child, nextEnclosing, nextShadowed));
        return;
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !enclosingSymbol) {
        const nextEnclosing = node.name.text;
        if (node.type) walkRefs(node.type, nextEnclosing, shadowed);
        if (node.initializer) walkRefs(node.initializer, nextEnclosing, shadowed);
        return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression) && !shadowed.has(node.expression.text)) {
          const binding = importedBindingsByLocal.get(node.expression.text);
          if (binding && binding.importedName === "*") {
            recordRef({
              localName: binding.localName,
              memberName: node.name.text,
              enclosingSymbol,
              kind: classifyIdentifierUsage(node, binding.isTypeOnly),
              line: getLineNumber(sourceFile, node.getStart(sourceFile))
            });
            return;
          }
        }
        walkRefs(node.expression, enclosingSymbol, shadowed);
        return;
      }
      if (ts.isQualifiedName(node)) {
        if (ts.isIdentifier(node.left) && !shadowed.has(node.left.text)) {
          const binding = importedBindingsByLocal.get(node.left.text);
          if (binding && binding.importedName === "*") {
            recordRef({
              localName: binding.localName,
              memberName: node.right.text,
              enclosingSymbol,
              kind: "type",
              line: getLineNumber(sourceFile, node.getStart(sourceFile))
            });
            return;
          }
        }
        walkRefs(node.left, enclosingSymbol, shadowed);
        return;
      }
      if (ts.isIdentifier(node)) {
        if (!shadowed.has(node.text) && !isNonReferenceIdentifier(node)) {
          const binding = importedBindingsByLocal.get(node.text);
          if (binding) {
            recordRef({
              localName: binding.localName,
              enclosingSymbol,
              kind: classifyIdentifierUsage(node, binding.isTypeOnly),
              line: getLineNumber(sourceFile, node.getStart(sourceFile))
            });
          }
        }
        return;
      }

      ts.forEachChild(node, (child) => walkRefs(child, enclosingSymbol, shadowed));
    };

    for (const statement of sourceFile.statements) {
      walkRefs(statement, undefined, new Set());
    }
    symbolRefs.push(...dedup.values());
  }

  return {
    imports,
    symbols,
    ...(symbolRefs.length ? { symbolRefs } : {})
  };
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
      const parsed = /^\s*([.\p{L}\p{N}_]+|\*)(?:\s+as\s+([\p{L}_][\p{L}\p{N}_]*))?/u.exec(item);
      const name = parsed?.[1];
      if (!name) continue;
      const localName = parsed?.[2] ?? name;
      if (!parent) imports.push({ specifier: name, kind: "import" });
      else if (name === "*") imports.push({ specifier: parent, kind: "import", bindings: [{ localName: "*", importedName: "*" }] });
      else imports.push({
        specifier: parent + (parent.endsWith(".") ? "" : ".") + name,
        fallback: parent,
        kind: "import",
        bindings: [{ localName, importedName: name }]
      });
    }
  }

  const pyLines = cleaned.split(/\r?\n/);
  for (const [i, line] of pyLines.entries()) {
    if (!line.trim()) continue;
    const indent = [...(/^[ \t]*/.exec(line)?.[0] ?? "")].reduce((size, char) =>
      char === "\t" ? size + 8 - size % 8 : size + 1, 0);
    if (!continuation) {
      while (scopes.length && scopes.at(-1)!.indent >= indent) scopes.pop();
    }
    for (const scope of scopes) scope.symbol.endLine = i + 1;
    const definition = continuation ? null : /^\s*(async[ \t]+def|def|class)[ \t]+([\p{L}_][\p{L}\p{N}_]*)(.*)/u.exec(line);
    if (definition) {
      const tail = definition[3]?.replace(/:\s*$/, "").trim();
      const signature = tail ? collapseSignature(tail) : undefined;
      const symbol: SymbolInfo = {
        name: definition[2],
        kind: definition[1] === "class" ? "class" : scopes.at(-1)?.symbol.kind === "class" ? "method" : "function",
        startLine: i + 1, endLine: i + 1, exported: !definition[2].startsWith("_"),
        ...(signature ? { signature } : {})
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
    const rawHeader = line.replace(/\{\s*$/, "").trim();
    const signature = func
      ? collapseSignature(rawHeader.slice(rawHeader.indexOf("(", func[1] ? rawHeader.indexOf(")") + 1 : 0)))
      : collapseSignature(`${type?.[2] ?? "type"} ${name}`);
    symbols.push({
      name,
      kind: func ? (func[1] ? "method" : "function") : type?.[2] === "interface" ? "interface" : "type",
      startLine: i + 1, endLine, exported: /^\p{Lu}/u.test(name),
      ...(signature ? { signature } : {})
    });
  }
  return { imports, symbols };
}

const MAX_JVM_SYMBOLS = 40;
const JAVA_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "new",
  "throw",
  "synchronized",
  "else",
  "try",
  "assert",
  "super",
  "this"
]);

function findBlockEndLine(lines: readonly string[], startIndex: number): number {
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
      // Single-expression or interface declaration without a body block.
      const next = lines[j + 1]?.trimStart() ?? "";
      if (!next.startsWith("{")) {
        return j + 1;
      }
    }
  }
  return startIndex + 1;
}

function extractParenSignature(lines: readonly string[], startIndex: number): string | undefined {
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

function extractJvmMetadata(content: string, language: "kotlin" | "java"): FileMetadata {
  const cleaned = content.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    mask
  );

  const pkgMatch = /^[ \t]*package[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]*;?/m.exec(cleaned);
  const packageName = pkgMatch?.[1];

  const imports: ExtractedImport[] = [];
  const importRe =
    /^[ \t]*import[ \t]+(?:static[ \t]+)?([A-Za-z_][A-Za-z0-9_.*]*)(?:[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?[ \t]*;?/gm;
  for (const match of cleaned.matchAll(importRe)) {
    const specifier = match[1].replace(/\s+/g, "");
    const alias = match[2];
    if (!specifier) continue;
    if (specifier.endsWith(".*")) {
      imports.push({ specifier, kind: "import" });
    } else {
      const lastDot = specifier.lastIndexOf(".");
      const importedName = lastDot >= 0 ? specifier.slice(lastDot + 1) : specifier;
      const fallback = lastDot >= 0 ? specifier.slice(0, lastDot) : undefined;
      imports.push({
        specifier,
        ...(fallback ? { fallback } : {}),
        kind: "import",
        bindings: [{ localName: alias ?? importedName, importedName }]
      });
    }
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const ktTypeRe =
    /^[ \t]*((?:(?:public|private|protected|internal|open|abstract|final|sealed|data|inner|enum|annotation|value|companion)[ \t]+)*)(class|interface|object|typealias)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const ktFunRe =
    /^[ \t]*((?:(?:public|private|protected|internal|override|open|abstract|final|suspend|inline|noinline|crossinline|operator|infix|tailrec|external|actual|expect)[ \t]+)*)fun[ \t]+(?:<[^>{]+>[ \t]+)?(?:[A-Za-z_][A-Za-z0-9_<>,.?*\s]*\.)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/;
  const javaTypeRe =
    /^[ \t]*((?:(?:public|protected|private|abstract|static|final|sealed|non-sealed|strictfp)[ \t]+)*)(class|interface|enum|record|@interface)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const javaMethodRe =
    /^[ \t]*((?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)[ \t]+)*)(?:<[^>{]+>[ \t]+)?(?:(?:[A-Za-z_][A-Za-z0-9_.<>\[\], ?]*)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\([^;]*\)(?:[ \t]+throws[ \t]+[^{;]+)?[ \t]*\{/;

  let braceDepth = 0;
  for (let i = 0; i < lines.length && symbols.length < MAX_JVM_SYMBOLS; i++) {
    const line = lines[i];
    const depthBefore = braceDepth;

    if (language === "kotlin") {
      const typeMatch = ktTypeRe.exec(line);
      if (typeMatch) {
        const mods = typeMatch[1] ?? "";
        const kw = typeMatch[2];
        const name = typeMatch[3];
        const kind: SymbolKind =
          kw === "interface" ? "interface" : kw === "typealias" ? "type" : "class";
        symbols.push({
          name,
          kind,
          startLine: i + 1,
          endLine: findBlockEndLine(lines, i),
          exported: !/\b(?:private|internal)\b/.test(mods),
          signature: kw === "typealias" ? collapseSignature(line.trim()) : kw
        });
      } else if (line.includes("(")) {
        const funMatch = ktFunRe.exec(line);
        if (funMatch) {
          const mods = funMatch[1] ?? "";
          const name = funMatch[2];
          const sig = extractParenSignature(lines, i);
          symbols.push({
            name,
            kind: depthBefore > 0 ? "method" : "function",
            startLine: i + 1,
            endLine: findBlockEndLine(lines, i),
            exported: !/\b(?:private|internal)\b/.test(mods),
            ...(sig ? { signature: sig } : {})
          });
        }
      }
    } else {
      const typeMatch = javaTypeRe.exec(line);
      if (typeMatch) {
        const mods = typeMatch[1] ?? "";
        const kw = typeMatch[2];
        const name = typeMatch[3];
        const kind: SymbolKind = kw === "interface" || kw === "@interface" ? "interface" : "class";
        symbols.push({
          name,
          kind,
          startLine: i + 1,
          endLine: findBlockEndLine(lines, i),
          exported: !/\bprivate\b/.test(mods),
          signature: kw
        });
      } else if (depthBefore > 0 && line.includes("(")) {
        const methodMatch = javaMethodRe.exec(line);
        if (methodMatch) {
          const mods = methodMatch[1] ?? "";
          const name = methodMatch[2];
          if (!JAVA_CONTROL_KEYWORDS.has(name)) {
            const sig = extractParenSignature(lines, i);
            symbols.push({
              name,
              kind: "method",
              startLine: i + 1,
              endLine: findBlockEndLine(lines, i),
              exported: !/\bprivate\b/.test(mods),
              ...(sig ? { signature: sig } : {})
            });
          }
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return {
    imports,
    symbols,
    ...(packageName ? { packageName } : {})
  };
}

const MAX_NATIVE_SYMBOLS = 40;
const CPP_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "sizeof",
  "decltype",
  "alignof",
  "static_assert",
  "else",
  "do",
  "try",
  "delete",
  "new"
]);
const CS_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "foreach",
  "while",
  "switch",
  "catch",
  "lock",
  "using",
  "fixed",
  "return",
  "throw",
  "new",
  "typeof",
  "nameof",
  "sizeof",
  "when",
  "else",
  "try"
]);

function hasBraceBody(lines: readonly string[], startIndex: number): boolean {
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

function extractCCppMetadata(content: string): FileMetadata {
  const tokenPattern =
    /R"([^(\s]{0,16})\([\s\S]*?\)\1"|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  const uncommented = content.replace(tokenPattern, (token) => (token.startsWith("/") ? mask(token) : token));
  const cleaned = content.replace(tokenPattern, mask);

  const imports: ExtractedImport[] = [];
  for (const match of uncommented.matchAll(/^[ \t]*#[ \t]*include[ \t]*(?:"([^"\r\n]+)"|<([^>\r\n]+)>)/gm)) {
    const specifier = (match[1] ?? match[2] ?? "").trim().replace(/\\/g, "/");
    if (specifier) {
      imports.push({ specifier, kind: "import" });
    }
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const cTypeRe =
    /^[ \t]*(?:template[ \t]*<[^>{]+>[ \t]*)?(class|struct|union|enum(?:[ \t]+(?:class|struct))?)[ \t]+(?:(?:__declspec\([^)]*\)|alignas\([^)]*\)|[A-Z_][A-Z0-9_]*_(?:API|EXPORT))[ \t]+)*([A-Za-z_][A-Za-z0-9_]*)\b/;
  const cTypedefRe = /^[ \t]*typedef[ \t]+[^;{}\r\n]+?\b([A-Za-z_][A-Za-z0-9_]*)[ \t]*;/;
  const cppUsingAliasRe = /^[ \t]*using[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/;
  const cppFuncRe =
    /^[ \t]*((?:(?:static|inline|constexpr|consteval|virtual|explicit|extern|friend|typename|unsigned|signed|long|short|const|volatile)[ \t]+)*)(?:(?:[A-Za-z_~][A-Za-z0-9_:<>*&\s]*?)[ \t*&]+)?((?:[A-Za-z_][A-Za-z0-9_]*::)*~?[A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/;

  let braceDepth = 0;
  const typeEndDepths: number[] = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const inTypeBody = typeEndDepths.length > 0;

    if (!trimmed.startsWith("#")) {
      const typeMatch = cTypeRe.exec(line);
      if (typeMatch && hasBraceBody(lines, i)) {
        const kw = typeMatch[1];
        const name = typeMatch[2];
        const isEnum = kw.startsWith("enum");
        symbols.push({
          name,
          kind: isEnum ? "type" : "class",
          startLine: i + 1,
          endLine: findBlockEndLine(lines, i),
          exported: true,
          signature: kw
        });
        if (!isEnum) {
          typeEndDepths.push(braceDepth);
        }
      } else {
        const aliasMatch = cTypedefRe.exec(line) ?? cppUsingAliasRe.exec(line);
        if (aliasMatch) {
          symbols.push({
            name: aliasMatch[1],
            kind: "type",
            startLine: i + 1,
            endLine: i + 1,
            exported: true,
            signature: collapseSignature(line.trim())
          });
        } else if (line.includes("(")) {
          const fnMatch = cppFuncRe.exec(line);
          if (fnMatch && hasBraceBody(lines, i)) {
            const mods = fnMatch[1] ?? "";
            const fullName = fnMatch[2];
            const bareName = fullName.includes("::") ? fullName.slice(fullName.lastIndexOf("::") + 2) : fullName;
            if (!CPP_CONTROL_KEYWORDS.has(bareName) && !bareName.startsWith("~")) {
              const sig = extractParenSignature(lines, i);
              symbols.push({
                name: fullName,
                kind: inTypeBody || fullName.includes("::") ? "method" : "function",
                startLine: i + 1,
                endLine: findBlockEndLine(lines, i),
                exported: !/\bstatic\b/.test(mods),
                ...(sig ? { signature: sig } : {})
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
        while (typeEndDepths.length > 0 && typeEndDepths[typeEndDepths.length - 1] >= braceDepth) {
          typeEndDepths.pop();
        }
      }
    }
  }

  return { imports, symbols };
}

function extractCSharpMetadata(content: string): FileMetadata {
  const cleaned = content.replace(
    /"""[\s\S]*?"""|(?:@\$|\$@|@)"(?:""|[^"])*"|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    mask
  );

  const nsMatch = /^[ \t]*namespace[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]*(?:\{|;)/m.exec(cleaned);
  const packageName = nsMatch?.[1];

  const imports: ExtractedImport[] = [];
  const usingRe =
    /^[ \t]*(?:global[ \t]+)?using[ \t]+(?:(static)[ \t]+)?(?:([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*)?([A-Za-z_][A-Za-z0-9_.]*)[ \t]*;/gm;
  for (const match of cleaned.matchAll(usingRe)) {
    const isStatic = Boolean(match[1]);
    const alias = match[2];
    const target = match[3]?.trim();
    if (!target) continue;
    if (isStatic || alias) {
      const lastDot = target.lastIndexOf(".");
      const importedName = lastDot >= 0 ? target.slice(lastDot + 1) : target;
      const fallback = lastDot >= 0 ? target.slice(0, lastDot) : undefined;
      imports.push({
        specifier: target,
        ...(fallback ? { fallback } : {}),
        kind: "import",
        bindings: [{ localName: alias ?? importedName, importedName }]
      });
    } else {
      imports.push({ specifier: `${target}.*`, kind: "import" });
    }
  }

  const symbols: SymbolInfo[] = [];
  const lines = cleaned.split(/\r?\n/);
  const csTypeRe =
    /^[ \t]*((?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|ref|unsafe|new|file)[ \t]+)*)(class|interface|struct|record(?:[ \t]+(?:class|struct))?|enum|delegate)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const csMethodRe =
    /^[ \t]*((?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial)[ \t]+)*)(?:(?:[A-Za-z_][A-Za-z0-9_.<>?, \[\]]*)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:<[^>{]+>[ \t]*)?\([^;{}]*\)?(?:[ \t]+where[ \t]+[^{;]+)?[ \t]*(?:\{|=>|$)/;

  let braceDepth = 0;
  const typeEndDepths: number[] = [];

  for (let i = 0; i < lines.length && symbols.length < MAX_NATIVE_SYMBOLS; i++) {
    const line = lines[i];
    const inTypeBody = typeEndDepths.length > 0;

    const typeMatch = csTypeRe.exec(line);
    if (
      typeMatch &&
      (typeMatch[2] === "delegate" || typeMatch[2].startsWith("record") || hasBraceBody(lines, i))
    ) {
      const mods = typeMatch[1] ?? "";
      const kw = typeMatch[2].replace(/\s+/g, " ");
      const name = typeMatch[3];
      const kind: SymbolKind =
        kw === "interface" ? "interface" : kw === "enum" || kw === "delegate" ? "type" : "class";
      const hasBody = kw !== "delegate" && hasBraceBody(lines, i);
      symbols.push({
        name,
        kind,
        startLine: i + 1,
        endLine: hasBody ? findBlockEndLine(lines, i) : i + 1,
        exported: !/\b(?:private|file)\b/.test(mods),
        signature: kw
      });
      if (hasBody) {
        typeEndDepths.push(braceDepth);
      }
    } else if (inTypeBody && line.includes("(")) {
      const methodMatch = csMethodRe.exec(line);
      if (methodMatch && (line.includes("=>") || hasBraceBody(lines, i))) {
        const mods = methodMatch[1] ?? "";
        const name = methodMatch[2];
        if (!CS_CONTROL_KEYWORDS.has(name)) {
          const sig = extractParenSignature(lines, i);
          symbols.push({
            name,
            kind: "method",
            startLine: i + 1,
            endLine: findBlockEndLine(lines, i),
            exported: !/\bprivate\b/.test(mods),
            ...(sig ? { signature: sig } : {})
          });
        }
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (typeEndDepths.length > 0 && typeEndDepths[typeEndDepths.length - 1] >= braceDepth) {
          typeEndDepths.pop();
        }
      }
    }
  }

  return {
    imports,
    symbols,
    ...(packageName ? { packageName } : {})
  };
}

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

function extractRustMetadata(content: string): FileMetadata {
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

function findEnclosingFn(symbols: readonly SymbolInfo[], lineNum: number): string | undefined {
  let best: SymbolInfo | undefined;
  for (const s of symbols) {
    if (s.kind !== "function" && s.kind !== "method") continue;
    if (lineNum >= s.startLine && lineNum <= s.endLine) {
      if (!best || s.endLine - s.startLine <= best.endLine - best.startLine) best = s;
    }
  }
  return best?.name;
}

const POLYGLOT_CONTROL_WORDS = new Set([
  "if", "else", "for", "while", "switch", "case", "return", "guard", "defer",
  "catch", "try", "throw", "throws", "new", "function", "class", "struct",
  "enum", "protocol", "actor", "extension", "mixin", "trait", "interface",
  "module", "def", "end", "do", "yield", "async", "await", "import", "export",
  "require", "require_relative", "include", "use", "namespace", "echo", "print"
]);

function extractSwiftMetadata(content: string): FileMetadata {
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

function extractDartMetadata(content: string): FileMetadata {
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

function extractPhpMetadata(content: string): FileMetadata {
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

function extractRubyMetadata(content: string): FileMetadata {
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
  if (language === "rust") {
    return extractRustMetadata(content);
  }
  if (language === "kotlin" || language === "java") {
    return extractJvmMetadata(content, language);
  }
  if (language === "c" || language === "cpp") {
    return extractCCppMetadata(content);
  }
  if (language === "csharp") {
    return extractCSharpMetadata(content);
  }
  if (language === "swift") {
    return extractSwiftMetadata(content);
  }
  if (language === "dart") {
    return extractDartMetadata(content);
  }
  if (language === "php") {
    return extractPhpMetadata(content);
  }
  if (language === "ruby") {
    return extractRubyMetadata(content);
  }
  return { imports: [], symbols: [] };
}
