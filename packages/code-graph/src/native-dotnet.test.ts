import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCodeGraph } from "./analyzer.js";
import { detectLanguage, scanRepositoryFiles } from "./scanner.js";

const tempDirs: string[] = [];

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(import.meta.dirname, ".native-dotnet-fx-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  );
});

describe("C, C++, and C# support", () => {
  it("detects C, C++, and C# file extensions accurately", () => {
    expect(detectLanguage("vec.c")).toBe("c");
    expect(detectLanguage("vec.h")).toBe("c");
    expect(detectLanguage("renderer.cpp")).toBe("cpp");
    expect(detectLanguage("renderer.cc")).toBe("cpp");
    expect(detectLanguage("renderer.cxx")).toBe("cpp");
    expect(detectLanguage("renderer.hpp")).toBe("cpp");
    expect(detectLanguage("renderer.hh")).toBe("cpp");
    expect(detectLanguage("renderer.hxx")).toBe("cpp");
    expect(detectLanguage("Program.cs")).toBe("csharp");
  });

  it("scans C/C++ CMake project, ignores build artifacts, extracts symbols, and resolves #include edges", async () => {
    const root = await fixture();
    await Promise.all(
      [
        "include/engine",
        "src/engine",
        "src/app",
        "CMakeFiles/app.dir",
        "cmake-build-debug/gen"
      ].map((dir) => mkdir(join(root, dir), { recursive: true }))
    );

    await Promise.all(
      Object.entries({
        "CMakeLists.txt": "cmake_minimum_required(VERSION 3.20)\nproject(DemoEngine)\n",
        "CMakeFiles/app.dir/tmp.cpp": "int cmake_temp() { return 0; }\n",
        "cmake-build-debug/gen/moc_gen.cpp": "int build_gen() { return 0; }\n",
        "include/engine/math.hpp": [
          "#pragma once",
          "#include <stdio.h>",
          "",
          "struct Vec2 {",
          "    float x;",
          "    float y;",
          "};",
          "",
          "float dotProduct(const Vec2& a, const Vec2& b) {",
          "    return a.x * b.x + a.y * b.y;",
          "}"
        ].join("\n"),
        "src/engine/math.cpp": [
          '#include "engine/math.hpp"',
          "",
          "float lengthSq(const Vec2& v) {",
          "    return dotProduct(v, v);",
          "}"
        ].join("\n"),
        "src/engine/renderer.hpp": [
          "#pragma once",
          '#include "engine/math.hpp"',
          "",
          "class Renderer {",
          "public:",
          "    void draw(const Vec2& target) {",
          "        (void)target;",
          "    }",
          "};"
        ].join("\n"),
        "src/engine/renderer.cpp": [
          '#include "renderer.hpp"',
          '#include "engine/math.hpp"',
          "",
          "void Renderer::flush(const Vec2& origin) {",
          "    draw(origin);",
          "}"
        ].join("\n"),
        "src/app/main.cpp": [
          '#include "renderer.hpp"',
          '#include "engine/math.hpp"',
          "",
          "int main() {",
          "    Vec2 v{1.0f, 2.0f};",
          "    return (int)dotProduct(v, v);",
          "}"
        ].join("\n")
      }).map(([rel, content]) => writeFile(join(root, rel), content))
    );

    const scan = await scanRepositoryFiles(root);
    expect(scan.manifests.map((m) => m.relPath)).toContain("CMakeLists.txt");
    expect(scan.files.some((f) => f.relPath.includes("CMakeFiles") || f.relPath.includes("cmake-build-debug"))).toBe(false);

    const graph = await scanCodeGraph(root, { cache: false });
    const mathHeader = graph.nodes.find((n) => n.id === "include/engine/math.hpp");
    expect(mathHeader?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Vec2", kind: "class" }),
        expect.objectContaining({ name: "dotProduct", kind: "function", startLine: 9, endLine: 11 })
      ])
    );

    const rendererCpp = graph.nodes.find((n) => n.id === "src/engine/renderer.cpp");
    expect(rendererCpp?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Renderer::flush", kind: "method" })
      ])
    );

    const mainNode = graph.nodes.find((n) => n.id === "src/app/main.cpp");
    expect(mainNode?.isEntryPoint).toBe(true);

    const edgeIds = new Set(graph.edges.map((e) => e.id));
    expect(edgeIds.has("src/engine/math.cpp->include/engine/math.hpp")).toBe(true);
    expect(edgeIds.has("src/engine/renderer.cpp->src/engine/renderer.hpp")).toBe(true);
    expect(edgeIds.has("src/app/main.cpp->src/engine/renderer.hpp")).toBe(true);
    expect(edgeIds.has("src/app/main.cpp->include/engine/math.hpp")).toBe(true);
  });

  it("scans C# .NET multi-project solution, ignores obj/bin Debug artifacts, and resolves using edges", async () => {
    const root = await fixture();
    await Promise.all(
      [
        "src/MyApp.Core",
        "src/MyApp.Api",
        "src/MyApp.Api/obj/Debug/net8.0",
        "src/MyApp.Api/bin/Debug/net8.0",
        "src/MyApp.Core/bin/Release"
      ].map((dir) => mkdir(join(root, dir), { recursive: true }))
    );

    await Promise.all(
      Object.entries({
        "MyApp.sln": "Microsoft Visual Studio Solution File\n",
        "src/MyApp.Core/MyApp.Core.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
        "src/MyApp.Api/MyApp.Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n',
        "src/MyApp.Api/obj/Debug/net8.0/Generated.cs": "class GeneratedNoise {}\n",
        "src/MyApp.Api/bin/Debug/net8.0/Runtime.cs": "class BinNoise {}\n",
        "src/MyApp.Core/bin/Release/Rel.cs": "class ReleaseNoise {}\n",
        "src/MyApp.Core/Models.cs": [
          "namespace MyApp.Core;",
          "",
          "public interface IGreeter",
          "{",
          "    string Greet(string name);",
          "}",
          "",
          "public record GreetingResult(string Message);",
          "",
          "public static class GreetingHelper",
          "{",
          "    public static GreetingResult Build(string name)",
          "    {",
          "        return new GreetingResult($\"Hello {name}\");",
          "    }",
          "}"
        ].join("\n"),
        "src/MyApp.Api/Program.cs": [
          "using MyApp.Core;",
          "using static MyApp.Core.GreetingHelper;",
          "",
          "namespace MyApp.Api;",
          "",
          "public class Program",
          "{",
          "    public static void Main(string[] args)",
          "    {",
          '        Build("world");',
          "    }",
          "}"
        ].join("\n")
      }).map(([rel, content]) => writeFile(join(root, rel), content))
    );

    const scan = await scanRepositoryFiles(root);
    expect(scan.manifests.map((m) => m.relPath)).toEqual(
      expect.arrayContaining(["MyApp.sln", "src/MyApp.Core/MyApp.Core.csproj", "src/MyApp.Api/MyApp.Api.csproj"])
    );
    expect(scan.files.some((f) => /obj\/|bin\/(?:Debug|Release)/i.test(f.relPath))).toBe(false);

    const graph = await scanCodeGraph(root, { cache: false });
    const modelsNode = graph.nodes.find((n) => n.id === "src/MyApp.Core/Models.cs");
    expect(modelsNode?.moduleId).toBe("src/MyApp.Core");
    expect(modelsNode?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "IGreeter", kind: "interface" }),
        expect.objectContaining({ name: "GreetingResult", kind: "class" }),
        expect.objectContaining({ name: "GreetingHelper", kind: "class" }),
        expect.objectContaining({ name: "Build", kind: "method" })
      ])
    );

    const programNode = graph.nodes.find((n) => n.id === "src/MyApp.Api/Program.cs");
    expect(programNode?.moduleId).toBe("src/MyApp.Api");
    expect(programNode?.isEntryPoint).toBe(true);
    expect(programNode?.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Program", kind: "class" }),
        expect.objectContaining({ name: "Main", kind: "method" })
      ])
    );

    expect(graph.edges.some((e) => e.id === "src/MyApp.Api/Program.cs->src/MyApp.Core/Models.cs")).toBe(true);
    const byMod = new Map(graph.blueprint?.modules.map((m) => [m.id, m.layer]));
    expect(byMod.get("src/MyApp.Core")).toBe("shared");
    expect(byMod.get("src/MyApp.Api")).toBe("orchestration");
  });
});
