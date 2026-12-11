import { describe, expect, it } from "vitest";
import { tokenizeDocument, tokenizeDocumentCached, type SyntaxToken } from "./syntaxHighlight.js";

function pairs(tokens: SyntaxToken[]) {
  return tokens.filter((t) => t.kind !== "plain").map((t) => `${t.kind}:${t.text}`);
}

describe("syntaxHighlight tokenizer", () => {
  it("preserves exact 1:1 line count across empty lines and CRLF", () => {
    const src = "const a = 1;\r\n\r\nconst b = 2;\n";
    const lines = tokenizeDocument(src, "typescript");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toEqual([]);
    expect(lines[3]).toEqual([]);
  });

  it("tokenizes multi-line block comments, template interpolation, types, functions, properties, and JSX", () => {
    const src = [
      "/* multi-line",
      "   comment body */",
      "export interface Config { count: number; items: Map<string, CodeNode>; }",
      "export function renderCard(cfg: Config) {",
      "  const msg = `total ${cfg.count + 1} ok`; // inline",
      '  return (<CodeCard title="demo" onClick={() => helper(cfg)}>{msg}</CodeCard>);',
      "}"
    ].join("\n");

    const lines = tokenizeDocument(src, "typescript");
    expect(lines).toHaveLength(7);

    expect(lines[0]).toEqual([{ kind: "com", text: "/* multi-line" }]);
    expect(lines[1]).toEqual([{ kind: "com", text: "   comment body */" }]);
    expect(pairs(lines[2])).toContain("kw:export");
    expect(pairs(lines[2])).toContain("kw:interface");
    expect(pairs(lines[2])).toContain("type:Config");
    expect(pairs(lines[2])).toContain("prop:count");
    expect(pairs(lines[2])).toContain("type:number");
    expect(pairs(lines[2])).toContain("type:Map");
    expect(pairs(lines[2])).toContain("type:CodeNode");

    expect(pairs(lines[3])).toContain("fn:renderCard");
    expect(pairs(lines[3])).toContain("prop:cfg");

    expect(pairs(lines[4])).toContain("str:`total ");
    expect(pairs(lines[4])).toContain("op:${");
    expect(pairs(lines[4])).toContain("prop:count");
    expect(pairs(lines[4])).toContain("num:1");
    expect(pairs(lines[4])).toContain("str: ok`");
    expect(pairs(lines[4])).toContain("com:// inline");

    expect(pairs(lines[5])).toContain("tag:CodeCard");
    expect(pairs(lines[5])).toContain("attr:title");
    expect(pairs(lines[5])).toContain('str:"demo"');
    expect(pairs(lines[5])).toContain("attr:onClick");
    expect(pairs(lines[5])).toContain("fn:helper");
  });

  it("tokenizes Python triple-quoted docstrings, decorators, types, and literals", () => {
    const src = [
      "@dataclass",
      "def load_session(path: str, retries: int = 3) -> Optional[TourStep]:",
      '    """Multi-line',
      '    docstring here"""',
      "    # comment",
      "    return None if retries == 0 else True"
    ].join("\n");

    const lines = tokenizeDocument(src, "python");
    expect(lines).toHaveLength(6);
    expect(pairs(lines[0])).toEqual(["tag:@dataclass"]);
    expect(pairs(lines[1])).toContain("kw:def");
    expect(pairs(lines[1])).toContain("fn:load_session");
    expect(pairs(lines[1])).toContain("type:str");
    expect(pairs(lines[1])).toContain("type:Optional");
    expect(pairs(lines[2])).toEqual(['str:"""Multi-line']);
    expect(lines[3]).toEqual([{ kind: "str", text: '    docstring here"""' }]);
    expect(lines[4]).toEqual([
      { kind: "plain", text: "    " },
      { kind: "com", text: "# comment" }
    ]);
    expect(pairs(lines[5])).toContain("num:None");
    expect(pairs(lines[5])).toContain("num:True");
  });

  it("tokenizes Go, JSON, YAML, CSS, HTML, and Markdown cleanly", () => {
    const goLines = tokenizeDocument("func Run(ctx context.Context) error {\n  raw := `line1\nline2`\n  return nil\n}", "go");
    expect(goLines).toHaveLength(5);
    expect(pairs(goLines[0])).toContain("fn:Run");
    expect(pairs(goLines[0])).toContain("type:error");
    expect(goLines[2]).toEqual([{ kind: "str", text: "line2`" }]);
    expect(pairs(goLines[3])).toContain("num:nil");

    const jsonLines = tokenizeDocument('{\n  "name": "thought-tour",\n  "port": 4318,\n  "ok": true\n}', "json");
    expect(pairs(jsonLines[1])).toEqual(['prop:"name"', "op::", 'str:"thought-tour"', "op:,"]);
    expect(pairs(jsonLines[2])).toEqual(['prop:"port"', "op::", "num:4318", "op:,"]);
    expect(pairs(jsonLines[3])).toEqual(['prop:"ok"', "op::", "num:true"]);

    const yamlLines = tokenizeDocument("# cfg\nmode: auto\ncount: 7", "yaml");
    expect(pairs(yamlLines[0])).toEqual(["com:# cfg"]);
    expect(pairs(yamlLines[1])).toEqual(["prop:mode", "op::", "str:auto"]);
    expect(pairs(yamlLines[2])).toEqual(["prop:count", "op::", "num:7"]);

    const cssLines = tokenizeDocument(".card {\n  color: #34d399;\n  opacity: 0.48;\n}", "css");
    expect(pairs(cssLines[0])).toContain("tag:.card");
    expect(pairs(cssLines[1])).toEqual(["prop:color", "op::", "num:#34d399", "op:;"]);

    const htmlLines = tokenizeDocument("<!-- head\ncomment -->\n<button class=\"btn\">Hi</button>", "html");
    expect(pairs(htmlLines[0])).toEqual(["com:<!-- head"]);
    expect(pairs(htmlLines[1])).toEqual(["com:comment -->"]);
    expect(pairs(htmlLines[2])).toContain("tag:button");
    expect(pairs(htmlLines[2])).toContain("attr:class");
    expect(pairs(htmlLines[2])).toContain('str:"btn"');

    const mdLines = tokenizeDocument("# Heading\nUse `foo()`\n```ts\nconst x = 1\n```", "markdown");
    expect(pairs(mdLines[0])).toEqual(["kw:# Heading"]);
    expect(pairs(mdLines[1])).toEqual(["str:`foo()`"]);
    expect(pairs(mdLines[3])).toEqual(["str:const x = 1"]);
  });

  it("caches tokenized lines across repeated calls", () => {
    const src = "export const cached = 42;";
    const first = tokenizeDocumentCached(src, "typescript");
    const second = tokenizeDocumentCached(src, "typescript");
    expect(second).toBe(first);
  });

  it("tokenizes Kotlin and Java annotations, declarations, types, and literals", () => {
    const ktLines = tokenizeDocument(
      "@Composable\nfun WidgetCard(count: Int): Unit {\n  val ok = true\n}",
      "kotlin"
    );
    expect(pairs(ktLines[0])).toEqual(["tag:@Composable"]);
    expect(pairs(ktLines[1])).toContain("kw:fun");
    expect(pairs(ktLines[1])).toContain("fn:WidgetCard");
    expect(pairs(ktLines[1])).toContain("type:Int");
    expect(pairs(ktLines[1])).toContain("type:Unit");
    expect(pairs(ktLines[2])).toContain("kw:val");
    expect(pairs(ktLines[2])).toContain("num:true");

    const javaLines = tokenizeDocument(
      "public class MainActivity {\n  public String load() { return null; }\n}",
      "java"
    );
    expect(pairs(javaLines[0])).toContain("kw:public");
    expect(pairs(javaLines[0])).toContain("kw:class");
    expect(pairs(javaLines[0])).toContain("type:MainActivity");
    expect(pairs(javaLines[1])).toContain("type:String");
    expect(pairs(javaLines[1])).toContain("num:null");
  });

  it("tokenizes C, C++, and C# preprocessor directives, types, and literals", () => {
    const cppLines = tokenizeDocument(
      '#include <vector>\nstruct Vec2 { int x; };\nconstexpr auto ok = nullptr;',
      "cpp"
    );
    expect(pairs(cppLines[0])).toContain("kw:#include");
    expect(pairs(cppLines[0])).toContain("type:vector");
    expect(pairs(cppLines[1])).toContain("kw:struct");
    expect(pairs(cppLines[1])).toContain("type:Vec2");
    expect(pairs(cppLines[1])).toContain("type:int");
    expect(pairs(cppLines[2])).toContain("kw:constexpr");
    expect(pairs(cppLines[2])).toContain("num:nullptr");

    const csLines = tokenizeDocument(
      '#region Models\nusing MyApp.Core;\nnamespace MyApp.Api;\npublic record Status(Task<string> Work) { }\n#endregion',
      "csharp"
    );
    expect(pairs(csLines[0])).toContain("kw:#region");
    expect(pairs(csLines[1])).toContain("kw:using");
    expect(pairs(csLines[2])).toContain("kw:namespace");
    expect(pairs(csLines[3])).toContain("kw:record");
    expect(pairs(csLines[3])).toContain("type:Status");
    expect(pairs(csLines[3])).toContain("type:Task");
    expect(pairs(csLines[3])).toContain("type:string");
    expect(pairs(csLines[4])).toContain("kw:#endregion");
  });

  it("tokenizes Rust lifetimes, attributes, raw strings, macros, and builtin types", () => {
    const rsLines = tokenizeDocument(
      [
        "#[derive(Debug, Clone)]",
        "pub struct Server<'a> { host: &'a str }",
        `pub fn greet() -> Result<String, ()> { println!(r#"hi"#); Ok(String::from('x')) }`
      ].join("\n"),
      "rust"
    );
    expect(pairs(rsLines[0])).toEqual(["tag:#[derive(Debug, Clone)]"]);
    expect(pairs(rsLines[1])).toContain("kw:pub");
    expect(pairs(rsLines[1])).toContain("kw:struct");
    expect(pairs(rsLines[1])).toContain("type:Server");
    expect(pairs(rsLines[1])).toContain("attr:'a");
    expect(pairs(rsLines[1])).toContain("type:str");
    expect(pairs(rsLines[2])).toContain("fn:greet");
    expect(pairs(rsLines[2])).toContain("type:Result");
    expect(pairs(rsLines[2])).toContain("fn:println!");
    expect(pairs(rsLines[2])).toContain('str:r#"hi"#');
    expect(pairs(rsLines[2])).toContain("str:'x'");
  });

  it("tokenizes Swift, Dart, PHP, and Ruby keywords, comments, and types", () => {
    const swiftLines = tokenizeDocument("public actor AuthActor { func verify() async -> Bool { return true } }", "swift");
    expect(pairs(swiftLines[0])).toContain("kw:public");
    expect(pairs(swiftLines[0])).toContain("kw:actor");
    expect(pairs(swiftLines[0])).toContain("type:AuthActor");
    expect(pairs(swiftLines[0])).toContain("fn:verify");
    expect(pairs(swiftLines[0])).toContain("type:Bool");

    const dartLines = tokenizeDocument("Future<String> fetchUser() async => 'ok'; // note", "dart");
    expect(pairs(dartLines[0])).toContain("type:Future");
    expect(pairs(dartLines[0])).toContain("type:String");
    expect(pairs(dartLines[0])).toContain("fn:fetchUser");
    expect(pairs(dartLines[0])).toContain("com:// note");

    const phpLines = tokenizeDocument("namespace App\\Auth; function check(): bool { # ok\n return true; }", "php");
    expect(pairs(phpLines[0])).toContain("kw:namespace");
    expect(pairs(phpLines[0])).toContain("kw:function");
    expect(pairs(phpLines[0])).toContain("fn:check");
    expect(pairs(phpLines[0])).toContain("com:# ok");

    const rbLines = tokenizeDocument("module Auth\n  def verify(token) # check\n    true\n  end\nend", "ruby");
    expect(pairs(rbLines[0])).toContain("kw:module");
    expect(pairs(rbLines[0])).toContain("type:Auth");
    expect(pairs(rbLines[1])).toContain("kw:def");
    expect(pairs(rbLines[1])).toContain("fn:verify");
    expect(pairs(rbLines[1])).toContain("com:# check");
  });
});
