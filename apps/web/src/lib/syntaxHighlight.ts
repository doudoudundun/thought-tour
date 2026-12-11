import type { LanguageKind } from "@thought-tour/shared";

export type SyntaxTokenKind =
  | "plain"
  | "kw"
  | "type"
  | "fn"
  | "prop"
  | "str"
  | "num"
  | "com"
  | "tag"
  | "attr"
  | "op";

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

const TS_KEYWORDS = new Set([
  "import",
  "from",
  "export",
  "default",
  "async",
  "await",
  "function",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "new",
  "class",
  "interface",
  "type",
  "enum",
  "namespace",
  "extends",
  "implements",
  "typeof",
  "keyof",
  "infer",
  "in",
  "of",
  "as",
  "is",
  "satisfies",
  "readonly",
  "private",
  "protected",
  "public",
  "static",
  "abstract",
  "declare",
  "yield",
  "void",
  "delete",
  "instanceof",
  "this",
  "super"
]);

const TS_LITERALS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);

const TS_BUILTIN_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "unknown",
  "never",
  "any",
  "object",
  "symbol",
  "bigint",
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Promise",
  "Array",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "ReadonlyArray",
  "ReactNode",
  "CSSProperties",
  "Error",
  "Date",
  "RegExp"
]);

const PY_KEYWORDS = new Set([
  "import",
  "from",
  "as",
  "def",
  "class",
  "return",
  "yield",
  "if",
  "elif",
  "else",
  "for",
  "while",
  "break",
  "continue",
  "try",
  "except",
  "finally",
  "raise",
  "with",
  "pass",
  "lambda",
  "async",
  "await",
  "in",
  "is",
  "not",
  "and",
  "or",
  "del",
  "global",
  "nonlocal",
  "assert",
  "match",
  "case"
]);

const PY_LITERALS = new Set(["True", "False", "None"]);

const PY_BUILTIN_TYPES = new Set([
  "int",
  "float",
  "str",
  "bool",
  "bytes",
  "list",
  "dict",
  "set",
  "tuple",
  "object",
  "Exception",
  "Any",
  "Optional",
  "Union",
  "Sequence",
  "Mapping",
  "Callable",
  "Literal",
  "Protocol"
]);

const GO_KEYWORDS = new Set([
  "package",
  "import",
  "func",
  "type",
  "struct",
  "interface",
  "map",
  "chan",
  "const",
  "var",
  "return",
  "if",
  "else",
  "for",
  "range",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "fallthrough",
  "goto",
  "select",
  "defer",
  "go",
  "make",
  "new",
  "len",
  "cap",
  "append",
  "copy",
  "close",
  "delete",
  "panic",
  "recover"
]);

const GO_LITERALS = new Set(["true", "false", "nil", "iota"]);

const GO_BUILTIN_TYPES = new Set([
  "string",
  "bool",
  "byte",
  "rune",
  "error",
  "any",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
  "float32",
  "float64",
  "complex64",
  "complex128"
]);

const KOTLIN_KEYWORDS = new Set([
  "package",
  "import",
  "as",
  "class",
  "interface",
  "object",
  "typealias",
  "fun",
  "val",
  "var",
  "return",
  "if",
  "else",
  "when",
  "for",
  "while",
  "do",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "in",
  "is",
  "by",
  "get",
  "set",
  "where",
  "init",
  "constructor",
  "companion",
  "data",
  "sealed",
  "open",
  "abstract",
  "final",
  "override",
  "private",
  "protected",
  "public",
  "internal",
  "lateinit",
  "suspend",
  "inline",
  "noinline",
  "crossinline",
  "reified",
  "enum",
  "annotation",
  "inner",
  "vararg",
  "operator",
  "infix",
  "tailrec",
  "const",
  "this",
  "super"
]);

const KOTLIN_LITERALS = new Set(["true", "false", "null"]);

const KOTLIN_BUILTIN_TYPES = new Set([
  "Unit",
  "Nothing",
  "Any",
  "Boolean",
  "Byte",
  "Short",
  "Int",
  "Long",
  "Float",
  "Double",
  "Char",
  "String",
  "List",
  "MutableList",
  "Set",
  "MutableSet",
  "Map",
  "MutableMap",
  "Pair",
  "Triple",
  "Result",
  "Flow",
  "StateFlow",
  "Modifier",
  "Composable",
  "Context"
]);

const JAVA_KEYWORDS = new Set([
  "package",
  "import",
  "class",
  "interface",
  "enum",
  "record",
  "extends",
  "implements",
  "permits",
  "sealed",
  "non-sealed",
  "public",
  "protected",
  "private",
  "static",
  "final",
  "abstract",
  "synchronized",
  "volatile",
  "transient",
  "native",
  "default",
  "void",
  "return",
  "if",
  "else",
  "switch",
  "case",
  "for",
  "while",
  "do",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "throws",
  "new",
  "instanceof",
  "this",
  "super",
  "var"
]);

const JAVA_LITERALS = new Set(["true", "false", "null"]);

const JAVA_BUILTIN_TYPES = new Set([
  "boolean",
  "byte",
  "short",
  "int",
  "long",
  "float",
  "double",
  "char",
  "Boolean",
  "Integer",
  "Long",
  "Float",
  "Double",
  "String",
  "Object",
  "Class",
  "List",
  "ArrayList",
  "Set",
  "Map",
  "HashMap",
  "Optional",
  "Stream",
  "Context",
  "View",
  "Bundle"
]);

const CPP_KEYWORDS = new Set([
  "auto",
  "break",
  "case",
  "catch",
  "class",
  "concept",
  "const",
  "consteval",
  "constexpr",
  "constinit",
  "continue",
  "co_await",
  "co_return",
  "co_yield",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "explicit",
  "export",
  "extern",
  "final",
  "for",
  "friend",
  "goto",
  "if",
  "inline",
  "mutable",
  "namespace",
  "new",
  "noexcept",
  "operator",
  "override",
  "private",
  "protected",
  "public",
  "register",
  "requires",
  "return",
  "sizeof",
  "static",
  "static_assert",
  "static_cast",
  "dynamic_cast",
  "const_cast",
  "reinterpret_cast",
  "struct",
  "switch",
  "template",
  "this",
  "throw",
  "try",
  "typedef",
  "typename",
  "union",
  "using",
  "virtual",
  "volatile",
  "while"
]);

const CPP_LITERALS = new Set(["true", "false", "nullptr", "NULL"]);

const CPP_BUILTIN_TYPES = new Set([
  "void",
  "bool",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "signed",
  "unsigned",
  "size_t",
  "ssize_t",
  "ptrdiff_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "string",
  "wstring",
  "string_view",
  "vector",
  "map",
  "unordered_map",
  "set",
  "optional",
  "variant",
  "unique_ptr",
  "shared_ptr",
  "weak_ptr",
  "span"
]);

const CSHARP_KEYWORDS = new Set([
  "abstract",
  "as",
  "async",
  "await",
  "base",
  "break",
  "case",
  "catch",
  "checked",
  "class",
  "const",
  "continue",
  "default",
  "delegate",
  "do",
  "else",
  "enum",
  "event",
  "explicit",
  "extern",
  "file",
  "finally",
  "fixed",
  "for",
  "foreach",
  "get",
  "global",
  "goto",
  "if",
  "implicit",
  "in",
  "init",
  "interface",
  "internal",
  "is",
  "lock",
  "namespace",
  "new",
  "not",
  "operator",
  "or",
  "out",
  "override",
  "params",
  "partial",
  "private",
  "protected",
  "public",
  "readonly",
  "record",
  "ref",
  "required",
  "return",
  "sealed",
  "set",
  "sizeof",
  "static",
  "struct",
  "switch",
  "this",
  "throw",
  "try",
  "typeof",
  "unchecked",
  "unsafe",
  "using",
  "var",
  "virtual",
  "void",
  "volatile",
  "when",
  "where",
  "while",
  "with",
  "yield"
]);

const CSHARP_LITERALS = new Set(["true", "false", "null"]);

const CSHARP_BUILTIN_TYPES = new Set([
  "bool",
  "byte",
  "sbyte",
  "char",
  "decimal",
  "double",
  "float",
  "int",
  "uint",
  "nint",
  "nuint",
  "long",
  "ulong",
  "short",
  "ushort",
  "object",
  "string",
  "dynamic",
  "String",
  "Object",
  "Task",
  "ValueTask",
  "List",
  "IList",
  "IEnumerable",
  "IReadOnlyList",
  "Dictionary",
  "IDictionary",
  "HashSet",
  "CancellationToken",
  "Span",
  "ReadOnlySpan",
  "Guid",
  "DateTime",
  "TimeSpan"
]);

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
  "enum", "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match",
  "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static",
  "struct", "super", "trait", "type", "union", "unsafe", "use", "where", "while"
]);

const RUST_LITERALS = new Set(["true", "false"]);

const RUST_BUILTIN_TYPES = new Set([
  "bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize",
  "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64",
  "String", "Vec", "Option", "Result", "Box", "Arc", "Rc", "Mutex", "RwLock",
  "Path", "PathBuf", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "Duration",
  "Instant", "Cow", "Pin", "Future", "Some", "None", "Ok", "Err"
]);

const SWIFT_KEYWORDS = new Set([
  "actor", "as", "associatedtype", "async", "await", "break", "case", "catch",
  "class", "continue", "default", "defer", "deinit", "do", "else", "enum",
  "extension", "fallthrough", "fileprivate", "final", "for", "func", "get",
  "guard", "if", "import", "in", "indirect", "infix", "init", "inout",
  "internal", "is", "lazy", "let", "mutating", "nonmutating", "open", "operator",
  "optional", "override", "private", "protocol", "public", "repeat", "required",
  "rethrows", "return", "self", "Self", "set", "some", "static", "struct",
  "subscript", "super", "switch", "throw", "throws", "try", "typealias", "var",
  "weak", "where", "while"
]);
const SWIFT_LITERALS = new Set(["true", "false", "nil"]);
const SWIFT_BUILTIN_TYPES = new Set([
  "Int", "Int8", "Int16", "Int32", "Int64", "UInt", "Double", "Float", "Bool",
  "String", "Character", "Array", "Dictionary", "Set", "Optional", "Result",
  "Error", "Void", "Any", "AnyObject", "Data", "URL", "Date", "UUID", "Task",
  "AsyncSequence", "Codable", "Sendable", "Hashable", "Equatable"
]);

const DART_KEYWORDS = new Set([
  "abstract", "as", "assert", "async", "await", "base", "break", "case", "catch",
  "class", "const", "continue", "covariant", "default", "deferred", "do", "else",
  "enum", "export", "extends", "extension", "external", "factory", "final",
  "finally", "for", "get", "hide", "if", "implements", "import", "in", "interface",
  "is", "late", "library", "mixin", "new", "on", "operator", "part", "required",
  "rethrow", "return", "sealed", "set", "show", "static", "super", "switch",
  "sync", "this", "throw", "try", "typedef", "var", "when", "while", "with", "yield"
]);
const DART_LITERALS = new Set(["true", "false", "null"]);
const DART_BUILTIN_TYPES = new Set([
  "int", "double", "num", "bool", "String", "List", "Map", "Set", "Iterable",
  "Future", "Stream", "Object", "dynamic", "void", "Never", "Duration",
  "DateTime", "Uri", "RegExp", "Widget", "BuildContext", "State", "StatelessWidget",
  "StatefulWidget"
]);

const PHP_KEYWORDS = new Set([
  "abstract", "and", "array", "as", "break", "callable", "case", "catch", "class",
  "clone", "const", "continue", "declare", "default", "do", "echo", "else",
  "elseif", "empty", "enum", "extends", "final", "finally", "fn", "for", "foreach",
  "function", "global", "goto", "if", "implements", "include", "include_once",
  "instanceof", "interface", "isset", "list", "match", "namespace", "new", "or",
  "print", "private", "protected", "public", "readonly", "require", "require_once",
  "return", "static", "switch", "throw", "trait", "try", "unset", "use", "var",
  "while", "xor", "yield", "self", "parent"
]);
const PHP_LITERALS = new Set(["true", "false", "null", "TRUE", "FALSE", "NULL"]);
const PHP_BUILTIN_TYPES = new Set([
  "int", "float", "string", "bool", "array", "object", "mixed", "void", "never",
  "iterable", "callable", "DateTime", "DateTimeImmutable", "Exception", "Throwable",
  "PDO", "Generator", "Closure", "stdClass"
]);

const RUBY_KEYWORDS = new Set([
  "alias", "and", "begin", "break", "case", "class", "def", "defined?", "do",
  "else", "elsif", "end", "ensure", "for", "if", "in", "module", "next", "not",
  "or", "redo", "rescue", "retry", "return", "self", "super", "then", "undef",
  "unless", "until", "when", "while", "yield", "require", "require_relative",
  "include", "extend", "prepend", "attr_reader", "attr_writer", "attr_accessor",
  "private", "protected", "public", "raise"
]);
const RUBY_LITERALS = new Set(["true", "false", "nil"]);
const RUBY_BUILTIN_TYPES = new Set([
  "String", "Integer", "Float", "Array", "Hash", "Symbol", "Regexp", "Range",
  "Struct", "Time", "Date", "File", "Dir", "IO", "Proc", "Method", "Module",
  "Class", "Object", "BasicObject", "StandardError", "RuntimeError", "Enumerable"
]);

const FN_DECL_KWS = new Set(["function", "def", "func", "fun", "fn"]);
const TYPE_DECL_KWS = new Set(["interface", "class", "type", "enum", "struct", "union", "object", "record", "typealias", "trait", "protocol", "actor", "extension", "mixin", "typedef", "module"]);
const PROP_CTX_BEFORE = new Set(["", "{", ",", ";", "(", "readonly", "public", "private", "protected"]);
const JSX_BEFORE = new Set(["", "return", "=>", "(", "[", "{", "}", ">", ",", "?", ":", "=", "&&", "||", "!", ";"]);

type Frame =
  | { kind: "template-text" }
  | { kind: "template-expr"; depth: number }
  | { kind: "jsx-tag" }
  | { kind: "jsx-expr"; depth: number };

interface LexerState {
  blockComment: "c" | "html" | null;
  tripleQuote: '"""' | "'''" | null;
  rawBacktick: boolean;
  mdFence: boolean;
  frames: Frame[];
}

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

const isWs = (ch: string) => ch === " " || ch === "\t";
const isDigit = (ch: string) => ch >= "0" && ch <= "9";
const isHex = (ch: string) =>
  isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
const isIdentStart = (ch: string) =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
const isIdentPart = (ch: string) => isIdentStart(ch) || isDigit(ch);
const isPascalCase = (name: string) => /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(name);

function readQuoted(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === quote) {
      return i + 1;
    }
    i++;
  }
  return i;
}

function readNumber(line: string, start: number): number {
  let i = start;
  if (line[i] === "0" && (line[i + 1] === "x" || line[i + 1] === "X")) {
    i += 2;
    while (i < line.length && (isHex(line[i]) || line[i] === "_")) i++;
    return i;
  }
  if (line[i] === "0" && (line[i + 1] === "b" || line[i + 1] === "o")) {
    i += 2;
    while (i < line.length && (isDigit(line[i]) || line[i] === "_")) i++;
    return i;
  }
  while (i < line.length && (isDigit(line[i]) || line[i] === "_")) i++;
  if (line[i] === "." && i + 1 < line.length && isDigit(line[i + 1])) {
    i++;
    while (i < line.length && (isDigit(line[i]) || line[i] === "_")) i++;
  }
  if ((line[i] === "e" || line[i] === "E") && i + 1 < line.length) {
    let j = i + 1;
    if (line[j] === "+" || line[j] === "-") j++;
    if (j < line.length && isDigit(line[j])) {
      i = j;
      while (i < line.length && isDigit(line[i])) i++;
    }
  }
  if (line[i] === "n") i++;
  return i;
}

function readIdent(line: string, start: number): number {
  let i = start + 1;
  while (i < line.length && isIdentPart(line[i])) i++;
  return i;
}

function nextNonWsIndex(line: string, start: number): number {
  let i = start;
  while (i < line.length && isWs(line[i])) i++;
  return i;
}

function lookaheadJsxOpen(line: string, ltIndex: number, prevSig: string): boolean {
  if (line[ltIndex + 1] === "/") {
    return ltIndex + 2 < line.length && isIdentStart(line[ltIndex + 2]);
  }
  if (!JSX_BEFORE.has(prevSig)) return false;
  if (ltIndex + 1 >= line.length || !isIdentStart(line[ltIndex + 1])) return false;
  let i = ltIndex + 1;
  while (i < line.length && (isIdentPart(line[i]) || line[i] === "." || line[i] === "-")) i++;
  if (i >= line.length) return true;
  if (line[i] === ">" || (line[i] === "/" && line[i + 1] === ">")) return true;
  if (isWs(line[i])) {
    const afterWs = nextNonWsIndex(line, i);
    if (afterWs >= line.length) return true;
    const ch = line[afterWs];
    return isIdentStart(ch) || ch === ">" || ch === "/" || ch === "{";
  }
  return false;
}

function scanScriptLine(
  line: string,
  lang: "ts" | "py" | "go" | "rs" | "kt" | "java" | "cpp" | "cs" | "swift" | "dart" | "php" | "rb" | "other",
  state: LexerState
): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  let prevSig = "";
  let prevKind: SyntaxTokenKind = "plain";

  const kwSet =
    lang === "py"
      ? PY_KEYWORDS
      : lang === "go"
        ? GO_KEYWORDS
        : lang === "rs"
          ? RUST_KEYWORDS
          : lang === "kt"
            ? KOTLIN_KEYWORDS
            : lang === "java"
              ? JAVA_KEYWORDS
              : lang === "cpp"
                ? CPP_KEYWORDS
                : lang === "cs"
                  ? CSHARP_KEYWORDS
                  : lang === "swift"
                    ? SWIFT_KEYWORDS
                    : lang === "dart"
                      ? DART_KEYWORDS
                      : lang === "php"
                        ? PHP_KEYWORDS
                        : lang === "rb"
                          ? RUBY_KEYWORDS
                          : TS_KEYWORDS;
  const litSet =
    lang === "py"
      ? PY_LITERALS
      : lang === "go"
        ? GO_LITERALS
        : lang === "rs"
          ? RUST_LITERALS
          : lang === "kt"
            ? KOTLIN_LITERALS
            : lang === "java"
              ? JAVA_LITERALS
              : lang === "cpp"
                ? CPP_LITERALS
                : lang === "cs"
                  ? CSHARP_LITERALS
                  : lang === "swift"
                    ? SWIFT_LITERALS
                    : lang === "dart"
                      ? DART_LITERALS
                      : lang === "php"
                        ? PHP_LITERALS
                        : lang === "rb"
                          ? RUBY_LITERALS
                          : TS_LITERALS;
  const builtinTypes =
    lang === "py"
      ? PY_BUILTIN_TYPES
      : lang === "go"
        ? GO_BUILTIN_TYPES
        : lang === "rs"
          ? RUST_BUILTIN_TYPES
          : lang === "kt"
            ? KOTLIN_BUILTIN_TYPES
            : lang === "java"
              ? JAVA_BUILTIN_TYPES
              : lang === "cpp"
                ? CPP_BUILTIN_TYPES
                : lang === "cs"
                  ? CSHARP_BUILTIN_TYPES
                  : lang === "swift"
                    ? SWIFT_BUILTIN_TYPES
                    : lang === "dart"
                      ? DART_BUILTIN_TYPES
                      : lang === "php"
                        ? PHP_BUILTIN_TYPES
                        : lang === "rb"
                          ? RUBY_BUILTIN_TYPES
                          : TS_BUILTIN_TYPES;

  while (i < line.length) {
    if (state.blockComment === "c") {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        break;
      }
      pushToken(out, "com", line.slice(i, end + 2));
      i = end + 2;
      state.blockComment = null;
      continue;
    }

    if (state.tripleQuote) {
      const q = state.tripleQuote;
      const end = line.indexOf(q, i);
      if (end < 0) {
        pushToken(out, "str", line.slice(i));
        break;
      }
      pushToken(out, "str", line.slice(i, end + 3));
      i = end + 3;
      state.tripleQuote = null;
      prevSig = q;
      prevKind = "str";
      continue;
    }

    if (state.rawBacktick) {
      const end = line.indexOf("`", i);
      if (end < 0) {
        pushToken(out, "str", line.slice(i));
        break;
      }
      pushToken(out, "str", line.slice(i, end + 1));
      i = end + 1;
      state.rawBacktick = false;
      prevSig = "`";
      prevKind = "str";
      continue;
    }

    const top = state.frames[state.frames.length - 1];
    if (top?.kind === "template-text") {
      let j = i;
      while (j < line.length) {
        if (line[j] === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === "`") {
          pushToken(out, "str", line.slice(i, j + 1));
          state.frames.pop();
          i = j + 1;
          prevSig = "`";
          prevKind = "str";
          break;
        }
        if (line[j] === "$" && line[j + 1] === "{") {
          pushToken(out, "str", line.slice(i, j));
          pushToken(out, "op", "${");
          state.frames.push({ kind: "template-expr", depth: 1 });
          i = j + 2;
          prevSig = "{";
          prevKind = "op";
          break;
        }
        j++;
      }
      if (j >= line.length) {
        pushToken(out, "str", line.slice(i));
        break;
      }
      continue;
    }

    const ch = line[i];

    if (isWs(ch)) {
      let j = i + 1;
      while (j < line.length && isWs(line[j])) j++;
      pushToken(out, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    // JSX tag internals: <Component foo="bar" baz={expr} />
    if (top?.kind === "jsx-tag") {
      if (ch === "/" && line[i + 1] === ">") {
        pushToken(out, "op", "/>");
        state.frames.pop();
        i += 2;
        prevSig = ">";
        prevKind = "op";
        continue;
      }
      if (ch === ">") {
        pushToken(out, "op", ">");
        state.frames.pop();
        i++;
        prevSig = ">";
        prevKind = "op";
        continue;
      }
      if (ch === "{") {
        pushToken(out, "op", "{");
        state.frames.push({ kind: "jsx-expr", depth: 1 });
        i++;
        prevSig = "{";
        prevKind = "op";
        continue;
      }
      if (ch === '"' || ch === "'") {
        const end = readQuoted(line, i, ch);
        pushToken(out, "str", line.slice(i, end));
        i = end;
        prevSig = ch;
        prevKind = "str";
        continue;
      }
      if (ch === "=") {
        pushToken(out, "op", "=");
        i++;
        prevSig = "=";
        prevKind = "op";
        continue;
      }
      if (isIdentStart(ch)) {
        let j = i + 1;
        while (j < line.length && (isIdentPart(line[j]) || line[j] === "-" || line[j] === ":")) {
          j++;
        }
        pushToken(out, "attr", line.slice(i, j));
        i = j;
        prevSig = "attr";
        prevKind = "attr";
        continue;
      }
      pushToken(out, "op", ch);
      i++;
      prevSig = ch;
      prevKind = "op";
      continue;
    }

    // C/C++/C# preprocessor directives
    if ((lang === "cpp" || lang === "cs") && ch === "#" && prevSig === "") {
      let j = i + 1;
      while (j < line.length && isWs(line[j])) j++;
      if (j < line.length && isIdentStart(line[j])) {
        while (j < line.length && isIdentPart(line[j])) j++;
        const directive = line.slice(i, j);
        pushToken(out, "kw", directive);
        i = j;
        prevSig = directive;
        prevKind = "kw";
        continue;
      }
    }

    // Comments
    if ((lang === "py" || lang === "rb" || (lang === "php" && line[i + 1] !== "[")) && ch === "#") {
      pushToken(out, "com", line.slice(i));
      break;
    }
    if (lang !== "py" && lang !== "rb" && ch === "/" && line[i + 1] === "/") {
      pushToken(out, "com", line.slice(i));
      break;
    }
    if (lang !== "py" && lang !== "rb" && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        state.blockComment = "c";
        break;
      }
      pushToken(out, "com", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Triple quotes (Python/Dart docstrings + Kotlin/Java/C#/Swift multiline strings)
    if (
      ((lang === "py" || lang === "dart") && (line.startsWith('"""', i) || line.startsWith("'''", i))) ||
      ((lang === "kt" || lang === "java" || lang === "cs" || lang === "swift") && line.startsWith('"""', i))
    ) {
      const q = line.slice(i, i + 3) as '"""' | "'''";
      const end = line.indexOf(q, i + 3);
      if (end < 0) {
        pushToken(out, "str", line.slice(i));
        state.tripleQuote = q;
        break;
      }
      pushToken(out, "str", line.slice(i, end + 3));
      i = end + 3;
      prevSig = q;
      prevKind = "str";
      continue;
    }

    // Rust raw strings r#"..."# / br#"..."#, attributes #[...], and lifetimes 'a vs char literals 'x'
    if (lang === "rs") {
      if (ch === "#" && (line[i + 1] === "[" || (line[i + 1] === "!" && line[i + 2] === "["))) {
        const closeBracket = line.indexOf("]", i);
        const end = closeBracket > i ? closeBracket + 1 : line.length;
        pushToken(out, "tag", line.slice(i, end));
        i = end;
        prevSig = "tag";
        prevKind = "tag";
        continue;
      }
      if ((ch === "r" || (ch === "b" && line[i + 1] === "r")) && (line[i + 1] === '"' || line[i + 1] === "#" || line[i + 2] === '"' || line[i + 2] === "#")) {
        const rawMatch = /^b?r(#*)"/.exec(line.slice(i));
        if (rawMatch) {
          const closing = '"' + rawMatch[1];
          const closeIdx = line.indexOf(closing, i + rawMatch[0].length);
          const end = closeIdx >= 0 ? closeIdx + closing.length : line.length;
          pushToken(out, "str", line.slice(i, end));
          i = end;
          prevSig = '"';
          prevKind = "str";
          continue;
        }
      }
      if (ch === "'") {
        // Char literal: 'a' or '\n' or '\x7f'; otherwise lifetime/label: 'a, 'static, '_
        const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/.exec(line.slice(i));
        if (charMatch) {
          pushToken(out, "str", charMatch[0]);
          i += charMatch[0].length;
          prevSig = "'";
          prevKind = "str";
          continue;
        }
        const lifeMatch = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
        if (lifeMatch) {
          pushToken(out, "attr", lifeMatch[0]);
          i += lifeMatch[0].length;
          prevSig = lifeMatch[0];
          prevKind = "attr";
          continue;
        }
      }
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const end = readQuoted(line, i, ch);
      pushToken(out, "str", line.slice(i, end));
      i = end;
      prevSig = ch;
      prevKind = "str";
      continue;
    }

    if (ch === "`") {
      if (lang === "go") {
        const end = line.indexOf("`", i + 1);
        if (end < 0) {
          pushToken(out, "str", line.slice(i));
          state.rawBacktick = true;
          break;
        }
        pushToken(out, "str", line.slice(i, end + 1));
        i = end + 1;
        prevSig = "`";
        prevKind = "str";
        continue;
      }
      if (lang === "ts" || lang === "other") {
        pushToken(out, "str", "`");
        state.frames.push({ kind: "template-text" });
        i++;
        continue;
      }
    }

    // Decorators (@Component / @app.route)
    if (ch === "@" && i + 1 < line.length && isIdentStart(line[i + 1])) {
      let j = i + 1;
      while (j < line.length && (isIdentPart(line[j]) || line[j] === ".")) j++;
      pushToken(out, "tag", line.slice(i, j));
      i = j;
      prevSig = "tag";
      prevKind = "tag";
      continue;
    }

    // JSX opening / closing tags in TS/JS
    if (lang === "ts" && ch === "<" && lookaheadJsxOpen(line, i, prevSig)) {
      const isClose = line[i + 1] === "/";
      pushToken(out, "op", isClose ? "</" : "<");
      let j = i + (isClose ? 2 : 1);
      while (j < line.length && (isIdentPart(line[j]) || line[j] === "." || line[j] === "-")) {
        j++;
      }
      pushToken(out, "tag", line.slice(i + (isClose ? 2 : 1), j));
      state.frames.push({ kind: "jsx-tag" });
      i = j;
      prevSig = "tag";
      prevKind = "tag";
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const end = readNumber(line, i);
      pushToken(out, "num", line.slice(i, end));
      i = end;
      prevSig = "num";
      prevKind = "num";
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const end = readIdent(line, i);
      const word = line.slice(i, end);
      const nextWs = nextNonWsIndex(line, end);
      const nextCh = nextWs < line.length ? line[nextWs] : "";

      let kind: SyntaxTokenKind = "plain";
      if (kwSet.has(word)) {
        kind = "kw";
      } else if (litSet.has(word)) {
        kind = "num";
      } else if (prevSig === ".") {
        kind = nextCh === "(" ? "fn" : "prop";
      } else if (FN_DECL_KWS.has(prevSig)) {
        kind = "fn";
      } else if (TYPE_DECL_KWS.has(prevSig)) {
        kind = "type";
      } else if (
        PROP_CTX_BEFORE.has(prevSig) &&
        ((nextCh === ":" && line[nextWs + 1] !== ":") ||
          (nextCh === "?" && line[nextNonWsIndex(line, nextWs + 1)] === ":"))
      ) {
        kind = "prop";
      } else if (nextCh === "(") {
        kind = "fn";
      } else if (builtinTypes.has(word) || isPascalCase(word)) {
        kind = "type";
      }

      if (lang === "rs" && nextCh === "!") {
        pushToken(out, "fn", word + "!");
        i = nextWs + 1;
        prevSig = word + "!";
        prevKind = "fn";
        continue;
      }

      pushToken(out, kind, word);
      i = end;
      prevSig = word;
      prevKind = kind;
      continue;
    }

    // Multi-char operators & interpolation braces
    if (ch === "{") {
      if (top?.kind === "template-expr" || top?.kind === "jsx-expr") {
        top.depth++;
      }
      pushToken(out, "op", "{");
      i++;
      prevSig = "{";
      prevKind = "op";
      continue;
    }

    if (ch === "}") {
      if (top?.kind === "template-expr") {
        top.depth--;
        if (top.depth === 0) {
          state.frames.pop();
          pushToken(out, "op", "}");
          i++;
          prevSig = "}";
          prevKind = "op";
          continue;
        }
      } else if (top?.kind === "jsx-expr") {
        top.depth--;
        if (top.depth === 0) {
          state.frames.pop();
        }
      }
      pushToken(out, "op", "}");
      i++;
      prevSig = "}";
      prevKind = "op";
      continue;
    }

    const two = line.slice(i, i + 2);
    if (two === "=>" || two === "&&" || two === "||" || two === "?." || two === "->") {
      pushToken(out, "op", two);
      i += 2;
      prevSig = two;
      prevKind = "op";
      continue;
    }

    if ("()[].,:;=<+-*/!&|?>".includes(ch)) {
      pushToken(out, "op", ch);
      i++;
      prevSig = ch;
      prevKind = "op";
      continue;
    }

    pushToken(out, prevKind === "plain" ? "plain" : "plain", ch);
    i++;
    prevSig = ch;
    prevKind = "plain";
  }

  return out;
}

function scanDataLine(line: string, lang: "json" | "yaml"): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (isWs(ch)) {
      let j = i + 1;
      while (j < line.length && isWs(line[j])) j++;
      pushToken(out, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    if (lang === "yaml" && ch === "#") {
      pushToken(out, "com", line.slice(i));
      break;
    }

    if (ch === '"' || ch === "'") {
      const end = readQuoted(line, i, ch);
      const nextWs = nextNonWsIndex(line, end);
      const isKey = line[nextWs] === ":";
      pushToken(out, isKey ? "prop" : "str", line.slice(i, end));
      i = end;
      continue;
    }

    if (
      lang === "yaml" &&
      (isIdentStart(ch) || ch === "-") &&
      line.slice(i).match(/^([A-Za-z0-9_.-]+)(\s*:(?:\s|$))/)
    ) {
      const m = /^([A-Za-z0-9_.-]+)(\s*:)/.exec(line.slice(i));
      if (m) {
        pushToken(out, "prop", m[1]);
        pushToken(out, "op", m[2]);
        i += m[0].length;
        continue;
      }
    }

    if (isDigit(ch) || (ch === "-" && i + 1 < line.length && isDigit(line[i + 1]))) {
      const start = i;
      if (ch === "-") i++;
      const end = readNumber(line, i);
      pushToken(out, "num", line.slice(start, end));
      i = end;
      continue;
    }

    if (isIdentStart(ch)) {
      const end = readIdent(line, i);
      const word = line.slice(i, end);
      const kind: SyntaxTokenKind =
        word === "true" ||
        word === "false" ||
        word === "null" ||
        (lang === "yaml" && (word === "yes" || word === "no"))
          ? "num"
          : lang === "yaml"
            ? "str"
            : "plain";
      pushToken(out, kind, word);
      i = end;
      continue;
    }

    if ("{}[]:,-".includes(ch)) {
      pushToken(out, "op", ch);
      i++;
      continue;
    }

    pushToken(out, "plain", ch);
    i++;
  }

  return out;
}

function scanCssLine(line: string, state: LexerState): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;

  while (i < line.length) {
    if (state.blockComment === "c") {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        break;
      }
      pushToken(out, "com", line.slice(i, end + 2));
      i = end + 2;
      state.blockComment = null;
      continue;
    }

    const ch = line[i];

    if (isWs(ch)) {
      let j = i + 1;
      while (j < line.length && isWs(line[j])) j++;
      pushToken(out, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        state.blockComment = "c";
        break;
      }
      pushToken(out, "com", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const end = readQuoted(line, i, ch);
      pushToken(out, "str", line.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "@" && i + 1 < line.length && /[a-zA-Z-]/.test(line[i + 1])) {
      let j = i + 1;
      while (j < line.length && /[a-zA-Z0-9_-]/.test(line[j])) j++;
      pushToken(out, "kw", line.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "#" && i + 1 < line.length) {
      let j = i + 1;
      while (j < line.length && /[a-zA-Z0-9_-]/.test(line[j])) j++;
      const hexCandidate = line.slice(i + 1, j);
      const isHexColor = /^[0-9a-fA-F]{3,8}$/.test(hexCandidate);
      pushToken(out, isHexColor ? "num" : "tag", line.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "." && i + 1 < line.length && /[a-zA-Z_-]/.test(line[i + 1])) {
      let j = i + 1;
      while (j < line.length && /[a-zA-Z0-9_-]/.test(line[j])) j++;
      pushToken(out, "tag", line.slice(i, j));
      i = j;
      continue;
    }

    if (isDigit(ch) || (ch === "." && i + 1 < line.length && isDigit(line[i + 1]))) {
      let j = i;
      if (ch === ".") j++;
      while (j < line.length && (isDigit(line[j]) || line[j] === ".")) j++;
      while (j < line.length && (/[a-zA-Z%]/.test(line[j]))) j++;
      pushToken(out, "num", line.slice(i, j));
      i = j;
      continue;
    }

    if (/[a-zA-Z_-]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[a-zA-Z0-9_-]/.test(line[j])) j++;
      const word = line.slice(i, j);
      const nextWs = nextNonWsIndex(line, j);
      const kind: SyntaxTokenKind =
        line[nextWs] === "("
          ? "fn"
          : line[nextWs] === ":" && line[nextWs + 1] !== ":" && (i === 0 || isWs(line[i - 1]))
            ? "prop"
            : "plain";
      pushToken(out, kind, word);
      i = j;
      continue;
    }

    if ("{}():;,>+~*!".includes(ch)) {
      pushToken(out, "op", ch);
      i++;
      continue;
    }

    pushToken(out, "plain", ch);
    i++;
  }

  return out;
}

function scanHtmlLine(line: string, state: LexerState): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;

  while (i < line.length) {
    if (state.blockComment === "html") {
      const end = line.indexOf("-->", i);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        break;
      }
      pushToken(out, "com", line.slice(i, end + 3));
      i = end + 3;
      state.blockComment = null;
      continue;
    }

    const ch = line[i];

    if (line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end < 0) {
        pushToken(out, "com", line.slice(i));
        state.blockComment = "html";
        break;
      }
      pushToken(out, "com", line.slice(i, end + 3));
      i = end + 3;
      continue;
    }

    const top = state.frames[state.frames.length - 1];
    if (top?.kind === "jsx-tag") {
      if (isWs(ch)) {
        let j = i + 1;
        while (j < line.length && isWs(line[j])) j++;
        pushToken(out, "plain", line.slice(i, j));
        i = j;
        continue;
      }
      if (ch === "/" && line[i + 1] === ">") {
        pushToken(out, "op", "/>");
        state.frames.pop();
        i += 2;
        continue;
      }
      if (ch === ">") {
        pushToken(out, "op", ">");
        state.frames.pop();
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const end = readQuoted(line, i, ch);
        pushToken(out, "str", line.slice(i, end));
        i = end;
        continue;
      }
      if (ch === "=") {
        pushToken(out, "op", "=");
        i++;
        continue;
      }
      if (/[a-zA-Z_:@]/.test(ch)) {
        let j = i + 1;
        while (j < line.length && /[a-zA-Z0-9_.:-]/.test(line[j])) j++;
        pushToken(out, "attr", line.slice(i, j));
        i = j;
        continue;
      }
    }

    if (ch === "<") {
      const isClose = line[i + 1] === "/";
      const tagStart = i + (isClose ? 2 : 1);
      if (tagStart < line.length && /[a-zA-Z!]/.test(line[tagStart])) {
        pushToken(out, "op", isClose ? "</" : "<");
        let j = tagStart + 1;
        while (j < line.length && /[a-zA-Z0-9:-]/.test(line[j])) j++;
        pushToken(out, "tag", line.slice(tagStart, j));
        state.frames.push({ kind: "jsx-tag" });
        i = j;
        continue;
      }
    }

    pushToken(out, "plain", ch);
    i++;
  }

  return out;
}

function scanMarkdownLine(line: string, state: LexerState): SyntaxToken[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
    state.mdFence = !state.mdFence;
    return [{ kind: "com", text: line }];
  }
  if (state.mdFence) {
    return line ? [{ kind: "str", text: line }] : [];
  }
  if (/^#{1,6}\s/.test(trimmed)) {
    return [{ kind: "kw", text: line }];
  }
  if (trimmed.startsWith("> ")) {
    return [{ kind: "com", text: line }];
  }

  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end > i) {
        pushToken(out, "str", line.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }
    pushToken(out, "plain", line[i]);
    i++;
  }
  return out;
}

export function tokenizeDocument(
  content: string,
  language: LanguageKind = "other"
): SyntaxToken[][] {
  const rawLines = content.split(/\r?\n/);
  const state: LexerState = {
    blockComment: null,
    tripleQuote: null,
    rawBacktick: false,
    mdFence: false,
    frames: []
  };

  return rawLines.map((line) => {
    if (!line) return [];

    switch (language) {
      case "typescript":
      case "javascript":
        return scanScriptLine(line, "ts", state);
      case "python":
        return scanScriptLine(line, "py", state);
      case "go":
        return scanScriptLine(line, "go", state);
      case "rust":
        return scanScriptLine(line, "rs", state);
      case "kotlin":
        return scanScriptLine(line, "kt", state);
      case "java":
        return scanScriptLine(line, "java", state);
      case "c":
      case "cpp":
        return scanScriptLine(line, "cpp", state);
      case "csharp":
        return scanScriptLine(line, "cs", state);
      case "swift":
        return scanScriptLine(line, "swift", state);
      case "dart":
        return scanScriptLine(line, "dart", state);
      case "php":
        return scanScriptLine(line, "php", state);
      case "ruby":
        return scanScriptLine(line, "rb", state);
      case "json":
      case "yaml":
        return scanDataLine(line, language);
      case "css":
        return scanCssLine(line, state);
      case "html":
        return scanHtmlLine(line, state);
      case "markdown":
        return scanMarkdownLine(line, state);
      default:
        return scanScriptLine(line, "other", state);
    }
  });
}

const TOKEN_CACHE_MAX = 24;
const tokenCache: Array<{
  language: LanguageKind;
  content: string;
  lines: SyntaxToken[][];
}> = [];

/**
 * Bounded LRU cache for document tokenization to keep file switching and auto-play instant.
 */
export function tokenizeDocumentCached(
  content: string,
  language: LanguageKind = "other"
): SyntaxToken[][] {
  for (let i = tokenCache.length - 1; i >= 0; i--) {
    const entry = tokenCache[i];
    if (entry.language === language && entry.content === content) {
      if (i !== tokenCache.length - 1) {
        tokenCache.splice(i, 1);
        tokenCache.push(entry);
      }
      return entry.lines;
    }
  }
  const lines = tokenizeDocument(content, language);
  if (tokenCache.length >= TOKEN_CACHE_MAX) {
    tokenCache.shift();
  }
  tokenCache.push({ language, content, lines });
  return lines;
}
